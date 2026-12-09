use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, Params, params, types::ValueRef};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{fs, os::unix::fs::DirBuilderExt, path::PathBuf, time::Duration};
use uuid::Uuid;

pub fn home() -> PathBuf {
    std::env::var_os("PIGEON_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(std::env::var_os("HOME").expect("HOME")).join(".pigeon"))
}

pub fn db() -> Result<Connection> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(home())?;
    let db = Connection::open(home().join("inbox.sqlite3"))?;
    db.busy_timeout(Duration::from_secs(5))?;
    Ok(db)
}

pub fn init(db: &mut Connection) -> Result<()> {
    // Two first launches cannot switch the same new database to WAL simultaneously.
    let directory = fs::File::open(home())?;
    directory.lock()?;
    db.execute_batch("PRAGMA journal_mode=WAL")?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    tx.execute_batch(include_str!("schema.sql"))?;
    tx.commit()?;
    Ok(())
}

pub fn secret() -> String {
    Uuid::new_v4().simple().to_string()
}
pub fn hash(s: &str) -> String {
    format!("{:x}", Sha256::digest(s.as_bytes()))
}

pub fn share_key(ip: std::net::IpAddr, plain: bool) -> String {
    if plain {
        format!("http/{ip}")
    } else {
        ip.to_string()
    }
}

pub fn rows(db: &Connection, sql: &str, args: impl Params) -> Result<Vec<Value>> {
    let mut stmt = db.prepare(sql)?;
    let names: Vec<String> = stmt.column_names().into_iter().map(str::to_owned).collect();
    let values = stmt.query_map(args, |r| {
        let mut obj = serde_json::Map::new();
        for (i, name) in names.iter().enumerate() {
            let v = match r.get_ref(i)? {
                ValueRef::Integer(n) => json!(n),
                ValueRef::Text(s) => json!(String::from_utf8_lossy(s)),
                _ => Value::Null,
            };
            obj.insert(name.clone(), v);
        }
        Ok(Value::Object(obj))
    })?;
    Ok(values.collect::<rusqlite::Result<_>>()?)
}

pub fn field<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str()
        .filter(|s| !s.trim().is_empty())
        .with_context(|| format!("缺少 {k}"))
}

pub(crate) fn target(v: &Value) -> Result<Option<String>> {
    if v.is_null() {
        return Ok(None);
    }
    match field(v, "kind")? {
        "new" => {
            field(v, "workspace")?;
            field(v, "agent")?;
            if v.get("model").is_some() {
                field(v, "model")?;
            }
        }
        "chat" | "terminal" | "bot" => {
            field(v, "id")?;
        }
        _ => bail!("未知 Orca 目标"),
    }
    Ok(Some(v.to_string()))
}

fn save_invitation_link(
    db: &Connection,
    name: &str,
    id: &str,
    code: &str,
    digest: &str,
    origin: Option<&str>,
) -> Result<Value> {
    if let Some(origin) = origin {
        let address = origin
            .strip_prefix("https://")
            .or_else(|| origin.strip_prefix("http://"));
        ensure!(
            address
                .and_then(|s| s.parse::<std::net::SocketAddr>().ok())
                .is_some_and(|a| a.port() != 0),
            "分享地址无效"
        );
    }
    db.execute(
        "INSERT INTO invitation_links(box,id,code,origin) VALUES(?,?,?,?)",
        params![name, id, code, origin],
    )?;
    Ok(json!({"id":id,"code":code,"invite_tag":&digest[..16],"origin":origin}))
}

