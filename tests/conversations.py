import json
import os
import select
import signal
import sqlite3
import subprocess
import tempfile
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def check_conversations(owner, http, endpoint, home, host):
    box = "threads"
    owner("box", box=box, guests=True, guestQuota=2)
    path = f"/v1/inboxes/{box}/requests"
    owner("pulse", takeNew=True)
    key = str(uuid.uuid4())
    _, message = http(path, {"body": "Opening"}, **{"Idempotency-Key": key})
    mid = message["id"]
    receipt = "/v1/requests/" + mid
    history = receipt + "/messages"
    assert message["conversationUrl"] == endpoint["origin"] + history
    auth = {"Authorization": "Receipt " + key}
    token = owner("invite", box=box, quota=2)
    bearer = {"Authorization": "Bearer " + http("/v1/exchange", {"code": token["code"]})[1]["token"]}
    assert http(history)[0] == 401 and http(history, **bearer)[0] == 404
    assert http(history + "?after=-2", **auth)[0] == 400
    owner("reply", id=mid, answer="First answer")
    assert owner("pulse", takeNew=True)["newUnread"] == 1
    first = http(history, **auth)[1]
    assert [(e["author"], e["body"]) for e in first["messages"]] == [
        ("sender", "Opening"),
        ("owner", "First answer"),
    ]
    assert all(e["created"] > 0 for e in first["messages"])
    args = dict(id=mid, box=box, key=str(uuid.uuid4()), body="More from owner")
    owner("follow_up", **args)
    owner("follow_up", **args)
    next_key = {"Idempotency-Key": str(uuid.uuid4())}

    def send():
        return http(history, {"body": "More from sender"}, **auth, **next_key)

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda _: send(), range(2)))
    assert sorted(r[0] for r in results) == [200, 201] and results[0][1] == results[1][1]
    snapshot = owner("snapshot", box=box, thread=mid)
    assert snapshot["unread"] == snapshot["messages"][0]["unread"] == 2
    preview = owner("unread_preview")
    assert preview["unread"] == owner("pulse")["unread"]
    assert [r["body"] for r in preview["items"][:2]] == ["More from sender", "Opening"]
    assert all(r["box"] == box and r["sender"] == host and r["created"] > 0 for r in preview["items"][:2])
    unread = [entry["unread_ticket"] for entry in snapshot["thread"]["entries"] if entry["unread_ticket"]]
    # A different mailbox, a stale snapshot, or a repeated acknowledgement cannot clear a new turn.
    assert owner("mark_read", box="inbox", tickets=unread)["changed"] == 0
    assert owner("mark_read", box=box, tickets=unread[:1])["changed"] == 1
    assert owner("mark_read", box=box, tickets=unread[:1])["changed"] == 0
    assert owner("snapshot", box=box)["unread"] == 1
    assert owner("unread_preview")["unread"] == preview["unread"] - 1
    assert owner("pulse", takeNew=True)["newUnread"] == 1
    assert owner("pulse", takeNew=True)["newUnread"] == 0
    assert http(history, {"body": "Different"}, **auth, **next_key)[0] == 409
    assert (
        http(history, {"body": "Over quota"}, **auth, **{"Idempotency-Key": str(uuid.uuid4())})[0] == 429
    )
    assert http(receipt, **auth)[1]["answer"] == "First answer"
    page = http(history + "?after=" + str(first["next"]), **auth)[1]
    assert [r["body"] for r in page["messages"]] == ["More from owner", "More from sender"]
    owner("box", box=box, guests=False)
    assert http(history, {"body": "Closed to guests"}, **auth, **next_key)[0] == 403
    owner("box", box=box, guests=True)
    owner("delete_source", box=box, id="ip:" + host)
    owner("add_ip", box=box, ip=host, inheritQuota=True)
    assert owner("snapshot", box=box)["grants"][0]["used"] == 2
    for i in range(50):
        owner("follow_up", box=box, id=mid, body=f"Update {i}", key=str(uuid.uuid4()))
    first_page = http(history, **auth)[1]
    assert len(first_page["messages"]) == 50 and first_page["hasMore"]
    last_page = http(history + "?after=" + str(first_page["next"]), **auth)[1]
    assert len(last_page["messages"]) == 4 and not last_page["hasMore"]
    thread = owner("snapshot", box=box, thread=mid)["thread"]
    assert thread["hasOlder"] and len(thread["entries"]) == 8 and thread["message"]["turn_count"] == 54
    older = owner("snapshot", box=box, thread=mid, threadBefore=thread["entries"][0]["seq"])["thread"]
    assert older["entries"][-1]["seq"] < thread["entries"][0]["seq"]
    assert "thread" not in owner("snapshot", box="inbox", thread=mid)

    # A row in the released 0.0.2 format has no recorded reply time.
    old_id = uuid.uuid4().hex
    with sqlite3.connect(Path(home) / "inbox.sqlite3") as conn:
        conn.execute(
            "INSERT INTO messages(id,box,sender,idem,body,status,answer) VALUES(?,?,?,?,?,'done',?)",
            (old_id, box, token["id"], uuid.uuid4().hex, "Old request", "Old answer"),
        )
    old_path = "/v1/requests/" + old_id + "/messages"
    old = http(old_path, **bearer)[1]["messages"]
    assert old[-1] == {"seq": 1, "author": "owner", "created": None, "body": "Old answer"}
    assert (
        http(old_path, {"body": "Continue"}, **bearer, **{"Idempotency-Key": str(uuid.uuid4())})[0]
        == 201
    )
    owner("follow_up", box=box, id=old_id, key=str(uuid.uuid4()), body="Current reply")
    assert [e["body"] for e in http(old_path, **bearer)[1]["messages"]] == [
        "Old request",
        "Old answer",
        "Continue",
        "Current reply",
    ]
    watch_guide(http, endpoint, old_id, bearer["Authorization"], box, owner)
    decline_key = {"Idempotency-Key": str(uuid.uuid4())}
    declined = http(path, {"body": "A separate request"}, **bearer, **decline_key)[1]["id"]
    owner("decline", id=declined, answer="Closed")
    closed = "/v1/requests/" + declined + "/messages"
    assert http(closed, **bearer)[1]["status"] == "declined"
    assert http(closed, {"body": "follow-up"}, **bearer, **next_key)[0] == 409
    owner("access", box=box, id=token["id"], blocked=True)
    assert http(old_path, **bearer)[0] == 404
    assert (
        http(old_path, {"body": "Denied"}, **bearer, **{"Idempotency-Key": str(uuid.uuid4())})[0] == 404
    )
    owner("box", box=box, guests=True, guestQuota=20)
    for n in range(6):
        assert http(path, {"body": f"Message {n}"}, **{"Idempotency-Key": str(uuid.uuid4())})[0] == 202
    preview = owner("unread_preview")
    assert preview["older"] and [r["body"] for r in preview["items"]] == [f"Message {n}" for n in (5, 4, 3, 2, 1)]
    older = owner("unread_preview", before=preview["items"][-1]["cursor"])
    assert older["items"][0]["body"] == "Message 0" and older["unread"] == preview["unread"]


