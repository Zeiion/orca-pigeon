//! A2A v1 HTTP+JSON interface to the same receiver, grants and durable inbox as native mail.
mod tasks;

use crate::{http, store::db};
use a2a::{ListTasksRequest, SendMessageRequest};
use axum::{
    Json, Router,
    extract::{
        Path, Query, Request, State,
        rejection::{JsonRejection, QueryRejection},
    },
    http::{HeaderMap, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

type Result<T> = std::result::Result<T, Problem>;
struct Problem(u16, &'static str, String);
impl Problem {
    fn invalid(detail: &str) -> Self {
        Self(400, "invalid-params", detail.into())
    }
    fn missing() -> Self {
        Self(
            404,
            "task-not-found",
            "Unknown task for this credential".into(),
        )
    }
    fn unsupported(detail: &str) -> Self {
        Self(400, "unsupported-operation", detail.into())
    }
    fn media() -> Self {
        Self(
            400,
            "content-type-not-supported",
            "This inbox accepts text/plain parts".into(),
        )
    }
}
impl From<http::Error> for Problem {
    fn from(e: http::Error) -> Self {
        if e.1 == "conversation_closed" {
            return Self::unsupported("Start another task in the same context");
        }
        Self(e.0, "about:blank", e.1.into())
    }
}
impl From<rusqlite::Error> for Problem {
    fn from(e: rusqlite::Error) -> Self {
        http::Error::from(e).into()
    }
}
impl From<anyhow::Error> for Problem {
    fn from(e: anyhow::Error) -> Self {
        http::Error::from(e).into()
    }
}
impl IntoResponse for Problem {
    fn into_response(self) -> Response {
        let status = StatusCode::from_u16(self.0).unwrap();
        let uri = if self.1 == "about:blank" {
            self.1.into()
        } else {
            format!("https://a2a-protocol.org/errors/{}", self.1)
        };
        let mut body =
            json!({"type":uri,"title":status.canonical_reason(),"status":self.0,"detail":self.2});
        if self.1 == "version-not-supported" {
            body["supportedVersions"] = json!([a2a::VERSION]);
        }
        let mut response = (
            status,
            [(header::CONTENT_TYPE, "application/problem+json")],
            Json(body),
        )
            .into_response();
        if status == StatusCode::UNAUTHORIZED {
            response
                .headers_mut()
                .insert(header::WWW_AUTHENTICATE, "Bearer".parse().unwrap());
        }
        response
    }
}

fn wire(value: Value) -> Response {
    (
        [
            (header::CONTENT_TYPE, "application/a2a+json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        Json(value),
    )
        .into_response()
}

pub(super) fn router(origin: &str) -> Router<String> {
    // The native LAN guide can be served over HTTP. Invitations identify a separate HTTPS
    // listener for A2A, so an A2A client never has to transmit a grant to that HTTP listener.
    if !origin.starts_with("https://") {
        return Router::new();
    }
    let operations = Router::new()
        .route("/a2a/{name}/message:send", post(send))
        .route("/a2a/{name}/tasks", get(list))
        .route("/a2a/{name}/tasks/{id}", get(get_task).post(task_action))
        .route("/a2a/{name}/message:stream", post(unsupported_stream))
        .route(
            "/a2a/{name}/tasks/{id}/pushNotificationConfigs",
            get(unsupported_push).post(unsupported_push),
        )
        .route(
            "/a2a/{name}/tasks/{id}/pushNotificationConfigs/{config}",
            get(unsupported_push).delete(unsupported_push),
        )
        .route("/a2a/{name}/extendedAgentCard", get(unsupported_card))
        .route_layer(middleware::from_fn(check_version));
    operations
        .route("/.well-known/agent-card.json", get(default_card))
        .route("/a2a/{name}/agent-card.json", get(card))
}

async fn check_version(req: Request, next: Next) -> Result<Response> {
    if req
        .headers()
        .get("a2a-version")
        .is_some_and(|v| v != a2a::VERSION)
    {
        return Err(Problem(400, "version-not-supported", "Use A2A 1.0".into()));
    }
    Ok(next.run(req).await)
}
async fn unsupported_stream() -> Problem {
    Problem::unsupported("Poll GetTask for updates")
}
async fn unsupported_push() -> Problem {
    Problem(400, "push-notification-not-supported", "Use GetTask".into())
}
async fn unsupported_card() -> Problem {
    Problem(
        400,
        "extended-agent-card-not-configured",
        "Use the public Agent Card".into(),
    )
}

async fn default_card(origin: State<String>) -> Result<Json<Value>> {
    card(origin, Path("inbox".into())).await
}
/// A deployment may advertise a DNS name on its certificate. Only the operator supplies it.
pub(super) fn public_origin() -> anyhow::Result<Option<String>> {
    let Ok(value) = std::env::var("PIGEON_A2A_ORIGIN") else {
        return Ok(None);
    };
    let uri: axum::http::Uri = value.parse()?;
    let authority = uri
        .authority()
        .filter(|a| {
            !a.host().is_empty()
                && a.as_str()
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-:[]".contains(&b))
        })
        .ok_or_else(|| anyhow::anyhow!("Invalid PIGEON_A2A_ORIGIN hostname"))?;
    anyhow::ensure!(
        uri.scheme_str() == Some("https") && uri.query().is_none() && uri.path() == "/",
        "PIGEON_A2A_ORIGIN must be an HTTPS origin"
    );
    Ok(Some(format!("https://{authority}")))
}
async fn card(State(origin): State<String>, Path(name): Path<String>) -> Result<Json<Value>> {
    let exists: bool = db()?.query_row(
        "SELECT EXISTS(SELECT 1 FROM boxes WHERE name=?)",
        [&name],
        |r| r.get(0),
    )?;
    if !exists {
        return Err(Problem(404, "about:blank", "Unknown mailbox".into()));
    }
    let origin = public_origin()?.unwrap_or(origin);
    Ok(Json(json!({
        "name":format!("Pigeon · {name}"), "description":"Send text tasks to this Orca inbox and read replies.",
        "version":env!("CARGO_PKG_VERSION"),"documentationUrl":format!("{origin}/i/{name}"),
        "supportedInterfaces":[a2a::AgentInterface::new(format!("{origin}/a2a/{name}"),a2a::TRANSPORT_PROTOCOL_HTTP_JSON)],
        "capabilities":{}, "defaultInputModes":["text/plain"],"defaultOutputModes":["text/plain"],
        "skills":[{"id":"inbox","name":"Ask the inbox","description":"Contact the mailbox owner or their configured Orca agent.","tags":["mail","chat","task"]}],
        "securitySchemes":{"invite":{"httpAuthSecurityScheme":{"scheme":"bearer"}}},
        "securityRequirements":[{"schemes":{"invite":{}}}]
    })))
}

fn sender(db: &Connection, name: &str, headers: &HeaderMap) -> Result<String> {
    let token = http::bearer(headers)?.ok_or(Problem(
        401,
        "about:blank",
        "Redeem a Pigeon invitation first".into(),
    ))?;
    Ok(http::invited_sender(db, name, token)?)
}

fn history_limit(value: Option<i32>, default: i32) -> Result<i32> {
    let n = value.unwrap_or(default);
    if n < 0 {
        return Err(Problem::invalid("historyLength must be nonnegative"));
    }
    Ok(n.min(50))
}

async fn send(
    Path(name): Path<String>,
    headers: HeaderMap,
    body: std::result::Result<Json<SendMessageRequest>, JsonRejection>,
) -> Result<Response> {
    let Json(req) =
        body.map_err(|e| Problem(e.status().as_u16(), "invalid-params", e.body_text()))?;
    let cfg = req.configuration.as_ref();
    let history = history_limit(cfg.and_then(|c| c.history_length), 50)?;
    if cfg.is_some_and(|c| c.task_push_notification_config.is_some()) {
        return Err(unsupported_push().await);
    }
    if let Some(modes) = cfg.and_then(|c| c.accepted_output_modes.as_ref())
        && !modes.is_empty()
        && !modes
            .iter()
            .any(|m| matches!(m.as_str(), "text/plain" | "text/*" | "*/*"))
    {
        return Err(Problem::media());
    }
    let immediate = cfg.and_then(|c| c.return_immediately).unwrap_or(false);
    // Bound open blocking sends; polling clients can always use returnImmediately.
    static WAITERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(64);
    let _permit = if immediate {
        None
    } else {
        Some(WAITERS.try_acquire().map_err(|_| {
            Problem(
                429,
                "about:blank",
                "Send with returnImmediately and poll GetTask".into(),
            )
        })?)
    };
    let (id, mut task) = tasks::receive(&name, &headers, &req.message, history)?;
    while !immediate
        && matches!(
            task["status"]["state"].as_str(),
            Some("TASK_STATE_WORKING" | "TASK_STATE_SUBMITTED")
        )
    {
        tokio::time::sleep(Duration::from_secs(1)).await;
        task = tasks::read(&name, &headers, &id, history)?;
    }
    Ok(wire(json!({"task":task})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryQuery {
    history_length: Option<i32>,
}
async fn get_task(
    Path((name, id)): Path<(String, String)>,
    headers: HeaderMap,
    query: std::result::Result<Query<HistoryQuery>, QueryRejection>,
) -> Result<Response> {
    if id.ends_with(":subscribe") {
        return Err(unsupported_stream().await);
    }
    let q = query.map_err(|e| Problem::invalid(&e.body_text()))?;
    Ok(wire(tasks::read(
        &name,
        &headers,
        &id,
        history_limit(q.history_length, 50)?,
    )?))
}
async fn list(
    Path(name): Path<String>,
    headers: HeaderMap,
    query: std::result::Result<Query<ListTasksRequest>, QueryRejection>,
) -> Result<Response> {
    let Query(q) = query.map_err(|e| Problem::invalid(&e.body_text()))?;
    Ok(wire(tasks::list(&name, &headers, &q)?))
}
async fn task_action(
    Path((name, action)): Path<(String, String)>,
    headers: HeaderMap,
) -> Result<Response> {
    let Some(id) = action.strip_suffix(":cancel") else {
        return Err(Problem::unsupported("Unknown task operation"));
    };
    // A running external Orca bot/session cannot reliably be canceled by the receiver.
    tasks::read(&name, &headers, id, 0)?;
    Err(Problem(
        400,
        "task-not-cancelable",
        "Pigeon tasks are handled by the mailbox owner".into(),
    ))
}
