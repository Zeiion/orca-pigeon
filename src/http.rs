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

fn bearer(headers: &HeaderMap) -> Api<Option<&str>> {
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
async fn submit(
    Path(name): Path<String>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(letter): Json<Letter>,
) -> Api<(StatusCode, Json<Value>)> {
    let key = headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .filter(|s| uuid::Uuid::parse_str(s).is_ok_and(|u| u.get_version_num() == 4))
        .ok_or(Error(400, "use_random_uuid_v4_idempotency_key"))?;
    if letter.body.trim().is_empty() || letter.body.len() > 16384 {
        return Err(Error(400, "invalid_body"));
    }
    let mut conn = db()?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (guest, target): (bool, Option<String>) = tx
        .query_row(
            "SELECT guests,target FROM boxes WHERE name=?",
            [&name],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or(Error(404, "unknown_inbox"))?;
    let sender = if let Some(token) = bearer(&headers)? {
        tx.query_row(
            "SELECT id FROM grants WHERE box=? AND token=?",
            params![name, hash(token)],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(Error(403, "invalid_credential"))?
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
    let (allowed, auto, remaining): (bool, bool, bool) = tx.query_row(
        "SELECT blocked=0 AND (expires=0 OR expires>unixepoch()),auto,
        quota=-1 OR used < CASE WHEN quota=-2 THEN guest_quota ELSE quota END
        FROM grants JOIN boxes ON boxes.name=grants.box WHERE id=? AND box=?",
        params![sender, name],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    if !allowed {
        return Err(Error(403, "access_revoked"));
    }
    let idem = hash(key);
    if let Some((id, body, status)) = tx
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
        if body != letter.body {
            return Err(Error(409, "key_reused_with_different_body"));
        }
        return Ok((StatusCode::OK, Json(json!({"id":id,"status":status}))));
    }
    if !remaining {
        return Err(Error(429, "quota_exhausted"));
    }
    let full: bool = tx.query_row(
        "SELECT count(*)>=256 FROM messages WHERE box=? AND status NOT IN ('done','declined')",
        [&name],
        |r| r.get(0),
    )?;
    if full {
        return Err(Error(429, "inbox_full"));
    }
    let id = secret();
    let state = if auto && target.is_some() {
        "queued"
    } else {
        "pending"
    };
    tx.execute(
        "INSERT INTO messages(id,box,sender,idem,body,status,target) VALUES(?,?,?,?,?,?,?)",
        params![id, name, sender, idem, letter.body, state, target],
    )?;
    tx.execute(
        "UPDATE grants SET used=used+1 WHERE id=? AND box=?",
        params![sender, name],
    )?;
    tx.commit()?;
    Ok((StatusCode::ACCEPTED, Json(json!({"id":id,"status":state}))))
}

async fn receipt(Path(id): Path<String>, headers: HeaderMap) -> Api<Json<Value>> {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .ok_or(Error(401, "credential_required"))?;
    let (guest, cred) = if let Some(c) = auth.strip_prefix("Receipt ") {
        (true, c)
    } else {
        (
            false,
            bearer(&headers)?.ok_or(Error(401, "credential_required"))?,
        )
    };
    let result=db()?.query_row("SELECT m.status,CASE WHEN m.status IN ('done','declined') THEN m.answer END FROM messages m JOIN grants g ON g.id=m.sender AND g.box=m.box
        WHERE m.id=?1 AND g.blocked=0 AND (g.expires=0 OR g.expires>unixepoch()) AND
        ((?2 AND m.sender LIKE 'ip:%' AND m.idem=?3) OR (NOT ?2 AND g.token=?3))",
        params![id,guest,hash(cred)],|r|Ok(json!({"id":id,"status":r.get::<_,String>(0)?,"answer":r.get::<_,Option<String>>(1)?}))).optional()?;
    Ok(Json(result.ok_or(Error(404, "unknown_receipt"))?))
}
