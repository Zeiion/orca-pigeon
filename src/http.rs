use crate::store::{db, hash, secret};
use axum::{
    Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, Path, RawQuery, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::net::SocketAddr;

pub fn router(origin: String) -> Router {
    Router::new()
        .merge(crate::a2a_api::router(&origin))
        .route("/i/{name}", get(guide))
        .route("/openapi.json", get(openapi))
        .route("/v1/exchange", post(exchange))
        .route(
            "/v1/inboxes/{name}/friends/resolve",
            post(crate::friends::resolve),
        )
        .route(
            "/v1/inboxes/{name}/friends/accept",
            post(crate::friends::accept),
        )
        .route("/v1/inboxes/{name}/requests", post(submit))
        .route("/v1/requests/{id}", get(receipt))
        .route("/v1/requests/{id}/messages", get(history).post(append))
        .layer(DefaultBodyLimit::max(32 * 1024))
        .with_state(origin)
}

pub(crate) struct Error(pub u16, pub &'static str);
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (
            StatusCode::from_u16(self.0).unwrap(),
            Json(json!({"error":self.1})),
        )
            .into_response()
    }
}
pub(crate) type Api<T> = Result<T, Error>;
impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        eprintln!("sqlite: {e}");
        Self(503, "storage_unavailable")
    }
}
impl From<anyhow::Error> for Error {
    fn from(e: anyhow::Error) -> Self {
        eprintln!("{e:#}");
        Self(503, "storage_unavailable")
    }
}

async fn openapi(State(origin): State<String>) -> Json<Value> {
    let mut spec: Value = serde_json::from_str(include_str!("openapi.json"))
        .expect("valid embedded OpenAPI document");
    spec["servers"] = json!([{ "url": origin }]);
    Json(spec)
}

fn is_loopback_origin(origin: &str) -> bool {
    origin
        .split_once("://")
        .and_then(|(_, authority)| authority.parse::<SocketAddr>().ok())
        .is_some_and(|addr| addr.ip().is_loopback())
}

