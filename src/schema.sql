CREATE TABLE IF NOT EXISTS boxes (
    name TEXT PRIMARY KEY,
    guests INTEGER NOT NULL,
    target TEXT,
    guest_quota INTEGER NOT NULL DEFAULT 2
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

INSERT INTO boxes (name, guests) VALUES ('inbox', 1) ON CONFLICT (name) DO NOTHING;
