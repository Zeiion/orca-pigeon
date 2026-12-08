CREATE TABLE IF NOT EXISTS boxes (
    name TEXT PRIMARY KEY,
    guests INTEGER NOT NULL,
    target TEXT,
    guest_quota INTEGER NOT NULL DEFAULT -1
);

CREATE TABLE IF NOT EXISTS grants (
    id TEXT NOT NULL,
    box TEXT NOT NULL,
    note TEXT NOT NULL,
    invite TEXT UNIQUE,
    token TEXT UNIQUE,
    auto INTEGER NOT NULL,
    quota INTEGER NOT NULL,
    used INTEGER DEFAULT 0,
    blocked INTEGER DEFAULT 0,
    expires INTEGER DEFAULT 0,
    trusted INTEGER DEFAULT 0,
    PRIMARY KEY (box, id)
);

CREATE TABLE IF NOT EXISTS source_routes (
    box TEXT NOT NULL,
    id TEXT NOT NULL,
    target TEXT NOT NULL,
    PRIMARY KEY (box, id)
);

-- The owner can reopen an unused link. Remote handlers authenticate against grants.invite.
CREATE TABLE IF NOT EXISTS invitation_links (
    box TEXT NOT NULL,
    id TEXT NOT NULL,
    code TEXT NOT NULL,
    origin TEXT,
    PRIMARY KEY (box, id)
);

CREATE TRIGGER IF NOT EXISTS clear_replaced_link AFTER UPDATE OF invite ON grants
WHEN NEW.invite IS NOT OLD.invite
BEGIN
    DELETE FROM invitation_links WHERE box=OLD.box AND id=OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS clear_deleted_link AFTER DELETE ON grants
BEGIN
    DELETE FROM invitation_links WHERE box=OLD.box AND id=OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS delete_source_route AFTER DELETE ON grants
BEGIN
    DELETE FROM source_routes WHERE box=OLD.box AND id=OLD.id;
END;

CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    box TEXT NOT NULL,
    sender TEXT NOT NULL,
    idem TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL,
    target TEXT,
    answer TEXT,
    tracking TEXT,
    attempt TEXT,
    created INTEGER DEFAULT (unixepoch()),
    UNIQUE (box, sender, idem)
);

