use anyhow::{Context, Result, bail, ensure};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::{
    fs,
    io::{BufWriter, Write},
    os::unix::fs::OpenOptionsExt,
    path::PathBuf,
};

use crate::store::{field, secret};

fn mailbox<'a>(db: &Connection, input: &'a Value) -> Result<Option<&'a str>> {
    match field(input, "scope")? {
        "all" => Ok(None),
        "mailbox" => {
            let name = field(input, "box")?;
            ensure!(
                db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM boxes WHERE name=?)",
                    [name],
                    |r| r.get::<_, bool>(0)
                )?,
                "信箱不存在"
            );
            Ok(Some(name))
        }
        _ => bail!("未知数据范围"),
    }
}

// Each query returns one public archive record per row. Keep credentials, dispatch
// attempts and receipt keys out of these projections, including in future schemas.
const SECTIONS: &[(&str, &str)] = &[
    ("conversationSettings", "SELECT json_object('box',box,'sender',sender,'scope',scope,'context',context,'responder',json(responder))
        FROM conversation_settings WHERE ?1 IS NULL OR box=?1 ORDER BY box,sender,scope"),
    ("dispatches", "SELECT json_object('box',m.box,'requestId',j.request_id,'turn',coalesce(j.turn_seq+1,0),
        'status',j.status,'target',json(j.target),'context',coalesce(f.context,c.context,''))
        FROM dispatch_jobs j JOIN messages m ON m.id=j.request_id
        LEFT JOIN followup_jobs f ON f.id=j.id LEFT JOIN dispatch_context c ON c.request_id=j.id
        WHERE j.target IS NOT NULL AND (?1 IS NULL OR m.box=?1) ORDER BY j.created,j.position"),
    ("mailboxes", "SELECT json_object('name',name,'guests',guests,'guestQuota',guest_quota,'target',json(target))
        FROM boxes WHERE ?1 IS NULL OR name=?1 ORDER BY name"),
    ("sources", "SELECT json_object('box',g.box,'id',g.id,'note',g.note,'trusted',g.trusted,'blocked',g.blocked,
        'automatic',g.auto,'target',json(r.target),'quota',CASE WHEN g.quota=-2 THEN b.guest_quota ELSE g.quota END,
        'inheritsQuota',g.quota=-2,'used',g.used,'expires',g.expires,'hasPendingInvite',g.invite IS NOT NULL,
        'redeemed',g.token IS NOT NULL) FROM grants g JOIN boxes b ON b.name=g.box
        LEFT JOIN source_routes r USING(box,id) WHERE ?1 IS NULL OR g.box=?1 ORDER BY g.box,g.id"),
    ("friends", "SELECT json_object('box',box,'id',id,'name',name,'origin',origin,'peerMailbox',peer_box,'paired',out_token IS NOT NULL)
        FROM friends WHERE ?1 IS NULL OR box=?1 ORDER BY box,id"),
    ("topics", "SELECT json_object('box',box,'friend',friend,'id',id,'title',title)
        FROM friend_topics WHERE ?1 IS NULL OR box=?1 ORDER BY box,friend,id"),
    ("requests", "SELECT json_object('box',box,'id',id,'sender',sender,'status',status,'target',json(target),'created',created)
        FROM messages WHERE ?1 IS NULL OR box=?1 ORDER BY rowid"),
    ("a2aTasks", "SELECT json_object('requestId',id,'box',box,'contextId',context_id,'messageId',message_id,'state',state,'updated',updated)
        FROM a2a_task_entries WHERE ?1 IS NULL OR box=?1 ORDER BY id"),
    ("requestMessages", "SELECT json_object('requestId',e.request_id,'seq',e.seq,'author',e.author,'body',e.body,'created',e.created,
        'unread',EXISTS(SELECT 1 FROM unread_messages u WHERE u.ticket='mail:'||e.request_id||':'||e.seq))
        FROM conversation_entries e JOIN messages m ON m.id=e.request_id
        WHERE ?1 IS NULL OR m.box=?1 ORDER BY m.rowid,e.seq"),
    ("friendMessages", "SELECT json_object('box',e.box,'friend',e.friend,'topic',e.topic,'seq',e.seq,
        'requestId',c.request_id,'incoming',e.incoming,'body',e.body,'status',e.status,'created',e.created,
        'answer',e.answer,'answeredAt',e.answer_created,'error',e.error,
        'unread',EXISTS(SELECT 1 FROM unread_messages u WHERE u.box=c.box AND u.sender=c.friend AND u.incoming=c.incoming AND u.chat_key=c.msg_key))
        FROM friend_topic_entries e JOIN friend_chat c ON c.seq=e.seq WHERE ?1 IS NULL OR e.box=?1 ORDER BY e.seq"),
];

pub fn export(db: &mut Connection, input: &Value) -> Result<Value> {
    let tx = db.transaction()?;
    let name = mailbox(&tx, input)?;
    let now: i64 = tx.query_row("SELECT unixepoch()", [], |r| r.get(0))?;
    let directory = PathBuf::from(std::env::var_os("HOME").context("Home directory unavailable")?)
        .join("Downloads");
    fs::create_dir_all(&directory)?;
    let stem = format!("Pigeon-{}-{now}-{}", name.unwrap_or("all"), secret());
    let path = directory.join(format!("{stem}.json"));
    let staging = directory.join(format!(".{stem}.tmp"));
    let file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&staging)?;
    let result = (|| -> Result<()> {
        let mut out = BufWriter::new(file);
        write!(
            out,
            "{{\n  \"format\":\"pigeon-export\", \"version\":1, \"exportedAt\":{now}, \"scope\":{}, \"mailbox\":{}",
            input["scope"],
            json!(name)
        )?;
        for &(section, sql) in SECTIONS {
            write!(out, ",\n  \"{section}\": [")?;
            let mut stmt = tx.prepare(sql)?;
            let mut entries = stmt.query([name])?;
            let mut separator = "\n    ";
            while let Some(row) = entries.next()? {
                write!(out, "{separator}{}", row.get::<_, String>(0)?)?;
                separator = ",\n    ";
            }
            write!(out, "\n  ]")?;
        }
        writeln!(out, "\n}}")?;
        out.flush()?;
        out.get_ref().sync_all()?;
        tx.commit()?;
        fs::rename(&staging, &path)?;
        Ok(())
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(staging);
        return Err(e);
    }
    Ok(json!({"path":path}))
}

pub fn clear(tx: &Connection, input: &Value) -> Result<()> {
    let name = mailbox(tx, input)?;
    match field(input, "mode")? {
        "history" => {
            tx.execute("INSERT OR IGNORE INTO cleared_requests(box,sender,idem,charges)
                SELECT m.box,m.sender,m.idem,1+(SELECT count(*) FROM request_turns t WHERE t.request_id=m.id AND t.author='sender')
                FROM messages m WHERE ?1 IS NULL OR m.box=?1",[name])?;
        }
        "everything" => {
            tx.execute(
                "DELETE FROM cleared_requests WHERE ?1 IS NULL OR box=?1",
                [name],
            )?;
            // Grant deletion also removes the relationship, invitation link and custom route.
            tx.execute("DELETE FROM grants WHERE ?1 IS NULL OR box=?1", [name])?;
        }
        _ => bail!("未知清空方式"),
    }
    for sql in [
        "DELETE FROM conversation_settings WHERE ?1 IS NULL OR box=?1",
        "DELETE FROM unread_messages WHERE ?1 IS NULL OR box=?1",
        "DELETE FROM friend_chat_details WHERE seq IN (SELECT seq FROM friend_chat WHERE ?1 IS NULL OR box=?1)",
        "DELETE FROM request_turns WHERE request_id IN (SELECT id FROM messages WHERE ?1 IS NULL OR box=?1)",
        "DELETE FROM friend_chat WHERE ?1 IS NULL OR box=?1",
        "DELETE FROM friend_topics WHERE ?1 IS NULL OR box=?1",
        "DELETE FROM messages WHERE ?1 IS NULL OR box=?1",
    ] {
        tx.execute(sql, [name])?;
    }
    Ok(())
}