async fn guide(
    State(origin): State<String>,
    Path(name): Path<String>,
    RawQuery(query): RawQuery,
) -> Api<impl IntoResponse> {
    let chinese = query
        .as_deref()
        .unwrap_or_default()
        .split('&')
        .any(|p| matches!(p, "lang=zh" | "lang=zh-CN"));
    let conn = db()?;
    let (guest, quota): (bool, i64) = conn
        .query_row(
            "SELECT guests,guest_quota FROM boxes WHERE name=?",
            [&name],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or(Error(404, "unknown_inbox"))?;
    let mut access_note = match (chinese, origin.starts_with("http://")) {
        (true,true) => "当前入口使用 HTTP，凭证、正文和回执均以明文传输，仅适合可信内网。",
        (true,false) => "当前入口使用 HTTPS。使用自签名证书时，客户端会提示无法验证服务身份。",
        (false,true) => "This listener uses HTTP. Use it on a trusted network; credentials, messages and receipts travel in plaintext.",
        (false,false) => "This listener uses HTTPS. Clients need to trust its certificate.",
    }.to_owned();
    if is_loopback_origin(&origin) {
        access_note.push_str(if chinese {
            " 这是本机地址，同事打开它会连到自己的电脑。"
        } else {
            " This loopback address connects to the device that opens it."
        });
        let shared: Option<String> = conn
            .query_row(
                "SELECT json_extract(b.value,'$.origin') FROM runtime s
             JOIN runtime b ON b.key='bind:' || s.value
             JOIN runtime i ON i.key='instance' AND i.value=json_extract(b.value,'$.instance')
             WHERE s.key='shareDefault' AND json_extract(b.value,'$.alive')>unixepoch()-6",
                [],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(shared) = shared.filter(|url| !is_loopback_origin(url)) {
            let label = if chinese {
                "同事使用手册"
            } else {
                "Share this guide with colleagues"
            };
            access_note.push_str(&format!(" {label}: <{shared}/i/{name}>."));
        }
    }
    let guest_policy = match (chinese, guest) {
        (true, true) if quota == -1 => "开放。每个 IP 的默认投递次数不限。".to_owned(),
        (false, true) if quota == -1 => {
            "Open. Each IP has unlimited submissions by default.".to_owned()
        }
        (true, true) => {
            format!("开放。每个 IP 默认累计可投递 {quota} 条，主人可单独调整某个来源的权限和额度。")
        }
        (true, false) => "仅限受邀用户。投递时必须携带此信箱的 Bearer 凭证。".to_owned(),
        (false, true) => format!(
            "Open. Each IP may submit {quota} messages in total by default. The owner can change individual permissions and limits."
        ),
        (false, false) => {
            "Invitation required. Include this inbox's bearer token when submitting a request."
                .to_owned()
        }
    };
    let tls = if origin.starts_with("https://") {
        Some(origin.clone())
    } else {
        let ip = origin
            .strip_prefix("http://")
            .and_then(|s| s.parse::<SocketAddr>().ok())
            .map(|a| a.ip());
        let primary: Option<String> = conn
            .query_row("SELECT value FROM runtime WHERE key='origin'", [], |r| {
                r.get(0)
            })
            .optional()?;
        match primary.filter(|s|s.strip_prefix("https://").and_then(|v|v.parse::<SocketAddr>().ok()).is_some_and(|a|Some(a.ip())==ip)) {
            Some(s)=>Some(s),
            None=>conn.query_row("SELECT json_extract(b.value,'$.origin') FROM runtime b JOIN runtime i ON i.key='instance'
                  WHERE b.key=? AND i.value=json_extract(b.value,'$.instance') AND json_extract(b.value,'$.alive')>unixepoch()-6",
                  [format!("bind:{}",ip.map(|v|v.to_string()).unwrap_or_default())], |r|r.get(0)).optional()?,
        }
    };
    let a2a_info = match crate::a2a_api::public_origin()?.or(tls) {
        Some(url) => (if chinese {include_str!("a2a.zh.md")} else {include_str!("a2a.en.md")}).replace("{{https}}",&url),
        None if chinese => "请主人在此网口启用 HTTPS 收件，再打开 HTTPS 邀请手册获取 A2A 地址。".into(),
        None => "Ask the owner to enable HTTPS on this interface, then open its invitation guide for the A2A address.".into(),
    };
    Ok((
        [
            ("content-type", "text/markdown; charset=utf-8"),
            ("content-language", if chinese { "zh-CN" } else { "en" }),
            ("cache-control", "no-store"),
            ("referrer-policy", "no-referrer"),
        ],
        (if chinese {
            include_str!("guide.md")
        } else {
            include_str!("guide.en.md")
        })
        .replace("{{watch}}", include_str!("watch.sh").trim_end())
        .replace("{{a2a}}", a2a_info.trim_end())
        .replace("{{origin}}", &origin)
        .replace("{{box}}", &name)
        .replace("{{guest_policy}}", &guest_policy)
        .replace("{{access_note}}", &access_note),
    ))
}

#[derive(Deserialize)]
struct Exchange {
    code: String,
}
async fn exchange(Json(req): Json<Exchange>) -> Api<Json<Value>> {
    let token = secret();
    let changed=db()?.execute("UPDATE grants SET invite=NULL,token=? WHERE invite=? AND blocked=0 AND (expires=0 OR expires>unixepoch())",params![hash(&token),hash(&req.code)])?;
    if changed == 0 {
        return Err(Error(403, "invalid_or_redeemed_invite"));
    }
    Ok(Json(json!({"token":token})))
}

pub(crate) fn bearer(headers: &HeaderMap) -> Api<Option<&str>> {
    headers
        .get("authorization")
        .map(|v| {
            v.to_str()
                .ok()
                .and_then(|s| s.strip_prefix("Bearer "))
                .ok_or(Error(401, "invalid_authorization"))
        })
        .transpose()
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Letter {
    body: String,
}

pub(crate) fn invited_sender(conn: &rusqlite::Connection, name: &str, token: &str) -> Api<String> {
    let (id, active): (String, bool) = conn.query_row(
        "SELECT id,blocked=0 AND (expires=0 OR expires>unixepoch()) FROM grants WHERE box=? AND token=?",
        params![name, hash(token)], |r| Ok((r.get(0)?, r.get(1)?)),
    ).optional()?.ok_or(Error(403, "invalid_credential"))?;
    if !active {
        return Err(Error(403, "access_revoked"));
    }
    Ok(id)
}
fn message_key<'a>(headers: &'a HeaderMap, letter: &Letter) -> Api<&'a str> {
    let key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .filter(|s| uuid::Uuid::parse_str(s).is_ok_and(|u| u.get_version_num() == 4))
        .ok_or(Error(400, "use_random_uuid_v4_idempotency_key"))?;
    if letter.body.trim().is_empty() || letter.body.len() > 16384 {
        return Err(Error(400, "invalid_body"));
    }
    Ok(key)
}

fn friend_topic(headers: &HeaderMap) -> Api<Option<(&str, std::borrow::Cow<'_, str>)>> {
    let (topic, subject) = match (
        headers.get("x-pigeon-topic"),
        headers.get("x-pigeon-subject"),
    ) {
        (None, None) => return Ok(None),
        (Some(topic), Some(subject)) => (topic.to_str(), subject.to_str()),
        _ => return Err(Error(400, "invalid_topic")),
    };
    let invalid = || Error(400, "invalid_topic");
    let topic = topic.map_err(|_| invalid())?;
    let raw = subject.map_err(|_| invalid())?;
    if topic.len() != 32
        || !topic
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        || raw.as_bytes().iter().enumerate().any(|(i, c)| {
            *c == b'%'
                && !raw
                    .as_bytes()
                    .get(i + 1..i + 3)
                    .is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
        })
    {
        return Err(invalid());
    }
    let title = percent_encoding::percent_decode_str(raw)
        .decode_utf8()
        .map_err(|_| invalid())?;
    if title.trim().is_empty() || title.len() > 120 || title.chars().any(char::is_control) {
        return Err(invalid());
    }
    Ok(Some((topic, title)))
}

async fn submit(
    Path(name): Path<String>,
    State(origin): State<String>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(letter): Json<Letter>,
) -> Api<(StatusCode, Json<Value>)> {
    let key = message_key(&headers, &letter)?;
    let topic = friend_topic(&headers)?;
    let mut conn = db()?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let guest: bool = tx
        .query_row("SELECT guests FROM boxes WHERE name=?", [&name], |r| {
            r.get(0)
        })
        .optional()?
        .ok_or(Error(404, "unknown_inbox"))?;
    let sender = if let Some(token) = bearer(&headers)? {
        invited_sender(&tx, &name, token)?
    } else {
        if !guest {
            return Err(Error(403, "invitation_required"));
        }
        let id = format!("ip:{}", peer.ip());
        tx.execute(
            "INSERT OR IGNORE INTO grants(id,box,note,auto,quota) VALUES(?,?,'',0,-2)",
            params![id, name],
        )?;
        id
    };
    let (code, id, status) = deliver(
        &tx,
        &name,
        &sender,
        &hash(key),
        &letter.body,
        topic.as_ref().map(|(id, title)| (*id, title.as_ref())),
        None,
    )?;
    tx.commit()?;
    Ok((code, submission(&origin, &id, &status)))
}

fn charge_quota(tx: &rusqlite::Transaction<'_>, name: &str, sender: &str) -> Api<()> {
    let changed = tx.execute(
        "UPDATE grants SET used=used+1 FROM boxes b WHERE grants.box=b.name AND b.name=? AND grants.id=?
         AND CASE grants.quota WHEN -2 THEN b.guest_quota ELSE grants.quota END NOT BETWEEN 0 AND used",
        params![name, sender],
    )?;
    if changed == 0 {
        return Err(Error(429, "quota_exhausted"));
    }
    Ok(())
}

/// Charge and deliver within the caller's transaction, together with its protocol metadata.
pub(crate) fn deliver(
    tx: &rusqlite::Transaction<'_>,
    name: &str,
    sender: &str,
    idem: &str,
    body: &str,
    topic: Option<(&str, &str)>,
    a2a: Option<(&str, &str)>,
) -> Api<(StatusCode, String, String)> {
    let allowed: bool = tx.query_row(
        "SELECT blocked=0 AND (expires=0 OR expires>unixepoch()) FROM grants WHERE id=? AND box=?",
        params![sender, name],
        |r| r.get(0),
    )?;
    if !allowed {
        return Err(Error(403, "access_revoked"));
    }
    if topic.is_some()
        && !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM friends WHERE box=? AND id=? AND out_token IS NOT NULL)",
            params![name, sender],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Err(Error(403, "friend_required"));
    }
    if tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM cleared_requests WHERE box=? AND sender=? AND idem=?)",
        params![name, sender, idem],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(Error(410, "request_cleared"));
    }
    if let Some((id, original, status)) = tx
        .query_row(
            "SELECT id,body,status FROM messages WHERE box=? AND sender=? AND idem=?",
            params![name, sender, idem],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?
    {
        let expected = topic.as_ref().map_or("general", |(topic, _)| *topic);
        if original != body || crate::friends::received_topic(tx, name, sender, &id)? != expected {
            return Err(Error(409, "key_reused_with_different_body"));
        }
        return Ok((StatusCode::OK, id, status));
    }
    charge_quota(tx, name, sender)?;
    let full: bool = tx.query_row(
        "SELECT count(*)>=256 FROM messages WHERE box=? AND status NOT IN ('done','declined')",
        [&name],
        |r| r.get(0),
    )?;
    if full {
        return Err(Error(429, "inbox_full"));
    }
    let id = secret();
    tx.execute(
        "INSERT INTO messages(id,box,sender,idem,body,status) VALUES(?,?,?,?,?,'pending')",
        params![id, name, sender, idem, body],
    )?;
    if let Some((topic, title)) = topic {
        crate::friends::incoming_topic(tx, name, sender, &id, topic, title.trim())?;
    }
    if let Some((context, message)) = a2a {
        tx.execute(
            "INSERT INTO a2a_tasks(request_id,context_id,message_id) VALUES(?,?,?)",
            params![id, context, message],
        )?;
    }
    let settings = crate::conversation::Scope::request(tx, &id)?.settings(tx)?;
    let mut state = "pending";
    if settings.automatic
        && let Some(destination) = settings.destination()
    {
        settings.queue(tx, &id, &destination)?;
        state = "queued";
    }
    Ok((StatusCode::ACCEPTED, id, state.to_owned()))
}