CREATE TABLE IF NOT EXISTS runtime (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS a2a_tasks (
    request_id TEXT PRIMARY KEY,
    context_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    updated INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS a2a_by_context ON a2a_tasks(context_id);
CREATE VIEW IF NOT EXISTS a2a_task_entries AS
    SELECT m.id,m.box,m.sender,m.answer,a.context_id,a.message_id,a.updated,
        CASE m.status WHEN 'done' THEN 'TASK_STATE_COMPLETED' WHEN 'declined' THEN 'TASK_STATE_REJECTED'
          WHEN 'pending' THEN 'TASK_STATE_SUBMITTED' WHEN 'queued' THEN 'TASK_STATE_SUBMITTED'
          ELSE 'TASK_STATE_WORKING' END AS state
    FROM a2a_tasks a JOIN messages m ON m.id=a.request_id;
CREATE TRIGGER IF NOT EXISTS a2a_status_change AFTER UPDATE OF status ON messages
WHEN NEW.status != OLD.status
BEGIN
    UPDATE a2a_tasks SET updated=unixepoch() WHERE request_id=NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS a2a_remove_task AFTER DELETE ON messages
BEGIN
    DELETE FROM a2a_tasks WHERE request_id=OLD.id;
END;

CREATE TABLE IF NOT EXISTS request_turns (
    seq INTEGER PRIMARY KEY,
    request_id TEXT NOT NULL,
    author TEXT NOT NULL CHECK (author IN ('sender','owner')),
    body TEXT NOT NULL,
    idem TEXT NOT NULL,
    created INTEGER NOT NULL DEFAULT (unixepoch()),
    UNIQUE (request_id, author, idem)
);
CREATE INDEX IF NOT EXISTS request_turn_history ON request_turns(request_id, seq+1);
CREATE INDEX IF NOT EXISTS request_sender_key ON request_turns(idem) WHERE author='sender';

CREATE TRIGGER IF NOT EXISTS record_first_answer AFTER UPDATE OF status ON messages
WHEN NEW.status IN ('done','declined') AND OLD.status NOT IN ('done','declined')
     AND length(NEW.answer)>0
BEGIN
    INSERT INTO request_turns(request_id,author,body,idem)
    VALUES(NEW.id,'owner',NEW.answer,'initial-answer');
END;

-- Older receivers stored the first answer without a timestamp. Reserve positions
-- 0 and 1 for the opening message and an existing undated answer.
CREATE VIEW IF NOT EXISTS conversation_entries AS
    SELECT id AS request_id, 0 AS seq, 'sender' AS author, body, created FROM messages
    UNION ALL
    SELECT id, 1, 'owner', answer, NULL FROM messages m
    WHERE status IN ('done','declined') AND length(answer)>0 AND NOT EXISTS (
        SELECT 1 FROM request_turns t WHERE t.request_id=m.id AND t.author='owner' AND t.idem='initial-answer'
    )
    UNION ALL
    SELECT request_id, seq+1, author, body, created FROM request_turns;

-- Keep only deduplication keys and quota charges after the owner clears history.
CREATE TABLE IF NOT EXISTS cleared_requests (
    box TEXT NOT NULL,
    sender TEXT NOT NULL,
    idem TEXT NOT NULL,
    charges INTEGER NOT NULL,
    PRIMARY KEY (box,sender,idem)
);

CREATE TRIGGER IF NOT EXISTS restore_cleared_usage AFTER INSERT ON grants
WHEN NEW.id GLOB 'ip:*' AND EXISTS (
    SELECT 1 FROM cleared_requests WHERE box=NEW.box AND sender=NEW.id
)
BEGIN
    UPDATE grants SET used=max(used,
        (SELECT sum(charges) FROM cleared_requests WHERE box=NEW.box AND sender=NEW.id) +
        (SELECT count(*) FROM messages m JOIN conversation_entries e ON e.request_id=m.id
         WHERE m.box=NEW.box AND m.sender=NEW.id AND e.author='sender'))
    WHERE box=NEW.box AND id=NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS restore_thread_usage AFTER INSERT ON grants
WHEN NEW.id GLOB 'ip:*' AND EXISTS (
    SELECT 1 FROM messages m JOIN request_turns t ON t.request_id=m.id
    WHERE m.box=NEW.box AND m.sender=NEW.id AND t.author='sender'
)
BEGIN
    UPDATE grants SET used=max(used, (
        SELECT count(*) FROM messages m JOIN conversation_entries e ON e.request_id=m.id
        WHERE m.box=NEW.box AND m.sender=NEW.id AND e.author='sender'
    )) WHERE box=NEW.box AND id=NEW.id;
END;

CREATE VIEW IF NOT EXISTS inbox_conversations AS
    SELECT m.rowid AS seq,m.id,m.box,m.sender,g.note,m.body,m.status,m.target,m.tracking,m.answer,m.created,
        (SELECT count(*) FROM conversation_entries WHERE request_id=m.id) AS turn_count,
        (SELECT substr(body,1,120) FROM conversation_entries WHERE request_id=m.id ORDER BY seq DESC LIMIT 1) AS preview,
        (SELECT author FROM conversation_entries WHERE request_id=m.id ORDER BY seq DESC LIMIT 1) AS last_author,
        (SELECT created FROM conversation_entries WHERE request_id=m.id ORDER BY seq DESC LIMIT 1) AS last_time,
        (SELECT t.title FROM friend_chat c JOIN friend_chat_details d ON d.seq=c.seq
         JOIN friend_topics t ON t.box=c.box AND t.friend=c.friend AND t.id=d.topic
         WHERE c.box=m.box AND c.friend=m.sender AND c.incoming=1 AND c.msg_key=m.id) AS topic_title
    FROM messages m LEFT JOIN grants g ON g.box=m.box AND g.id=m.sender;

CREATE TABLE IF NOT EXISTS friends (
    box TEXT NOT NULL,
    id TEXT NOT NULL,
    origin TEXT NOT NULL,
    peer_box TEXT NOT NULL,
    peer_id TEXT NOT NULL,
    name TEXT NOT NULL,
    out_token TEXT,
    back_token TEXT NOT NULL,
    last_code TEXT,
    pending_code TEXT,
    pending_token TEXT,
    PRIMARY KEY (box, id),
    UNIQUE (box, origin, peer_box, peer_id)
);

CREATE TABLE IF NOT EXISTS friend_chat (
    seq INTEGER PRIMARY KEY,
    box TEXT NOT NULL,
    friend TEXT NOT NULL,
    incoming INTEGER NOT NULL,
    msg_key TEXT NOT NULL,
    body TEXT NOT NULL,
    request_id TEXT,
    status TEXT NOT NULL,
    answer TEXT,
    error TEXT,
    next_check INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL DEFAULT (unixepoch()),
    UNIQUE (box, friend, incoming, msg_key)
);

CREATE INDEX IF NOT EXISTS friend_chat_thread ON friend_chat (box, friend, seq);
CREATE INDEX IF NOT EXISTS friend_chat_due ON friend_chat (incoming, next_check, seq);

CREATE TABLE IF NOT EXISTS conversation_settings (
    box TEXT NOT NULL,
    sender TEXT NOT NULL,
    scope TEXT NOT NULL,
    context TEXT NOT NULL,
    responder TEXT,
    PRIMARY KEY (box, sender, scope)
);
CREATE TABLE IF NOT EXISTS dispatch_context (
    request_id TEXT PRIMARY KEY,
    context TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS followup_jobs (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL,
    turn_seq INTEGER NOT NULL UNIQUE,
    status TEXT NOT NULL,
    target TEXT NOT NULL,
    context TEXT NOT NULL,
    attempt TEXT,
    tracking TEXT,
    error TEXT
);
CREATE INDEX IF NOT EXISTS followups_by_request ON followup_jobs(request_id,turn_seq);
CREATE INDEX IF NOT EXISTS followups_dispatch_status ON followup_jobs(status);
CREATE INDEX IF NOT EXISTS messages_dispatch_status ON messages(status);
CREATE TRIGGER IF NOT EXISTS remove_followup_jobs AFTER DELETE ON messages
BEGIN
    DELETE FROM followup_jobs WHERE request_id=OLD.id;
END;
CREATE VIEW IF NOT EXISTS dispatch_jobs AS
    SELECT id,id AS request_id,NULL AS turn_seq,target,status,created,rowid AS position FROM messages
    UNION ALL
    SELECT j.id,j.request_id,j.turn_seq,j.target,j.status,t.created,j.turn_seq FROM followup_jobs j
    JOIN request_turns t ON t.seq=j.turn_seq;
CREATE TRIGGER IF NOT EXISTS remove_request_settings AFTER DELETE ON messages
BEGIN
    DELETE FROM dispatch_context WHERE request_id=OLD.id;
    DELETE FROM conversation_settings WHERE box=OLD.box AND sender=OLD.sender AND scope='request:'||OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS remove_source_settings AFTER DELETE ON grants
BEGIN
    DELETE FROM conversation_settings WHERE box=OLD.box AND sender=OLD.id;
END;

CREATE TRIGGER IF NOT EXISTS restore_ip_usage AFTER INSERT ON grants
WHEN NEW.id GLOB 'ip:*'
BEGIN
    UPDATE grants
    SET used = max(used, (SELECT count(*) FROM messages WHERE box = NEW.box AND sender = NEW.id))
    WHERE box = NEW.box AND id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS friend_incoming AFTER INSERT ON messages
WHEN EXISTS (SELECT 1 FROM friends WHERE box = NEW.box AND id = NEW.sender)
BEGIN
    INSERT INTO friend_chat (box, friend, incoming, msg_key, body, request_id, status, created)
    VALUES (NEW.box, NEW.sender, 1, NEW.id, NEW.body, NEW.id, NEW.status, NEW.created);
END;

CREATE TRIGGER IF NOT EXISTS friend_delete AFTER DELETE ON grants
BEGIN
    DELETE FROM friends WHERE box = OLD.box AND id = OLD.id;
END;

INSERT INTO boxes (name, guests, guest_quota) VALUES ('inbox', 1, -1) ON CONFLICT (name) DO NOTHING;

CREATE TABLE IF NOT EXISTS friend_topics (
    box TEXT NOT NULL,
    friend TEXT NOT NULL,
    id TEXT NOT NULL,
    title TEXT NOT NULL,
    PRIMARY KEY (box, friend, id)
);

CREATE TABLE IF NOT EXISTS friend_chat_details (
    seq INTEGER PRIMARY KEY,
    topic TEXT NOT NULL DEFAULT 'general',
    answer_created INTEGER
);

CREATE VIEW IF NOT EXISTS friend_topic_entries AS
    SELECT c.box, c.friend, c.seq, coalesce(d.topic,'general') AS topic,
        c.incoming, c.msg_key, c.request_id, c.body, c.created, c.error,
        CASE WHEN m.id IS NULL THEN c.status ELSE m.status END AS status,
        CASE WHEN NOT c.incoming THEN c.answer
             WHEN m.status IN ('done','declined') THEN m.answer END AS answer,
        CASE WHEN c.incoming THEN t.created ELSE d.answer_created END AS answer_created
    FROM friend_chat c
    LEFT JOIN friend_chat_details d ON d.seq=c.seq
    LEFT JOIN messages m ON c.incoming AND m.id=c.request_id
    LEFT JOIN request_turns t ON t.request_id=m.id AND t.author='owner' AND t.idem='initial-answer';

-- A sender can also continue an incoming request through the public conversation endpoint.
-- Its opening message and the owner's replies already have chat entries of their own.
CREATE TRIGGER IF NOT EXISTS friend_sender_followup AFTER INSERT ON request_turns
WHEN NEW.author='sender'
BEGIN
    INSERT INTO friend_chat(box,friend,incoming,msg_key,body,status,created,next_check)
    SELECT c.box,c.friend,1,'turn:' || NEW.seq,NEW.body,'done',NEW.created,-1
    FROM messages m JOIN friend_chat c ON c.box=m.box AND c.friend=m.sender
        AND c.incoming=1 AND c.msg_key=m.id
    JOIN friends f ON f.box=c.box AND f.id=c.friend
    WHERE m.id=NEW.request_id;
    INSERT INTO friend_chat_details(seq,topic)
    SELECT appended.seq,d.topic
    FROM messages m JOIN friend_chat c ON c.box=m.box AND c.friend=m.sender
        AND c.incoming=1 AND c.msg_key=m.id
    JOIN friend_chat_details d ON d.seq=c.seq
    JOIN friend_chat appended ON appended.box=c.box AND appended.friend=c.friend
        AND appended.incoming=1 AND appended.msg_key='turn:' || NEW.seq
    WHERE m.id=NEW.request_id;
END;

-- A single incoming message can appear in the inbox and in a friend topic.
CREATE TABLE IF NOT EXISTS unread_messages (
    ticket TEXT PRIMARY KEY,
    box TEXT NOT NULL,
    sender TEXT NOT NULL,
    request_id TEXT,
    incoming INTEGER NOT NULL,
    chat_key TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS unread_by_chat ON unread_messages(box,sender,incoming,chat_key);
CREATE INDEX IF NOT EXISTS unread_by_request ON unread_messages(request_id);

CREATE TABLE IF NOT EXISTS notification_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    unread_dot INTEGER NOT NULL DEFAULT 1,
    desktop INTEGER NOT NULL DEFAULT 1
);
INSERT OR IGNORE INTO notification_settings(id) VALUES(1);

-- Keep only arrivals that are still unread and have yet to be announced.
CREATE TABLE IF NOT EXISTS pending_notifications (ticket TEXT PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS queue_notification AFTER INSERT ON unread_messages
WHEN (SELECT desktop FROM notification_settings WHERE id=1)
BEGIN
    INSERT INTO pending_notifications VALUES(NEW.ticket);
END;
CREATE TRIGGER IF NOT EXISTS cancel_notification AFTER DELETE ON unread_messages
BEGIN
    DELETE FROM pending_notifications WHERE ticket=OLD.ticket;
END;

CREATE TRIGGER IF NOT EXISTS unread_incoming AFTER INSERT ON messages
BEGIN
    INSERT INTO unread_messages VALUES('mail:'||NEW.id||':0',NEW.box,NEW.sender,NEW.id,1,NEW.id);
END;
CREATE TRIGGER IF NOT EXISTS unread_followup AFTER INSERT ON request_turns WHEN NEW.author='sender'
BEGIN
    INSERT INTO unread_messages SELECT 'mail:'||m.id||':'||(NEW.seq+1),m.box,m.sender,m.id,1,'turn:'||NEW.seq
    FROM messages m WHERE m.id=NEW.request_id;
END;
CREATE TRIGGER IF NOT EXISTS unread_friend_answer AFTER UPDATE OF answer ON friend_chat
WHEN NEW.incoming=0 AND length(NEW.answer)>0 AND coalesce(OLD.answer,'')=''
BEGIN
    INSERT INTO unread_messages VALUES('answer:'||NEW.seq,NEW.box,NEW.friend,NULL,0,NEW.msg_key);
END;
CREATE TRIGGER IF NOT EXISTS unread_remove_friend AFTER DELETE ON friends
BEGIN
    DELETE FROM unread_messages WHERE box=OLD.box AND sender=OLD.id AND incoming=0;
END;
CREATE VIEW IF NOT EXISTS unread_topic_messages AS
    SELECT u.ticket,u.box,u.sender,c.seq AS chat_seq,coalesce(d.topic,'general') AS topic
    FROM unread_messages u JOIN friend_chat c
        ON c.box=u.box AND c.friend=u.sender AND c.incoming=u.incoming AND c.msg_key=u.chat_key
    LEFT JOIN friend_chat_details d ON d.seq=c.seq;