pub fn admin(db: &mut Connection, op: &str, v: &Value) -> Result<Value> {
    use rusqlite::TransactionBehavior::Immediate;
    if op == "export_data" {
        return crate::data::export(db, v);
    }
    let tx = db.transaction_with_behavior(Immediate)?;
    let name = v["box"].as_str().unwrap_or("inbox");
    let id = v["id"].as_str().unwrap_or("");
    let mut out = json!({});
    match op {
        "unread_preview" => {
            let count: i64 =
                tx.query_row("SELECT count(*) FROM unread_messages", [], |r| r.get(0))?;
            // Limit the unread tickets before joining message bodies. A mirrored friend
            // message has one ticket even when visible in both the inbox and a topic.
            let mut items = rows(&tx,
                "WITH page AS (
                    SELECT rowid AS cursor,* FROM unread_messages WHERE rowid<? ORDER BY rowid DESC LIMIT 6
                 )
                 SELECT u.cursor,u.box,coalesce(nullif(g.note,''),nullif(f.name,''),
                     CASE WHEN u.sender GLOB 'ip:*' THEN substr(u.sender,4) ELSE u.sender END) AS sender,
                     topic.title AS topic,
                     CASE WHEN u.incoming THEN coalesce(t.created,m.created) ELSE d.answer_created END AS created,
                     substr(CASE WHEN u.incoming THEN coalesce(t.body,m.body) ELSE c.answer END,1,320) AS body
                 FROM page u LEFT JOIN grants g ON g.box=u.box AND g.id=u.sender
                 LEFT JOIN friends f ON f.box=u.box AND f.id=u.sender
                 LEFT JOIN messages m ON m.id=u.request_id
                 LEFT JOIN request_turns t ON u.chat_key GLOB 'turn:*' AND t.seq=CAST(substr(u.chat_key,6) AS INTEGER)
                     AND t.request_id=u.request_id
                 LEFT JOIN friend_chat c ON c.box=u.box AND c.friend=u.sender AND c.incoming=u.incoming AND c.msg_key=u.chat_key
                 LEFT JOIN friend_chat_details d ON d.seq=c.seq
                 LEFT JOIN friend_topics topic ON topic.box=c.box AND topic.friend=c.friend AND topic.id=d.topic
                 ORDER BY u.cursor DESC",
                [v["before"].as_i64().unwrap_or(i64::MAX)])?;
            let older = items.len() > 5;
            items.truncate(5);
            out = json!({"unread":count,"items":items,"older":older});
        }
        "conversation_settings" => crate::conversation::save(&tx, v)?,
        "clear_data" => crate::data::clear(&tx, v)?,
        "set_notification" => {
            let enabled = v["enabled"]
                .as_bool()
                .context("Expected a notification switch value")?;
            match field(v, "key")? {
                "unreadDot" => {
                    tx.execute(
                        "UPDATE notification_settings SET unread_dot=? WHERE id=1",
                        [enabled],
                    )?;
                }
                "desktop" => {
                    tx.execute(
                        "UPDATE notification_settings SET desktop=? WHERE id=1",
                        [enabled],
                    )?;
                    if !enabled {
                        tx.execute("DELETE FROM pending_notifications", [])?;
                    }
                }
                _ => bail!("Unknown notification setting"),
            }
        }
        "snapshot" => {
            let messages = if v["byActivity"] == true {
                let cursor = &v["activityBefore"];
                rows(
                    &tx,
                    "SELECT c.*,(SELECT count(*) FROM unread_messages u WHERE u.request_id=c.id) AS unread FROM inbox_conversations c WHERE box=?
                    AND (coalesce(last_time,created),seq)<(?,?)
                    ORDER BY coalesce(last_time,created) DESC,seq DESC LIMIT 20",
                    params![
                        name,
                        cursor["time"].as_i64().unwrap_or(i64::MAX),
                        cursor["seq"].as_i64().unwrap_or(i64::MAX)
                    ],
                )?
            } else {
                rows(
                    &tx,
                    "SELECT c.*,(SELECT count(*) FROM unread_messages u WHERE u.request_id=c.id) AS unread FROM inbox_conversations c WHERE box=? AND seq<? ORDER BY seq DESC LIMIT 20",
                    params![name, v["before"].as_i64().unwrap_or(i64::MAX)],
                )?
            };
            out = json!({
                "notifications": tx.query_row("SELECT unread_dot, desktop FROM notification_settings WHERE id=1", [], |r|
                    Ok(json!({"unreadDot":r.get::<_,bool>(0)?, "desktop":r.get::<_,bool>(1)?})))?,
                "unread": tx.query_row("SELECT count(*) FROM unread_messages WHERE box=?", [name], |r| r.get::<_,i64>(0))?,
                "a2aOrigin": crate::a2a_api::public_origin().ok().flatten(),
                "boxes": rows(&tx,"SELECT * FROM boxes ORDER BY name",[])?,
                "grants":rows(&tx,"SELECT g.id,g.box,g.note,g.trusted,g.auto,r.target AS route_target,
                    CASE WHEN g.quota=-2 THEN b.guest_quota ELSE g.quota END AS quota,g.quota=-2 AS inherits_quota,
                    g.used,g.blocked,g.expires,g.token IS NOT NULL AS redeemed,substr(g.invite,1,16) AS invite_tag,
                    l.id IS NOT NULL AS link_saved,l.origin AS link_origin,f.id IS NULL AND g.id NOT GLOB 'ip:*' AS unpaired_invitation
                    FROM grants g JOIN boxes b ON b.name=g.box LEFT JOIN source_routes r USING(box,id)
                    LEFT JOIN invitation_links l USING(box,id) LEFT JOIN friends f USING(box,id)
                    WHERE g.box=? ORDER BY g.rowid DESC",[name])?,
                "messages":messages,
                "service":rows(&tx,"SELECT key,value FROM runtime",[])?,
                "friends":rows(&tx,"SELECT f.id,coalesce(nullif(g.note,''),f.name) AS name,g.blocked,g.expires,
                    (SELECT count(*) FROM unread_topic_messages u WHERE u.box=f.box AND u.sender=f.id) AS unread,
                    (SELECT body FROM friend_chat WHERE box=f.box AND friend=f.id ORDER BY seq DESC LIMIT 1) AS last_body
                    FROM friends f JOIN grants g ON g.box=f.box AND g.id=f.id WHERE f.box=? AND f.out_token IS NOT NULL
                    ORDER BY coalesce((SELECT max(seq) FROM friend_chat WHERE box=f.box AND friend=f.id),0) DESC,f.name",[name])?,
            });
            if let Some(request_id) = v["thread"].as_str() {
                let selected = rows(
                    &tx,
                    "SELECT * FROM inbox_conversations WHERE box=? AND id=?",
                    params![name, request_id],
                )?;
                if let Some(message) = selected.first() {
                    let mut entries = rows(
                        &tx,
                        "SELECT seq,author,body,created,(SELECT ticket FROM unread_messages WHERE ticket='mail:'||e.request_id||':'||e.seq) AS unread_ticket FROM conversation_entries e
                        WHERE request_id=? AND seq<? ORDER BY seq DESC LIMIT 9",
                        params![request_id, v["threadBefore"].as_i64().unwrap_or(i64::MAX)],
                    )?;
                    let older = entries.len() > 8;
                    entries.truncate(8);
                    entries.reverse();
                    let scope = crate::conversation::Scope::request(&tx, request_id)?;
                    out["thread"] = json!({"message":message,"entries":entries,"hasOlder":older,
                        "settings":scope.settings(&tx)?,"dispatchedContext":crate::conversation::dispatched_context(&tx,request_id)?,
                        "followupJob":crate::conversation::latest_followup(&tx,request_id)?});
                }
            }
            if let Some(friend) = v["friend"].as_str() {
                out["topics"] = json!(crate::friends::topics(&tx, name, friend)?);
                out["chatFriend"] = json!(friend);
                out["chatTopic"] = v["topic"].clone();
                if let Some(topic) = v["topic"].as_str() {
                    let mut chat = crate::friends::topic_chat(
                        &tx,
                        name,
                        friend,
                        topic,
                        v["chatBefore"].as_i64().unwrap_or(i64::MAX),
                    )?;
                    out["chatHasOlder"] = json!(chat.len() > 50);
                    chat.truncate(50);
                    out["chat"] = json!(chat);
                    out["topicSettings"] = json!(
                        crate::conversation::Scope::topic(name, friend, topic).settings(&tx)?
                    );
                } else if v.get("topic").is_none() {
                    out["chat"] = json!(rows(&tx,"SELECT c.seq,c.incoming,c.body,c.created,c.error,
                    CASE WHEN c.incoming AND m.id IS NOT NULL THEN m.status ELSE c.status END AS status,
                    CASE WHEN c.incoming AND m.status IN ('done','declined') THEN m.answer WHEN NOT c.incoming THEN c.answer END AS answer
                    FROM friend_chat c LEFT JOIN messages m ON c.incoming AND m.id=c.request_id
                    WHERE c.box=? AND c.friend=? AND c.seq<? ORDER BY c.seq DESC LIMIT 50",
                    params![name,friend,v["chatBefore"].as_i64().unwrap_or(i64::MAX)])?);
                } else {
                    out["chat"] = json!([]);
                }
            }
        }
        "box" => {
            ensure!(
                !name.is_empty()
                    && name.len() <= 64
                    && name
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_'),
                "信箱名可使用字母、数字、横线和下划线"
            );
            let quota = v
                .get("guestQuota")
                .map(|q| {
                    q.as_i64()
                        .filter(|n| *n >= -1)
                        .context("额度须为非负整数，-1 表示不限")
                })
                .transpose()?;
            tx.execute("INSERT INTO boxes(name,guests,target,guest_quota) VALUES(?1,?2,?3,coalesce(?4,-1))
                ON CONFLICT(name) DO UPDATE SET guests=excluded.guests,target=excluded.target,guest_quota=coalesce(?4,boxes.guest_quota)",params![name,v["guests"]==true,target(&v["target"])?,quota])?;
        }
        "read_invite" => {
            out = tx.query_row(
                "SELECT l.code,substr(g.invite,1,16),l.origin FROM invitation_links l JOIN grants g USING(box,id)
                 WHERE l.box=? AND l.id=? AND g.invite IS NOT NULL AND g.blocked=0
                 AND (g.expires=0 OR g.expires>unixepoch())",
                params![name,field(v,"id")?],
                |r| Ok(json!({"id":id,"code":r.get::<_,String>(0)?,"invite_tag":r.get::<_,String>(1)?,"origin":r.get::<_,Option<String>>(2)?})),
            ).context("没有可查看的有效邀请链接")?;
        }
        "reissue_invite" => {
            let id = field(v, "id")?;
            ensure!(!id.starts_with("ip:"), "仅邀请来源可重新生成链接");
            let code = secret();
            let digest = hash(&code);
            ensure!(
                tx.execute(
                    "UPDATE grants SET invite=? WHERE box=? AND id=? AND blocked=0
                     AND (expires=0 OR expires>unixepoch())",
                    params![digest, name, id],
                )? == 1,
                "邀请来源不存在、已禁用或已过期"
            );
            out = save_invitation_link(&tx, name, id, &code, &digest, v["origin"].as_str())?;
        }
        "invite" | "access" | "add_ip" => {
            ensure!(
                tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM boxes WHERE name=?)",
                    [name],
                    |r| r.get::<_, bool>(0)
                )?,
                "信箱不存在"
            );
            let quota = v
                .get("quota")
                .map(|q| q.as_i64().context("额度须为整数"))
                .transpose()?;
            let expiry = v
                .get("expires")
                .map(|e| e.as_i64().context("有效期无效"))
                .transpose()?
                .unwrap_or(0);
            ensure!(quota.unwrap_or(-1) >= -1 && expiry >= 0, "额度或有效期无效");
            let note = v["note"].as_str().unwrap_or("");
            let source_id = match op {
                "invite" => secret(),
                "add_ip" => {
                    let ip = field(v, "ip")?
                        .trim()
                        .parse::<std::net::IpAddr>()
                        .context("请输入单个有效的 IPv4 或 IPv6 地址")?;
                    format!("ip:{}", ip.to_canonical())
                }
                _ => field(v, "id")?.to_owned(),
            };
            let (was_trusted, was_auto) = if op == "access" {
                tx.query_row(
                    "SELECT trusted,auto FROM grants WHERE box=? AND id=?",
                    params![name, source_id],
                    |r| Ok((r.get::<_, bool>(0)?, r.get::<_, bool>(1)?)),
                )
                .context("来源不存在")?
            } else {
                (op == "invite", false)
            };
            let trusted = op == "invite" || v["trusted"].as_bool().unwrap_or(was_trusted);
            let auto = v["auto"].as_bool().unwrap_or(was_auto && trusted);
            ensure!(!auto || trusted, "自动执行需要先信任此来源");
            let custom_target = target(&v["target"])?;
            ensure!(auto || custom_target.is_none(), "人工认领无需派发目标");
            if op == "invite" {
                let code = secret();
                let digest = hash(&code);
                tx.execute("INSERT INTO grants(id,box,note,invite,auto,quota,expires,trusted) VALUES(?,?,?,?,?,?,?,1)",params![source_id,name,note,digest,auto,quota.unwrap_or(-1),expiry])?;
                out = save_invitation_link(
                    &tx,
                    name,
                    &source_id,
                    &code,
                    &digest,
                    v["origin"].as_str(),
                )?;
            } else {
                let id = &source_id;
                let quota = if id.starts_with("ip:") && v["inheritQuota"] == true {
                    Some(-2)
                } else {
                    quota
                };
                if op == "add_ip" {
                    ensure!(
                        tx.execute(
                            "INSERT INTO grants(box,id,note,auto,quota,blocked,expires,trusted)
                       VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(box,id) DO NOTHING",
                            params![
                                name,
                                id,
                                note,
                                auto,
                                quota.unwrap_or(-1),
                                v["blocked"] == true,
                                expiry,
                                trusted
                            ]
                        )? == 1,
                        "该 IP 已存在"
                    );
                    out = json!({"id":id});
                } else {
                    ensure!(tx.execute("UPDATE grants SET note=?,auto=?,quota=coalesce(?,quota),blocked=?,expires=?,trusted=? WHERE box=? AND id=?",params![note,auto,quota,v["blocked"]==true,expiry,trusted,name,id])?==1,"来源不存在");
                }
            }
            if let Some(custom) = custom_target {
                tx.execute(
                    "INSERT INTO source_routes(box,id,target) VALUES(?,?,?)
                    ON CONFLICT(box,id) DO UPDATE SET target=excluded.target",
                    params![name, source_id, custom],
                )?;
            } else if !auto || v.get("target").is_some() {
                tx.execute(
                    "DELETE FROM source_routes WHERE box=? AND id=?",
                    params![name, source_id],
                )?;
            }
        }
        "delete_invitation" => {
            ensure!(
                tx.execute(
                    "DELETE FROM grants WHERE box=?1 AND id=?2 AND id NOT GLOB 'ip:*'
                AND substr(invite,1,16) IS ?3
                AND NOT EXISTS(SELECT 1 FROM friends WHERE box=?1 AND id=?2)",
                    params![name, field(v, "id")?, v["invite_tag"].as_str()]
                )? == 1,
                "邀请状态已变化，请返回列表重新打开"
            );
        }
        "delete_source" => {
            ensure!(
                tx.execute(
                    "DELETE FROM grants WHERE box=? AND id=?",
                    params![name, field(v, "id")?]
                )? == 1,
                "来源不存在"
            );
        }
        "follow_up" => {
            let body = field(v, "body")?;
            ensure!(body.len() <= 16384, "消息最多 16,384 字节");
            let key = field(v, "key")?;
            ensure!(
                Uuid::parse_str(key)?.get_version_num() == 4,
                "Invalid message key"
            );
            let (state, sender): (String, String) = tx.query_row(
                "SELECT status,sender FROM messages WHERE id=? AND box=?",
                params![id, name],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            ensure!(state == "done", "消息当前为 {state}");
            let added = tx.execute(
                "INSERT INTO request_turns(request_id,author,body,idem) VALUES(?,'owner',?,?)
                ON CONFLICT(request_id,author,idem) DO NOTHING",
                params![id, body, key],
            )?;
            if added == 0 {
                let original:String=tx.query_row("SELECT body FROM request_turns WHERE request_id=? AND author='owner' AND idem=?",params![id,key],|r|r.get(0))?;
                ensure!(original == body, "key_reused_with_different_body");
            } else {
                crate::friends::mirror_followup(&tx, name, &sender, id, key, body)?;
                tx.execute("UPDATE followup_jobs SET status='done' WHERE request_id=? AND status IN ('queued','review')",[id])?;
            }
        }
        "dispatch_followup" => {
            let thread = field(v, "thread")?;
            ensure!(
                crate::conversation::Scope::request(&tx, thread)?.mailbox == name,
                "Conversation not found"
            );
            crate::conversation::queue_followup(
                &tx,
                thread,
                v["turn"].as_i64().context("Missing conversation turn")?,
                false,
                target(&v["target"])?,
            )?;
        }
        "close_followup" => {
            ensure!(tx.execute("UPDATE followup_jobs SET status='done',error=NULL WHERE id=? AND status='review'", [id])?==1,"任务已更新");
        }
        "claim" | "reply" | "decline" | "dispatch" => {
            let current: String =
                tx.query_row("SELECT status FROM messages WHERE id=?", [id], |r| r.get(0))?;
            ensure!(
                matches!(current.as_str(), "pending" | "claimed" | "review"),
                "消息当前为 {current}"
            );
            if op == "dispatch" {
                let settings = crate::conversation::Scope::request(&tx, id)?.settings(&tx)?;
                let selected = target(&v["target"])?
                    .or_else(|| settings.destination())
                    .context("请先选择 Orca 目标")?;
                settings.queue(&tx, id, &selected)?;
            } else {
                let (state, answer) = match op {
                    "reply" => ("done", Some(field(v, "answer")?)),
                    "decline" => ("declined", v["answer"].as_str()),
                    _ => ("claimed", v["answer"].as_str()),
                };
                tx.execute(
                    "UPDATE messages SET status=?,answer=? WHERE id=?",
                    params![state, answer, id],
                )?;
            }
        }
        "mark_read" => {
            let tickets = v["tickets"].as_array().context("Missing read tickets")?;
            ensure!(
                tickets.len() <= 50 && tickets.iter().all(Value::is_string),
                "Invalid read tickets"
            );
            let changed=tx.execute("DELETE FROM unread_messages WHERE box=? AND ticket IN (SELECT value FROM json_each(?))",
                params![name, v["tickets"].to_string()])?;
            out = json!({"changed":changed});
        }
        "network" => {
            out = json!({"service":rows(&tx,"SELECT key,value FROM runtime WHERE key IN ('instance','receiveSession','keep','alive','origin','cert','shareDefault','lastReceiverExit','receiverPid') OR key GLOB 'bind:*' OR key GLOB 'want:*'",[])?});
        }
        "pulse" => {
            tx.execute(
                "INSERT OR REPLACE INTO runtime SELECT 'worker',unixepoch() WHERE EXISTS(SELECT 1 FROM runtime WHERE key='instance')",
                [],
            )?;
            let online: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM runtime WHERE key='instance')
                AND EXISTS(SELECT 1 FROM runtime WHERE key='alive' AND CAST(value AS INTEGER)>unixepoch()-6)", [], |r| r.get(0))?;
            let unread: i64 =
                tx.query_row("SELECT count(*) FROM unread_messages", [], |r| r.get(0))?;
            let unread_dot: bool = tx.query_row(
                "SELECT unread_dot FROM notification_settings WHERE id=1",
                [],
                |r| r.get(0),
            )?;
            let newly_unread = if v["takeNew"].as_bool() == Some(true) {
                tx.execute("DELETE FROM pending_notifications", [])?
            } else {
                0
            };
            out = json!({"online":online,"unread":unread,"unreadDot":unread_dot,"newUnread":newly_unread});
        }
        "next" => {
            // A single flight per target workspace also serializes shared bot/chat targets.
            let work=rows(&tx,"SELECT m.id,m.target,m.request_id,m.turn_seq FROM dispatch_jobs m WHERE m.status='queued'
              AND NOT EXISTS(SELECT 1 FROM dispatch_jobs active WHERE active.status IN ('starting','running','review')
                AND (active.request_id=m.request_id OR COALESCE(json_extract(active.target,'$.workspace'),active.target)
                    =COALESCE(json_extract(m.target,'$.workspace'),m.target)))
              AND NOT EXISTS(SELECT 1 FROM followup_jobs earlier WHERE earlier.request_id=m.request_id
                AND earlier.turn_seq<m.turn_seq AND earlier.status='queued')
              ORDER BY m.created,m.position,m.id LIMIT 1",[])?;
            if let Some(job) = work.first() {
                let attempt = secret();
                out = job.clone();
                if let Some(seq) = job["turn_seq"].as_i64() {
                    crate::conversation::start_followup(&tx, &mut out, seq, &attempt)?;
                } else {
                    let id = field(job, "id")?;
                    out["body"] = json!(tx.query_row(
                        "UPDATE messages SET status='starting',attempt=? WHERE id=? RETURNING body",
                        params![attempt, id],
                        |r| r.get::<_, String>(0)
                    )?);
                    out["context"] = json!(crate::conversation::dispatched_context(&tx, id)?);
                    // Pending A2A tasks may receive clarifications before the owner dispatches them.
                    let transcript:Option<String>=tx.query_row("SELECT (
                    SELECT group_concat(body,char(10)||char(10) ORDER BY seq) FROM conversation_entries e
                    WHERE e.request_id=a.request_id AND e.author='sender'
                ) FROM a2a_tasks a WHERE a.request_id=?", [job["id"].as_str()], |r|r.get(0)).optional()?;
                    if let Some(transcript) = transcript {
                        out["body"] = json!(transcript);
                    }
                }
                out["attempt"] = json!(attempt);
            }
        }
        "running" => {
            // An Agent can finish before Orca returns its launch receipt.
            let args = params![field(v, "tracking")?, id, field(v, "attempt")?];
            let changed=tx.execute("UPDATE messages SET tracking=?,status=CASE WHEN status='done' THEN status ELSE 'running' END
                WHERE id=? AND attempt=? AND status IN ('starting','running','done')",
                args)?;
            ensure!(changed==1 || tx.execute("UPDATE followup_jobs SET tracking=?,status=CASE WHEN status='done' THEN status ELSE 'running' END
                WHERE id=? AND attempt=? AND status IN ('starting','running','done')",args)?==1,"任务已更新");
        }
        "finish" | "review" => {
            let state = if op == "finish" { "done" } else { "review" };
            let answer = field(v, "answer")?;
            let attempt = field(v, "attempt")?;
            let changed=tx.execute("UPDATE messages SET status=?,answer=? WHERE id=? AND attempt=? AND status IN ('starting','running')",
                params![state,answer,id,attempt])?;
            if changed == 0 {
                if op == "finish" {
                    crate::conversation::finish_followup(&tx, id, attempt, answer)?;
                } else {
                    ensure!(tx.execute("UPDATE followup_jobs SET status='review',error=? WHERE id=? AND attempt=? AND status IN ('starting','running')",
                        params![answer,id,attempt])?==1,"任务已更新");
                }
            }
        }
        "recover" => {
            tx.execute("UPDATE messages SET status='review',answer='启动回执待核对' WHERE status='starting'",[])?;
            tx.execute("UPDATE followup_jobs SET status='review',error='启动回执待核对' WHERE status='starting'",[])?;
        }
        "inspect_run" => {
            let changed=tx.execute("UPDATE messages SET status='review',answer='主人已接手核对执行结果' WHERE id=? AND status='running'",[id])?;
            ensure!(changed==1 || tx.execute("UPDATE followup_jobs SET status='review',error='主人已接手核对执行结果' WHERE id=? AND status='running'",[id])?==1,"任务当前不在执行中");
        }
        "prefer_share" => {
            let ip: std::net::IpAddr = field(v, "ip")?.parse()?;
            tx.execute(
                "INSERT OR REPLACE INTO runtime VALUES('shareDefault',?)",
                [share_key(ip, v["protocol"] == "http")],
            )?;
        }
        "unshare" => {
            let ip: std::net::IpAddr = field(v, "ip")?.parse()?;
            let key = share_key(ip, v["protocol"] == "http");
            tx.execute(
                "DELETE FROM runtime WHERE key IN (?,?)",
                params![format!("bind:{key}"), format!("want:{key}")],
            )?;
            tx.execute(
                "DELETE FROM runtime WHERE key='shareDefault' AND value=?",
                [key],
            )?;
        }
        "stop" => {
            tx.execute(
                "DELETE FROM runtime WHERE key IN ('instance','receiveSession')",
                [],
            )?;
        }
        op if op.starts_with("friend_") => out = crate::friends::admin(&tx, op, v)?,
        _ => bail!("未知操作 {op}"),
    }
    tx.commit()?;
    Ok(out)
}
