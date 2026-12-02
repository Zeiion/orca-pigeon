use super::{Problem, Result, history_limit, sender};
use crate::{
    http,
    store::{db, hash, secret},
};
use a2a::{ListTasksRequest, Message, PartContent, Role};
use axum::http::HeaderMap;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde_json::{Value, json};

fn valid_id(value: &str) -> bool {
    !value.trim().is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
}

pub(super) fn receive(
    name: &str,
    headers: &HeaderMap,
    message: &Message,
    history: i32,
) -> Result<(String, Value)> {
    let mut conn = db()?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let source = sender(&tx, name, headers)?;
    if message.role != Role::User
        || !valid_id(&message.message_id)
        || message.context_id.as_deref().is_some_and(|s| !valid_id(s))
        || message.task_id.as_deref().is_some_and(|s| !valid_id(s))
    {
        return Err(Problem::invalid(
            "Expected a user message with valid identifiers",
        ));
    }
    let parts = message
        .parts
        .iter()
        .map(|part| match &part.content {
            PartContent::Text(text)
                if part.media_type.as_deref().is_none_or(|t| t == "text/plain") =>
            {
                Ok(text.as_str())
            }
            _ => Err(Problem::media()),
        })
        .collect::<Result<Vec<_>>>()?;
    let body = parts.join("\n");
    if body.trim().is_empty() || body.len() > 16384 {
        return Err(Problem::invalid(
            "Text must fit in 16,384 UTF-8 bytes and contain a non-space character",
        ));
    }
    let key = format!("a2a:{}", message.message_id);
    let idem = hash(&key);
    let previous_turn: Option<String> = tx
        .query_row(
            "SELECT t.request_id FROM request_turns t JOIN messages m ON m.id=t.request_id
        WHERE t.author='sender' AND t.idem=? AND m.box=? AND m.sender=?",
            params![key, name, source],
            |r| r.get(0),
        )
        .optional()?;
    if previous_turn.is_some() && previous_turn != message.task_id {
        return Err(Problem::invalid(
            "messageId was already used for another task",
        ));
    }
    let id = if let Some(id) = message.task_id.as_deref() {
        let (context, status): (String, String) = tx
            .query_row(
                "SELECT a.context_id,m.status FROM a2a_tasks a JOIN messages m ON m.id=a.request_id
             WHERE m.box=? AND m.sender=? AND m.id=?",
                params![name, source, id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .ok_or_else(Problem::missing)?;
        if message.context_id.as_ref().is_some_and(|c| c != &context) {
            return Err(Problem::invalid("Task belongs to another context"));
        }
        let opening: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM messages WHERE box=? AND sender=? AND idem=?)",
            params![name, source, idem],
            |r| r.get(0),
        )?;
        if opening {
            return Err(Problem::invalid(
                "messageId was already used to start a task",
            ));
        }
        if previous_turn.is_none() {
            let prior:i64=tx.query_row("SELECT sum(length(CAST(body AS BLOB))+2) FROM conversation_entries WHERE request_id=? AND author='sender'",
                [id],|r|r.get(0))?;
            if prior + body.len() as i64 > 16384 {
                return Err(Problem::invalid("Task input exceeds 16,384 UTF-8 bytes"));
            }
        }
        http::append_turn(
            &tx,
            name,
            &source,
            id,
            &key,
            &body,
            matches!(status.as_str(), "pending" | "claimed" | "queued"),
        )?;
        id.to_owned()
    } else {
        let previous: Option<(String,String,String)> = tx.query_row("SELECT m.id,m.body,a.context_id
            FROM messages m JOIN a2a_tasks a ON a.request_id=m.id WHERE m.box=? AND m.sender=? AND m.idem=?",
            params![name,source,idem],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
        if let Some((id, original, context)) = previous {
            if body != original || message.context_id.as_ref().is_some_and(|c| c != &context) {
                return Err(Problem::invalid(
                    "messageId was already used for a different request",
                ));
            }
            id
        } else {
            let context = message.context_id.clone().unwrap_or_else(secret);
            let paired: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM friends WHERE box=? AND id=? AND out_token IS NOT NULL)",
                params![name,source],|r|r.get(0))?;
            let topic_id = hash(&context);
            let title: String = body
                .trim()
                .chars()
                .take_while(|c| !c.is_control())
                .take(28)
                .collect();
            let topic = paired.then_some((
                &topic_id[..32],
                if title.is_empty() { "A2A" } else { &title },
            ));
            let (_, id, _) = http::deliver(&tx, name, &source, &idem, &body, topic)?;
            tx.execute(
                "INSERT INTO a2a_tasks(request_id,context_id,message_id) VALUES(?,?,?)",
                params![id, context, message.message_id],
            )?;
            id
        }
    };
    let result = task(&tx, name, &source, &id, history, true)?;
    tx.commit()?;
    Ok((id, result))
}

pub(super) fn read(name: &str, headers: &HeaderMap, id: &str, history: i32) -> Result<Value> {
    let mut conn = db()?;
    let tx = conn.transaction()?;
    let source = sender(&tx, name, headers)?;
    task(&tx, name, &source, id, history, true)
}

