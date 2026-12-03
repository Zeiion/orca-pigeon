use crate::store::{field, hash, rows, secret, target};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde_json::Value;

pub struct Scope {
    pub mailbox: String,
    sender: String,
    key: String,
    kind: &'static str,
}

impl Scope {
    pub fn request(db: &Connection, id: &str) -> Result<Self> {
        let (mailbox, sender, context, topic, individual): (String, String, Option<String>, Option<String>, bool) =
            db.query_row("SELECT m.box,m.sender,a.context_id,
                CASE WHEN c.seq IS NOT NULL THEN coalesce(d.topic,'general') END,
                EXISTS(SELECT 1 FROM conversation_settings s WHERE s.box=m.box
                    AND s.sender=m.sender AND s.scope='request:'||m.id)
                FROM messages m LEFT JOIN a2a_tasks a ON a.request_id=m.id
                LEFT JOIN friend_chat c ON c.box=m.box AND c.friend=m.sender AND c.incoming=1 AND c.msg_key=m.id
                LEFT JOIN friend_chat_details d ON d.seq=c.seq WHERE m.id=?", [id],
                |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?;
        let (key, kind) = if let Some(context) = context {
            // Paired clients see the same A2A context as a named topic in the Friends panel.
            (format!("topic:{}", &hash(&context)[..32]), "context")
        } else if let Some(topic) = topic.filter(|_| !individual) {
            (format!("topic:{topic}"), "topic")
        } else {
            (format!("request:{id}"), "request")
        };
        Ok(Self {
            mailbox,
            sender,
            key,
            kind,
        })
    }

    pub fn topic(mailbox: &str, friend: &str, topic: &str) -> Self {
        Self {
            mailbox: mailbox.into(),
            sender: friend.into(),
            key: format!("topic:{topic}"),
            kind: "topic",
        }
    }

    pub fn settings(&self, db: &Connection) -> Result<Settings> {
        let (context, responder, inherited, automatic): (String, Option<String>, Option<String>, bool) =
            db.query_row("SELECT coalesce(s.context,''),s.responder,coalesce(r.target,b.target),
                coalesce(g.trusted AND g.auto AND NOT g.blocked AND (g.expires=0 OR g.expires>unixepoch()),0)
                FROM boxes b LEFT JOIN grants g ON g.box=b.name AND g.id=?2
                LEFT JOIN source_routes r ON r.box=g.box AND r.id=g.id
                LEFT JOIN conversation_settings s ON s.box=b.name AND s.sender=?2 AND s.scope=?3
                WHERE b.name=?1", params![self.mailbox,self.sender,self.key],
                |r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
        Ok(Settings {
            scope: self.kind,
            context,
            automatic,
            responder: responder.map(|s| serde_json::from_str(&s)).transpose()?,
            inherited: inherited.map(|s| serde_json::from_str(&s)).transpose()?,
        })
    }
}

#[derive(Serialize)]
pub struct Settings {
    scope: &'static str,
    context: String,
    responder: Option<Value>,
    inherited: Option<Value>,
    pub automatic: bool,
}

impl Settings {
    pub fn destination(&self) -> Option<String> {
        self.responder
            .as_ref()
            .or(self.inherited.as_ref())
            .filter(|t| t["kind"] != "manual")
            .map(Value::to_string)
    }

    pub fn queue(&self, db: &Connection, id: &str, destination: &str) -> Result<()> {
        db.execute(
            "UPDATE messages SET status='queued',target=?,tracking=NULL,attempt=NULL,answer=NULL WHERE id=?",
            params![destination, id],
        )?;
        db.execute("DELETE FROM dispatch_context WHERE request_id=?", [id])?;
        if !self.context.is_empty() {
            db.execute(
                "INSERT INTO dispatch_context(request_id,context) VALUES(?,?)",
                params![id, self.context],
            )?;
        }
        Ok(())
    }
}

pub fn save(db: &Connection, v: &Value) -> Result<()> {
    let mailbox = field(v, "box")?;
    let scope = if let Some(id) = v["thread"].as_str() {
        let scope = Scope::request(db, id)?;
        ensure!(scope.mailbox == mailbox, "Conversation not found");
        scope
    } else {
        let friend = field(v, "friend")?;
        let topic = field(v, "topic")?;
        let exists: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM friends f WHERE box=?1 AND id=?2 AND out_token IS NOT NULL
            AND (?3='general' OR EXISTS(SELECT 1 FROM friend_topics WHERE box=?1 AND friend=?2 AND id=?3)))",
            params![mailbox,friend,topic], |r| r.get(0))?;
        ensure!(exists, "Conversation not found");
        Scope::topic(mailbox, friend, topic)
    };
    let context = v["context"]
        .as_str()
        .context("Expected conversation context")?
        .trim();
    ensure!(context.len() <= 16384, "Context exceeds 16,384 UTF-8 bytes");
    let value = v
        .get("responder")
        .context("Expected conversation responder")?;
    let responder = if value["kind"] == "manual" {
        Some(r#"{"kind":"manual"}"#.to_owned())
    } else {
        target(value)?
    };
    if context.is_empty() && responder.is_none() {
        db.execute(
            "DELETE FROM conversation_settings WHERE box=? AND sender=? AND scope=?",
            params![mailbox, scope.sender, scope.key],
        )?;
    } else {
        db.execute("INSERT INTO conversation_settings(box,sender,scope,context,responder) VALUES(?,?,?,?,?)
            ON CONFLICT(box,sender,scope) DO UPDATE SET context=excluded.context,responder=excluded.responder",
            params![mailbox,scope.sender,scope.key,context,responder])?;
    }
    Ok(())
}

pub fn dispatched_context(db: &Connection, id: &str) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT context FROM dispatch_context WHERE request_id=?",
            [id],
            |r| r.get(0),
        )
        .optional()?)
}