fn submission(origin: &str, id: &str, status: &str) -> Json<Value> {
    Json(
        json!({"id":id,"status":status,"conversationUrl":format!("{origin}/v1/requests/{id}/messages")}),
    )
}

struct Receipt {
    name: String,
    sender: String,
    status: String,
    answer: Option<String>,
    answered_at: Option<i64>,
}

fn authorize(conn: &rusqlite::Connection, id: &str, headers: &HeaderMap) -> Api<Receipt> {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .ok_or(Error(401, "credential_required"))?;
    let (guest, cred) = if let Some(c) = auth.strip_prefix("Receipt ") {
        (true, c)
    } else {
        (
            false,
            bearer(headers)?.ok_or(Error(401, "credential_required"))?,
        )
    };
    conn.query_row("SELECT m.box,m.sender,m.status,CASE WHEN m.status IN ('done','declined') THEN m.answer END,
        (SELECT created FROM request_turns t WHERE t.request_id=m.id AND t.author='owner' AND t.idem='initial-answer')
        FROM messages m JOIN grants g ON g.id=m.sender AND g.box=m.box
        WHERE m.id=?1 AND g.blocked=0 AND (g.expires=0 OR g.expires>unixepoch()) AND
        ((?2 AND m.sender LIKE 'ip:%' AND m.idem=?3) OR (NOT ?2 AND g.token=?3))",
        params![id,guest,hash(cred)],|r|Ok(Receipt{name:r.get(0)?,sender:r.get(1)?,status:r.get(2)?,answer:r.get(3)?,answered_at:r.get(4)?})).optional()?.ok_or(Error(404,"unknown_receipt"))
}

