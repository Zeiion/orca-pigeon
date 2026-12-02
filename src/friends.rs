use crate::http::{Api, Error};
use crate::store::{db, field, hash, rows, secret};
use anyhow::{Context, Result, bail, ensure};
use axum::{
    Json,
    extract::{ConnectInfo, Path},
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::net::SocketAddr;

#[derive(Deserialize)]
pub struct Invite {
    code: String,
}

#[derive(Deserialize)]
pub struct Pair {
    code: String,
    origin: String,
    peer_box: String,
    peer_id: String,
    name: String,
    token: String,
    back_token: String,
}

fn lookup(conn: &Connection, name: &str, digest: &str) -> Api<String> {
    conn.query_row(
        "SELECT g.id FROM grants g LEFT JOIN friends f ON f.box=g.box AND f.id=g.id
        WHERE g.box=?1 AND (g.invite=?2 OR f.last_code=?2) AND g.blocked=0
        AND (g.expires=0 OR g.expires>unixepoch())",
        params![name, digest],
        |r| r.get(0),
    )
    .optional()?
    .ok_or(Error(403, "invalid_or_redeemed_invite"))
}

pub async fn resolve(Path(name): Path<String>, Json(req): Json<Invite>) -> Api<Json<Value>> {
    let conn = db()?;
    let id = lookup(&conn, &name, &hash(&req.code))?;
    let label: Option<String> = conn
        .query_row(
            "SELECT value FROM runtime WHERE key='friendName'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    Ok(Json(json!({"id":id,"name":label.unwrap_or(name)})))
}

fn valid_id(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|c| c.is_ascii_hexdigit())
}

pub async fn accept(
    Path(name): Path<String>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(p): Json<Pair>,
) -> Api<Json<Value>> {
    // Only retain a return address on the actual caller's IP. Clients never follow redirects.
    let addr = p
        .origin
        .strip_prefix("http://")
        .or_else(|| p.origin.strip_prefix("https://"))
        .and_then(|s| s.parse::<SocketAddr>().ok())
        .filter(|a| a.port() != 0 && a.ip().to_canonical() == peer.ip().to_canonical());
    if addr.is_none()
        || !valid_id(&p.peer_id)
        || !valid_id(&p.token)
        || !valid_id(&p.back_token)
        || p.token == p.back_token
        || p.peer_box.is_empty()
        || p.peer_box.len() > 64
        || !p
            .peer_box
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
        || p.name.trim().is_empty()
        || p.name.len() > 128
    {
        return Err(Error(400, "invalid_peer"));
    }
    let mut conn = db()?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let digest = hash(&p.code);
    let id = lookup(&tx, &name, &digest)?;
    let credential = hash(&p.token);
    let old: Option<String> = tx
        .query_row(
            "SELECT peer_id FROM friends WHERE box=? AND id=?",
            params![name, id],
            |r| r.get(0),
        )
        .optional()?;
    if old.as_deref().is_some_and(|s| s != p.peer_id) {
        return Err(Error(409, "already_paired"));
    }
    let changed = tx.execute(
        "UPDATE grants SET invite=NULL,token=? WHERE box=? AND id=? AND invite=?",
        params![credential, name, id, digest],
    )?;
    if changed == 0 {
        let replay: bool = tx.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM friends f JOIN grants g USING(box,id)
                WHERE f.box=? AND f.id=? AND f.last_code=? AND g.token=?
                AND f.out_token=? AND f.peer_id=? AND f.origin=? AND f.peer_box=?
            )",
            params![
                name,
                id,
                digest,
                credential,
                p.back_token,
                p.peer_id,
                p.origin,
                p.peer_box
            ],
            |r| r.get(0),
        )?;
        if !replay {
            return Err(Error(403, "invalid_or_redeemed_invite"));
        }
    } else {
        tx.execute(
            "INSERT INTO friends(box,id,origin,peer_box,peer_id,name,out_token,back_token,last_code)
            VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(box,id) DO UPDATE SET origin=excluded.origin,
            peer_box=excluded.peer_box,name=excluded.name,out_token=excluded.out_token,
            back_token=excluded.back_token,last_code=excluded.last_code",
            params![name, id, p.origin, p.peer_box, p.peer_id, p.name, p.back_token, p.token, digest],
        )?;
        backfill(&tx, &name, &id)?;
    }
    tx.commit()?;
    Ok(Json(json!({"id":id})))
}

fn backfill(conn: &Connection, name: &str, id: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT OR IGNORE INTO friend_chat(box,friend,incoming,msg_key,body,request_id,status,created)
        SELECT box,sender,1,id,body,id,status,created FROM messages
        WHERE box=? AND sender=? ORDER BY rowid",
        params![name, id],
    )?;
    Ok(())
}