def watch_guide(http, endpoint, mid, auth, box, owner):
    english = http("/i/" + box)[1]
    chinese = http("/i/" + box + "?lang=zh")[1]
    script = english.split("## 5. Watch for owner replies")[1].split("```bash\n")[1].split("\n```")[0]
    assert script in chinese and "{{" not in script
    with tempfile.TemporaryDirectory() as cwd:
        env = dict(os.environ, ID=mid, RECEIPT_AUTH=auth, CURL_CA_BUNDLE=endpoint["cert"], NO_PROXY="*")
        cursor = Path(cwd) / (".pigeon-watch-" + mid + ".cursor")
        for expected in [["Old answer", "Current reply"], ["After reconnect"]]:
            if cursor.exists():
                owner("follow_up", box=box, id=mid, key=str(uuid.uuid4()), body="After reconnect")
            process = subprocess.Popen(
                ["bash", "-c", script],
                cwd=cwd,
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                bufsize=0,
                start_new_session=True,
            )
            try:
                for body in expected:
                    assert select.select([process.stdout], [], [], 8)[0], "Watcher emitted no reply"
                    received = json.loads(process.stdout.readline())
                    assert received["body"] == body
                for _ in range(100):
                    if cursor.exists() and int(cursor.read_text()) == received["seq"]:
                        break
                    time.sleep(0.02)
                assert int(cursor.read_text()) == received["seq"] and process.poll() is None
            finally:
                os.killpg(process.pid, signal.SIGTERM)
                try:
                    process.communicate(timeout=3)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.communicate()