async fn receipt(Path(id): Path<String>, headers: HeaderMap) -> Api<Json<Value>> {
    let r = authorize(&db()?, &id, &headers)?;
    let mut result = json!({"id":id,"status":r.status,"answer":r.answer});
    if let Some(time) = r.answered_at {
        result["answeredAt"] = json!(time);
    }
    Ok(Json(result))
}

async fn history(
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Api<Json<Value>> {
    let mut conn = db()?;
    let tx = conn.transaction()?;
    let r = authorize(&tx, &id, &headers)?;
    let after = match query.as_deref() {
        None | Some("") => -1,
        Some(q) => q
            .strip_prefix("after=")
            .and_then(|n| n.parse::<i64>().ok())
            .filter(|n| *n >= -1)
            .ok_or(Error(400, "invalid_cursor"))?,
    };
    let mut entries = crate::store::rows(
        &tx,
        "SELECT seq,author,body,created FROM conversation_entries WHERE request_id=? AND seq>? ORDER BY seq LIMIT 51",
        params![id, after],
    )?;
    let more = entries.len() > 50;
    entries.truncate(50);
    let next = entries
        .last()
        .and_then(|e| e["seq"].as_i64())
        .unwrap_or(after);
    Ok(Json(
        json!({"id":id,"status":r.status,"messages":entries,"next":next,"hasMore":more}),
    ))
}

async fn append(
    Path(id): Path<String>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(letter): Json<Letter>,
) -> Api<(StatusCode, Json<Value>)> {
    let key = hash(message_key(&headers, &letter)?);
    let mut conn = db()?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let r = authorize(&tx, &id, &headers)?;
    if let Some(ip) = r.sender.strip_prefix("ip:") {
        let guests: bool =
            tx.query_row("SELECT guests FROM boxes WHERE name=?", [&r.name], |row| {
                row.get(0)
            })?;
        if !guests
            || ip
                .parse::<std::net::IpAddr>()
                .ok()
                .map(|a| a.to_canonical())
                != Some(peer.ip().to_canonical())
        {
            return Err(Error(403, "guest_write_denied"));
        }
    }
    let (code, seq) = append_turn(
        &tx,
        &r.name,
        &r.sender,
        &id,
        &key,
        &letter.body,
        r.status != "declined",
    )?;
    tx.commit()?;
    Ok((code, Json(json!({"id":id,"seq":seq}))))
}

pub(crate) fn append_turn(
    tx: &rusqlite::Transaction<'_>,
    name: &str,
    sender: &str,
    id: &str,
    key: &str,
    body: &str,
    open: bool,
) -> Api<(StatusCode, i64)> {
    if let Some((seq,original))=tx.query_row("SELECT seq+1,body FROM request_turns WHERE request_id=? AND author='sender' AND idem=?",params![id,key],|row|Ok((row.get::<_,i64>(0)?,row.get::<_,String>(1)?))).optional()? {
        if original!=body {return Err(Error(409,"key_reused_with_different_body"));}
        return Ok((StatusCode::OK,seq));
    }
    if !open {
        return Err(Error(409, "conversation_closed"));
    }
    charge_quota(tx, name, sender)?;
    tx.execute(
        "INSERT INTO request_turns(request_id,author,body,idem) VALUES(?,'sender',?,?)",
        params![id, body, key],
    )?;
    let seq = tx.last_insert_rowid() + 1;
    crate::conversation::queue_followup(tx, id, seq, true, None)?;
    Ok((StatusCode::CREATED, seq))
}