const GENERAL: &str = "general";

fn topic_fields<'a>(topic: &'a str, title: &'a str) -> Result<(&'a str, &'a str)> {
    ensure!(!title.chars().any(char::is_control), "invalid_topic_title");
    let title = title.trim();
    ensure!(title.len() <= 120, "invalid_topic_title");
    let topic = if topic.is_empty() { GENERAL } else { topic };
    ensure!(
        topic == GENERAL || (valid_id(topic) && !topic.bytes().any(|b| b.is_ascii_uppercase())),
        "invalid_topic"
    );
    ensure!(topic != GENERAL || title.is_empty(), "invalid_topic_title");
    Ok((topic, title))
}

fn attach_topic(
    tx: &Connection,
    name: &str,
    friend: &str,
    seq: i64,
    topic: &str,
    title: &str,
) -> Result<()> {
    if topic != GENERAL {
        if title.is_empty() {
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM friend_topics WHERE box=? AND friend=? AND id=?)",
                params![name, friend, topic],
                |r| r.get(0),
            )?;
            ensure!(exists, "invalid_topic_title");
        } else {
            tx.execute(
                "INSERT INTO friend_topics(box,friend,id,title) VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
                params![name, friend, topic, title],
            )?;
        }
        tx.execute(
            "INSERT INTO friend_chat_details(seq,topic) VALUES(?,?)",
            params![seq, topic],
        )?;
    }
    Ok(())
}

pub fn incoming_topic(
    tx: &Connection,
    name: &str,
    sender: &str,
    request_id: &str,
    topic: &str,
    title: &str,
) -> Result<()> {
    let (topic, title) = topic_fields(topic, title)?;
    if topic != GENERAL {
        let seq: i64 = tx
            .query_row(
                "SELECT seq FROM friend_chat WHERE box=? AND friend=? AND incoming=1 AND msg_key=?",
                params![name, sender, request_id],
                |r| r.get(0),
            )
            .optional()?
            .context("topic_requires_paired_friend")?;
        attach_topic(tx, name, sender, seq, topic, title)?;
    }
    Ok(())
}

pub fn received_topic(
    tx: &Connection,
    name: &str,
    sender: &str,
    request_id: &str,
) -> Result<String> {
    Ok(tx
        .query_row(
            "SELECT d.topic FROM friend_chat c JOIN friend_chat_details d ON d.seq=c.seq
        WHERE c.box=? AND c.friend=? AND c.incoming=1 AND c.msg_key=?",
            params![name, sender, request_id],
            |r| r.get(0),
        )
        .optional()?
        .unwrap_or_else(|| GENERAL.to_owned()))
}

fn enqueue(
    tx: &Connection,
    name: &str,
    friend: &str,
    key: &str,
    body: &str,
) -> rusqlite::Result<bool> {
    Ok(tx.execute(
        "INSERT INTO friend_chat(box,friend,incoming,msg_key,body,status)
        SELECT f.box,f.id,0,?,?,'sending' FROM friends f JOIN grants g USING(box,id)
        WHERE f.box=? AND f.id=? AND f.out_token IS NOT NULL AND g.blocked=0 AND (g.expires=0 OR g.expires>unixepoch())
        ON CONFLICT(box,friend,incoming,msg_key) DO NOTHING",
        params![key, body, name, friend],
    )? == 1)
}

pub fn mirror_followup(
    tx: &Connection,
    name: &str,
    sender: &str,
    request_id: &str,
    side_key: &str,
    body: &str,
) -> Result<()> {
    // Owner idempotency keys are scoped to a request. The peer's wire keys are scoped to a grant.
    let digest = hash(&format!("follow-up:{request_id}:{side_key}"));
    let bytes = uuid::Uuid::parse_str(&digest[..32])?.into_bytes();
    let key = uuid::Builder::from_random_bytes(bytes)
        .into_uuid()
        .to_string();
    if enqueue(tx, name, sender, &key, body)? {
        let seq = tx.last_insert_rowid();
        let topic = received_topic(tx, name, sender, request_id)?;
        attach_topic(tx, name, sender, seq, &topic, "")?;
    }
    Ok(())
}