/// A reply to a later turn is appended to the conversation. The original receipt and
/// terminal A2A result remain stable for clients that have already consumed them.
pub fn queue_followup(
    db: &Connection,
    id: &str,
    seq: i64,
    automatic: bool,
    once: Option<String>,
) -> Result<()> {
    let settings = Scope::request(db, id)?.settings(db)?;
    if automatic
        && (!settings.automatic || (settings.context.is_empty() && settings.responder.is_none()))
    {
        return Ok(());
    }
    let Some(destination) = once.or_else(|| settings.destination()) else {
        ensure!(automatic, "请先选择 Orca 目标");
        return Ok(());
    };
    let changed = db.execute("INSERT INTO followup_jobs(id,request_id,turn_seq,status,target,context)
        SELECT ?1,m.id,t.seq,'queued',?4,?5 FROM messages m JOIN request_turns t ON t.request_id=m.id
        WHERE m.id=?2 AND m.status='done' AND t.seq+1=?3 AND t.author='sender'
        AND NOT EXISTS(SELECT 1 FROM request_turns newer WHERE newer.request_id=m.id AND newer.seq>t.seq)
        ON CONFLICT(turn_seq) DO UPDATE SET status='queued',target=excluded.target,context=excluded.context,
            error=NULL,tracking=NULL,attempt=NULL WHERE followup_jobs.status='review' AND NOT ?6",
        params![secret(),id,seq,destination,settings.context,automatic])?;
    ensure!(
        automatic || changed == 1,
        "This turn was already handled or has changed"
    );
    Ok(())
}

pub fn latest_followup(db: &Connection, id: &str) -> Result<Option<Value>> {
    Ok(rows(db,"SELECT id,turn_seq+1 AS turn,status,target,context,tracking,error FROM followup_jobs
        WHERE request_id=? ORDER BY status IN ('starting','running','review') DESC,turn_seq DESC LIMIT 1",[id])?.pop())
}

pub fn start_followup(db: &Connection, job: &mut Value, seq: i64, attempt: &str) -> Result<()> {
    let id = field(job, "id")?;
    db.execute(
        "UPDATE followup_jobs SET status='starting',attempt=? WHERE id=?",
        params![attempt, id],
    )?;
    let (body,context):(String,String) = db.query_row(
        "SELECT t.body,j.context FROM followup_jobs j JOIN request_turns t ON t.seq=j.turn_seq WHERE j.id=?",
        [id],|r| Ok((r.get(0)?,r.get(1)?)))?;
    let mut previous = rows(
        db,
        "SELECT author,substr(body,1,1200) AS body FROM conversation_entries
        WHERE request_id=? AND seq<? ORDER BY seq DESC LIMIT 4",
        params![job["request_id"].as_str(), seq + 1],
    )?;
    previous.reverse();
    job["history"] = serde_json::json!(previous);
    job["body"] = Value::String(body);
    job["context"] = Value::String(context);
    Ok(())
}

pub fn finish_followup(db: &Connection, job: &str, attempt: &str, answer: &str) -> Result<()> {
    let (id,seq,mailbox,sender):(String,i64,String,String) = db.query_row(
        "SELECT j.request_id,j.turn_seq,m.box,m.sender FROM followup_jobs j JOIN messages m ON m.id=j.request_id
         WHERE j.id=? AND j.attempt=? AND j.status IN ('starting','running')",params![job,attempt],
        |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?))).context("任务已更新")?;
    let key = format!("agent-reply:{job}");
    let added = db.execute(
        "INSERT INTO request_turns(request_id,author,body,idem)
        SELECT ?1,'owner',?3,?4 WHERE NOT EXISTS(SELECT 1 FROM request_turns WHERE request_id=?1
        AND seq>?2 AND author='owner' AND idem NOT GLOB 'agent-reply:*')",
        params![id, seq, answer, key],
    )?;
    if added == 1 {
        crate::friends::mirror_followup(db, &mailbox, &sender, &id, &key, answer)?;
    }
    db.execute("UPDATE followup_jobs SET status='done' WHERE id=?", [job])?;
    Ok(())
}
