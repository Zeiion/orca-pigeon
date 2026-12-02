"""Verify export and both clear modes against disposable on-disk mailboxes."""

import hashlib
import json
import uuid
from pathlib import Path


def check_mailbox_data(owner, http, home, origin):
    box = "archive"
    scope = {"scope": "mailbox", "box": box}
    owner("box", box=box, guests=False)
    grant = owner("invite", box=box, quota=-1, note="Design")
    pending = owner("invite", box=box)
    token, back = uuid.uuid4().hex, uuid.uuid4().hex
    pair = {"code": grant["code"], "origin": origin, "peer_box": "design",
            "peer_id": uuid.uuid4().hex, "name": "Colleague", "token": token, "back_token": back}
    assert http(f"/v1/inboxes/{box}/friends/accept", pair)[0] == 200
    path = f"/v1/inboxes/{box}/requests"
    def send(body, key):
        return http(path, {"body": body}, Authorization="Bearer " + token, **{"Idempotency-Key": key})

    key = str(uuid.uuid4())
    status, req = send("Original", key)
    assert status == 202
    owner("reply", id=req["id"], answer="First answer")
    for i in range(12):
        owner("follow_up", box=box, id=req["id"], body=f"Follow-up {i}", key=str(uuid.uuid4()))
    owner("friend_send", box=box, id=grant["id"], topic=uuid.uuid4().hex, title="Roadmap", body="Outgoing")
    for i in range(21):
        assert send(f"Mail {i}", str(uuid.uuid4()))[0] == 202
    other = owner("snapshot", box="inbox")
    def export(options):
        path = Path(owner("export_data", **options)["path"])
        assert path.parent == Path(home) / "Downloads" and path.stat().st_mode & 0o777 == 0o600
        data = path.read_text()
        hidden = [token, back, pending["code"], key, hashlib.sha256(key.encode()).hexdigest()]
        assert not any(value in data for value in hidden)
        return json.loads(data)

    archive = export(scope)
    assert archive["format"] == "pigeon-export" and archive["mailbox"] == box
    assert any(m["unread"] for m in archive["requestMessages"])
    assert [b["name"] for b in archive["mailboxes"]] == [box]
    assert [f["name"] for f in archive["friends"]] == ["Colleague"]
    assert len(archive["requests"]) == 22
    history = [m["body"] for m in archive["requestMessages"] if m["requestId"] == req["id"]]
    assert history == ["Original", "First answer", *[f"Follow-up {i}" for i in range(12)]]
    assert "Roadmap" in {t["title"] for t in archive["topics"]}
    assert "Outgoing" in {m["body"] for m in archive["friendMessages"]}
    old_job = next(j for j in owner("friend_due") if j["box"] == box)
    owner("clear_data", **scope, mode="history")
    cleared = owner("snapshot", box=box)
    assert not cleared["messages"] and cleared["unread"] == 0 and len(cleared["friends"]) == 1
    assert owner("read_invite", box=box, id=pending["id"]) == pending
    assert next(g for g in cleared["grants"] if g["id"] == grant["id"])["used"] == 22
    archive = export(scope)
    assert all(not archive[k] for k in ("requests", "requestMessages", "friendMessages", "topics"))
    assert send("Original", key) == (410, {"error": "request_cleared"})
    assert http("/v1/requests/" + req["id"], Authorization="Bearer " + token)[0] == 404
    assert send("New after clear", str(uuid.uuid4()))[0] == 202
    owner("friend_send", box=box, id=grant["id"], body="New outgoing")
    owner("friend_result", **{k: old_job[k] for k in ("seq", "msg_key", "box", "friend")},
          status="done", answer="Obsolete result", delay=-1)
    assert "Obsolete result" not in json.dumps(export(scope))
    other_after = owner("snapshot", box="inbox")
    assert all(other_after[k] == other[k] for k in ("messages", "grants", "friends", "unread"))
    owner("clear_data", **scope, mode="everything")
    assert send("Revoked", str(uuid.uuid4()))[0] == 403
    assert http("/v1/exchange", {"code": pending["code"]})[0] == 403
    archive = export(scope)
    assert not any(archive[k] for k in ("sources", "friends", "requests", "requestMessages", "friendMessages", "topics"))
    assert owner("snapshot", box="inbox")["messages"] == other["messages"]
    all_data = export({"scope": "all"})
    assert len(all_data["mailboxes"]) > 1 and all_data["requests"]
    owner("clear_data", scope="all", mode="everything")
    all_cleared = export({"scope": "all"})
    assert all_data["mailboxes"] == all_cleared["mailboxes"]
    assert not any(all_cleared[k] for k in ("sources", "friends", "requests", "requestMessages", "friendMessages", "topics"))