pub fn topics(tx: &Connection, name: &str, friend: &str) -> Result<Vec<Value>> {
    rows(tx,
        "WITH events AS (
            SELECT topic,seq,
                CASE WHEN answer_created IS NOT NULL AND answer IS NOT NULL THEN answer ELSE body END AS last_body,
                max(created,coalesce(answer_created,created)) AS latest
            FROM friend_topic_entries WHERE box=?1 AND friend=?2
        ), ranked AS (
            SELECT *,count(*) OVER (PARTITION BY topic) AS count,
                row_number() OVER (PARTITION BY topic ORDER BY latest DESC,seq DESC) AS rank FROM events
        )
        SELECT topic AS id,coalesce(t.title,'') AS title,r.last_body,r.latest AS created,r.count,
            (SELECT count(*) FROM unread_topic_messages u WHERE u.box=?1 AND u.sender=?2 AND u.topic=r.topic) AS unread
        FROM ranked r LEFT JOIN friend_topics t ON t.box=?1 AND t.friend=?2 AND t.id=r.topic
        WHERE rank=1 ORDER BY r.latest DESC,r.seq DESC",
        params![name,friend],
    )
}

pub fn topic_chat(
    tx: &Connection,
    name: &str,
    friend: &str,
    topic: &str,
    before: i64,
) -> Result<Vec<Value>> {
    let (topic, _) = topic_fields(topic, "")?;
    rows(tx,
        "SELECT e.seq,e.topic,e.incoming,e.body,e.created,e.error,e.status,e.answer,e.answer_created,u.ticket AS unread_ticket
        FROM friend_topic_entries e LEFT JOIN unread_topic_messages u ON u.chat_seq=e.seq
        WHERE e.box=? AND e.friend=? AND e.topic=? AND e.seq<? ORDER BY e.seq DESC LIMIT 51",
        params![name,friend,topic,before],
    )
}