fn task(
    conn: &Connection,
    name: &str,
    source: &str,
    id: &str,
    history: i32,
    artifacts: bool,
) -> Result<Value> {
    let (context,first,state,timestamp,answer):(String,String,String,String,Option<String>)=conn.query_row(
        "SELECT context_id,message_id,state,strftime('%Y-%m-%dT%H:%M:%SZ',updated,'unixepoch'),answer FROM a2a_task_entries
         WHERE box=? AND sender=? AND id=?",params![name,source,id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))
        .optional()?.ok_or_else(Problem::missing)?;
    let mut result =
        json!({"id":id,"contextId":context,"status":{"state":state,"timestamp":timestamp}});
    if artifacts {
        result["artifacts"] = json!([]);
    }
    if let Some(answer) = answer
        && matches!(
            state.as_str(),
            "TASK_STATE_COMPLETED" | "TASK_STATE_REJECTED"
        )
    {
        let parts = json!([{"text":answer}]);
        result["status"]["message"] = json!({"messageId":format!("{id}:answer"),"taskId":id,"contextId":context,"role":"ROLE_AGENT","parts":parts});
        if artifacts && state == "TASK_STATE_COMPLETED" {
            result["artifacts"] =
                json!([{"artifactId":format!("{id}:reply"),"name":"Reply","parts":parts}]);
        }
    }
    if history > 0 {
        // Freeze A2A history at the first terminal answer; native threads can continue afterwards.
        let mut stmt=conn.prepare("SELECT seq,author,body,
              (SELECT t.idem FROM request_turns t WHERE t.request_id=e.request_id AND t.seq=e.seq-1)
            FROM conversation_entries e WHERE request_id=?1 AND seq<=coalesce(
              (SELECT seq+1 FROM request_turns WHERE request_id=?1 AND idem='initial-answer' AND author='owner'),9223372036854775807)
            ORDER BY seq DESC LIMIT ?2")?;
        let mut messages=stmt.query_map(params![id,history],|r| {
            let seq:i64=r.get(0)?;
            let incoming=r.get::<_,String>(1)?=="sender";
            let key:Option<String>=r.get(3)?;
            let mid=if seq==0 {first.clone()} else if key.as_deref()==Some("initial-answer") {format!("{id}:answer")}
                else {key.as_deref().and_then(|s| s.strip_prefix("a2a:")).map(str::to_owned).unwrap_or_else(||format!("{id}:{seq}"))};
            Ok(json!({"messageId":mid,"taskId":id,"contextId":context,"role":if incoming {"ROLE_USER"} else {"ROLE_AGENT"},
                "parts":[{"text":r.get::<_,String>(2)?}]}))
        })?.collect::<rusqlite::Result<Vec<_>>>()?;
        messages.reverse();
        result["history"] = Value::Array(messages);
    }
    Ok(result)
}

pub(super) fn list(name: &str, headers: &HeaderMap, q: &ListTasksRequest) -> Result<Value> {
    let mut conn = db()?;
    let tx = conn.transaction()?;
    let source = sender(&tx, name, headers)?;
    let page = q.page_size.unwrap_or(50);
    if !(1..=100).contains(&page) {
        return Err(Problem::invalid("pageSize must be 1–100"));
    }
    let history = history_limit(q.history_length, 0)?;
    let cursor = q
        .page_token
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|s| {
            let (time, id) = s
                .split_once('.')
                .ok_or_else(|| Problem::invalid("Invalid pageToken"))?;
            if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(Problem::invalid("Invalid pageToken"));
            }
            Ok((
                time.parse::<i64>()
                    .map_err(|_| Problem::invalid("Invalid pageToken"))?,
                id,
            ))
        })
        .transpose()?
        .unwrap_or((i64::MAX, ""));
    let state = q.status.as_ref().map(|s| json!(s));
    let state = state.as_ref().and_then(Value::as_str);
    let since = q
        .status_timestamp_after
        .map(|s| s.timestamp() + i64::from(s.timestamp_subsec_nanos() > 0));
    let filter =
        "FROM a2a_task_entries WHERE box=?1 AND sender=?2 AND (?3 IS NULL OR context_id=?3)
        AND (?4 IS NULL OR state=?4) AND (?5 IS NULL OR updated>=?5)";
    let count: i64 = tx.query_row(
        &format!("SELECT count(*) {filter}"),
        params![name, source, q.context_id, state, since],
        |r| r.get(0),
    )?;
    let mut stmt = tx.prepare(&format!(
        "SELECT id,updated {filter} AND (updated,id)<(?6,?7) ORDER BY updated DESC,id DESC LIMIT ?8"
    ))?;
    let mut ids = stmt
        .query_map(
            params![
                name,
                source,
                q.context_id,
                state,
                since,
                cursor.0,
                cursor.1,
                page + 1
            ],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)),
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut next = String::new();
    if ids.len() > page as usize {
        ids.truncate(page as usize);
        let (id, time) = &ids[ids.len() - 1];
        next = format!("{time}.{id}");
    }
    let tasks = ids
        .iter()
        .map(|(id, _)| {
            task(
                &tx,
                name,
                &source,
                id,
                history,
                q.include_artifacts.unwrap_or(false),
            )
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(json!({"tasks":tasks,"pageSize":page,"totalSize":count,"nextPageToken":next}))
}