pub fn admin(tx: &Connection, op: &str, v: &Value) -> Result<Value> {
    let name = v["box"].as_str().unwrap_or("inbox");
    match op {
        "friend_profile" => {
            tx.execute(
                "INSERT OR REPLACE INTO runtime VALUES('friendName',?)",
                [field(v, "name")?],
            )?;
        }
        "friend_prepare" => {
            let origin = field(v, "origin")?;
            let peer_box = field(v, "peer_box")?;
            let peer_id = field(v, "peer_id")?;
            let label = field(v, "name")?;
            let digest = hash(field(v, "code")?);
            ensure!(valid_id(peer_id), "对方返回了无效的邀请来源");
            let existing: Option<String> = tx
                .query_row(
                    "SELECT id FROM friends WHERE box=? AND origin=? AND peer_box=? AND peer_id=?",
                    params![name, origin, peer_box, peer_id],
                    |r| r.get(0),
                )
                .optional()?;
            let id = if let Some(id) = existing {
                id
            } else {
                let id = secret();
                let back = secret();
                ensure!(
                    tx.execute(
                        "INSERT INTO grants(box,id,note,auto,quota,token,trusted)
                        SELECT name,?,'',0,guest_quota,?,1 FROM boxes WHERE name=?",
                        params![id, hash(&back), name]
                    )? == 1,
                    "本地信箱不存在"
                );
                tx.execute(
                    "INSERT INTO friends(box,id,origin,peer_box,peer_id,name,back_token) VALUES(?,?,?,?,?,?,?)",
                    params![name, id, origin, peer_box, peer_id, label, back],
                )?;
                id
            };
            let allowed: bool = tx.query_row(
                "SELECT blocked=0 AND (expires=0 OR expires>unixepoch()) FROM grants WHERE box=? AND id=?",
                params![name, id],
                |r| r.get(0),
            )?;
            ensure!(allowed, "好友已禁用或过期");
            if tx.query_row(
                "SELECT last_code IS ? AND out_token IS NOT NULL FROM friends WHERE box=? AND id=?",
                params![digest, name, id],
                |r| r.get::<_, bool>(0),
            )? {
                return Ok(json!({"id":id,"ready":true}));
            }
            tx.execute(
                "UPDATE friends SET pending_code=?,pending_token=?
                WHERE box=? AND id=? AND pending_code IS NOT ?",
                params![digest, secret(), name, id, digest],
            )?;
            return Ok(tx.query_row(
                "SELECT pending_token,back_token FROM friends WHERE box=? AND id=?",
                params![name, id],
                |r| Ok(json!({"id":id, "token":r.get::<_, String>(0)?, "back_token":r.get::<_, String>(1)?})),
            )?);
        }
        "friend_finish" => {
            let id = field(v, "id")?;
            let digest = hash(field(v, "code")?);
            let updated = tx.execute(
                "UPDATE friends SET out_token=pending_token,last_code=pending_code,pending_code=NULL,pending_token=NULL
                WHERE box=? AND id=? AND pending_code=?",
                params![name, id, digest],
            )?;
            ensure!(
                updated == 1
                    || tx.query_row(
                        "SELECT last_code IS ? FROM friends WHERE box=? AND id=?",
                        params![digest, name, id],
                        |r| r.get::<_, bool>(0)
                    )?,
                "邀请已更换"
            );
            backfill(tx, name, id)?;
        }
        "friend_send" => {
            let id = field(v, "id")?;
            let body = field(v, "body")?;
            ensure!(body.len() <= 16384, "消息最多 16,384 字节");
            let optional = |k| {
                v.get(k)
                    .map(|s| s.as_str().context("invalid_topic_fields"))
                    .transpose()
            };
            let (topic, title) = topic_fields(
                optional("topic")?.unwrap_or(GENERAL),
                optional("title")?.unwrap_or(""),
            )?;
            let key = if let Some(key) = v.get("key") {
                let key = uuid::Uuid::parse_str(key.as_str().context("invalid_message_key")?)?;
                ensure!(key.get_version_num() == 4, "invalid_message_key");
                key
            } else {
                uuid::Uuid::new_v4()
            }
            .to_string();
            if enqueue(tx, name, id, &key, body)? {
                attach_topic(tx, name, id, tx.last_insert_rowid(), topic, title)?;
            } else {
                let original:Option<(String,String)> = tx.query_row(
                    "SELECT body,topic FROM friend_topic_entries WHERE box=? AND friend=? AND incoming=0 AND msg_key=?",
                    params![name,id,key], |r| Ok((r.get(0)?,r.get(1)?)),
                ).optional()?;
                let (text, thread) = original.context("好友未连接、已禁用或已过期")?;
                ensure!(
                    text == body && thread == topic,
                    "key_reused_with_different_message"
                );
            }
        }
        "friend_due" => {
            let jobs = rows(
                tx,
                "SELECT c.box,c.friend,c.seq,c.msg_key,c.request_id,c.body,f.origin,f.peer_box,f.out_token,d.topic,t.title FROM friend_chat c
                JOIN friends f ON f.box=c.box AND f.id=c.friend
                JOIN grants g ON g.box=f.box AND g.id=f.id
                LEFT JOIN friend_chat_details d ON d.seq=c.seq
                LEFT JOIN friend_topics t ON t.box=c.box AND t.friend=c.friend AND t.id=d.topic
                WHERE c.incoming=0 AND c.next_check>=0 AND c.next_check<=unixepoch() AND f.out_token IS NOT NULL
                AND g.blocked=0 AND (g.expires=0 OR g.expires>unixepoch())
                AND (c.request_id IS NOT NULL OR NOT EXISTS(
                    SELECT 1 FROM friend_chat earlier WHERE earlier.box=c.box AND earlier.friend=c.friend
                    AND earlier.incoming=0 AND earlier.request_id IS NULL AND earlier.next_check>=0 AND earlier.seq<c.seq
                ))
                ORDER BY c.next_check,c.seq LIMIT 6",
                [],
            )?;
            for row in &jobs {
                tx.execute(
                    "UPDATE friend_chat SET next_check=unixepoch()+20 WHERE seq=?",
                    [row["seq"].as_i64().context("无效的消息序号")?],
                )?;
            }
            return Ok(json!(jobs));
        }
        "friend_result" => {
            let status = field(v, "status")?;
            let delay = v["delay"].as_i64().context("缺少重试间隔")?;
            let updated = tx.execute(
                "UPDATE friend_chat SET status=?,request_id=coalesce(?,request_id),answer=coalesce(?,answer),error=?,
                next_check=CASE WHEN ?<0 THEN -1 ELSE unixepoch()+? END WHERE seq=? AND box=? AND friend=? AND msg_key=? AND incoming=0 AND next_check>=0",
                params![status, v["request_id"].as_str(), v["answer"].as_str(), v["error"].as_str(),
                    delay, delay, v["seq"].as_i64(), field(v,"box")?,field(v,"friend")?,field(v,"msg_key")?],
            )?;
            if updated == 1
                && let Some(created) = v["answer_created"].as_i64().filter(|n| *n > 0)
            {
                tx.execute(
                    "INSERT INTO friend_chat_details(seq,answer_created) VALUES(?,?)
                    ON CONFLICT(seq) DO UPDATE SET answer_created=excluded.answer_created",
                    params![v["seq"].as_i64(), created],
                )?;
            }
        }
        "friend_retry" => {
            let updated = tx.execute(
                "UPDATE friend_chat SET next_check=0,error=NULL,status=CASE WHEN request_id IS NULL THEN 'sending' ELSE 'pending' END
                WHERE box=? AND friend=? AND seq=? AND incoming=0 AND error IS NOT NULL",
                params![name, field(v, "id")?, v["seq"].as_i64()],
            )?;
            ensure!(updated == 1, "消息无法重试");
        }
        _ => bail!("未知好友操作"),
    }
    Ok(json!({}))
}
