"""Exercise the installed wire protocol, owner actions, and crash recovery."""

import json
import os
import sqlite3
import ssl
import subprocess
import tempfile
import uuid
from conversations import check_conversations
from mailbox_data import check_mailbox_data
from concurrent.futures import ThreadPoolExecutor
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPSHandler, ProxyHandler, Request, build_opener


def check_initial_schema(home):
    binary = os.environ["PIGEON_BIN"]
    env = dict(os.environ, PIGEON_HOME=home)

    def snapshot():
        return json.loads(subprocess.check_output([binary, "snapshot"], env=env))

    with ThreadPoolExecutor(8) as pool:
        results = [pool.submit(snapshot) for _ in range(8)]
        for result in results:
            initial = result.result()
            assert initial["boxes"] == [{"name": "inbox", "guests": 1, "target": None, "guest_quota": -1}]
            assert initial["grants"] == [] and initial["messages"] == [] and initial["friends"] == []
    with sqlite3.connect(os.path.join(home, "inbox.sqlite3")) as database:
        assert database.execute("PRAGMA journal_mode").fetchone() == ("wal",)
        tables = {row[0] for row in database.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        assert tables == {"boxes", "grants", "source_routes", "invitation_links", "cleared_requests", "messages", "runtime", "friends", "friend_chat",
                          "request_turns", "friend_topics", "friend_chat_details", "unread_messages",
                          "notification_settings", "pending_notifications", "a2a_tasks", "conversation_settings",
                          "dispatch_context", "followup_jobs"}
        database.execute("UPDATE boxes SET guests=0,guest_quota=9 WHERE name='inbox'")
    assert snapshot()["boxes"] == [{"name": "inbox", "guests": 0, "target": None, "guest_quota": 9}]


def check_shared_address(binary, env, owner, endpoint, protocol):
    primary = urlsplit(endpoint["origin"])
    ip = "::1" if primary.hostname != "::1" else "127.0.0.1"
    plain = protocol == "http"
    port = (primary.port + 1 if primary.port < 65535 else 65534) if plain else primary.port
    address = f"[{ip}]:{port}" if ":" in ip else f"{ip}:{port}"
    state = {r["key"]: r["value"] for r in owner("snapshot")["service"]}
    alias = subprocess.Popen(
        [binary, "share", address, state["instance"]] + (["--http"] if plain else []),
        env=env,
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        info = json.loads(alias.stdout.readline())
        assert info["origin"] == protocol + "://" + address
        if plain:
            assert info["cert"] is None
            opener = build_opener(ProxyHandler({}))
        else:
            tls = ssl.create_default_context(cafile=info["cert"])
            opener = build_opener(ProxyHandler({}), HTTPSHandler(context=tls))
        owner("box", box="interfaces", guests=False)
        check_protocol(opener, info["origin"], "interfaces")
        invite = owner("invite", box="interfaces", quota=1)
        exchange = Request(
            info["origin"] + "/v1/exchange",
            json.dumps({"code": invite["code"]}).encode(),
            {"Content-Type": "application/json"},
        )
        with opener.open(exchange, timeout=3) as res:
            token = json.load(res)["token"]
        # Both addresses serve the same invitation and quota.
        tls = ssl.create_default_context(cafile=endpoint["cert"])
        primary_client = build_opener(ProxyHandler({}), HTTPSHandler(context=tls))
        req = Request(
            endpoint["origin"] + "/v1/inboxes/interfaces/requests",
            b'{"body":"Network test"}',
            {
                "Content-Type": "application/json",
                "Authorization": "Bearer " + token,
                "Idempotency-Key": str(uuid.uuid4()),
            },
        )
        with primary_client.open(req, timeout=3) as res:
            assert res.status == 202
        owner("unshare", ip=ip, protocol=protocol)
        assert alias.wait(timeout=4) == 0
        state = {r["key"] for r in owner("snapshot")["service"]}
        key = "http/" + ip if plain else ip
        assert "bind:" + key not in state and "want:" + key not in state
    finally:
        if alias.poll() is None:
            alias.terminate()
            alias.wait(timeout=3)


def check_protocol(opener, origin, box):
    headers = {"Host": "example.invalid", "X-Forwarded-Host": "example.invalid"}
    with opener.open(Request(f"{origin}/i/{box}", headers=headers), timeout=3) as res:
        assert res.headers.get_content_type() == "text/markdown"
        assert res.headers["Content-Language"] == "en"
        guide = res.read().decode()
        assert "Only the inviter needs to run a receiver" in guide and "Both people need to start receiving" in guide
        assert "orca.dev/plugins" in guide and "?lang=zh" in guide
        assert "/downloads/" not in guide and "github.com" not in guide.lower()
    with opener.open(f"{origin}/i/{box}?lang=zh", timeout=3) as res:
        assert res.headers["Content-Language"] == "zh-CN"
        localized = res.read().decode()
        assert "只需邀请方启用收件" in localized and "双方都要启用收件" in localized
        assert "orca.dev/plugins" in localized and "Pigeon" in localized
        assert "/downloads/" not in localized and "github.com" not in localized.lower()
    paths = {
        "/i/{name}": "get",
        "/v1/exchange": "post",
        "/v1/inboxes/{name}/requests": "post",
        "/v1/requests/{id}": "get",
        "/v1/requests/{id}/messages": "get",
    }
    assert origin + "/openapi.json" in guide and "example.invalid" not in guide
    assert all(origin + p.replace("{name}", box) in guide for p in paths)
    with opener.open(Request(origin + "/openapi.json", headers=headers), timeout=3) as res:
        assert res.headers.get_content_type() == "application/json"
        spec = json.load(res)
    assert spec["openapi"] == "3.1.0" and spec["servers"] == [{"url": origin}]
    assert not any(path.startswith("/downloads/") for path in spec["paths"])
    assert all(method in spec["paths"][p] for p, method in paths.items())


def check_reissue(owner, http, host):
    box = "reissue"
    owner("box", box=box, guests=False)
    first = owner("invite", box=box, note="teammate", quota=1, auto=True, origin="http://[::1]:9469")
    source = {"box": box, "id": first["id"]}
    assert owner("read_invite", **source) == first
    assert first["origin"] == "http://[::1]:9469"
    snap = owner("snapshot", box=box)
    assert first["code"] not in json.dumps(snap) and snap["grants"][0]["unpaired_invitation"]

    def exchange(invite):
        return http("/v1/exchange", {"code": invite["code"]})

    second = owner("reissue_invite", **source)
    assert owner("read_invite", **source) == second
    assert second["id"] == first["id"] and second["invite_tag"] != first["invite_tag"]
    assert exchange(first)[0] == 403
    old_auth = {"Authorization": "Bearer " + exchange(second)[1]["token"]}
    path = f"/v1/inboxes/{box}/requests"
    status, msg = http(path, {"body": "saved"}, **old_auth, **{"Idempotency-Key": str(uuid.uuid4())})
    assert status == 202
    receipt = "/v1/requests/" + msg["id"]
    before = owner("snapshot", box=box)["grants"]
    with ThreadPoolExecutor(2) as pool:
        invitations = list(pool.map(lambda _: owner("reissue_invite", **source), range(2)))
    assert http(receipt, **old_auth)[0] == 200
    after = owner("snapshot", box=box)["grants"]
    assert len(after) == 1 and after[0]["invite_tag"] in [r["invite_tag"] for r in invitations]
    assert after == [dict(before[0], invite_tag=after[0]["invite_tag"], link_saved=1)]
    results = [exchange(invite) for invite in invitations]
    assert sorted(status for status, _ in results) == [200, 403]
    token = next(response["token"] for status, response in results if status == 200)
    new_auth = {"Authorization": "Bearer " + token}
    assert http(receipt, **old_auth)[0] == 404
    assert http(receipt, **new_auth)[0] == 200
    assert http(path, {"body": "more"}, **new_auth, **{"Idempotency-Key": str(uuid.uuid4())})[0] == 429
    assert owner("snapshot", box=box)["grants"] == before

    ip_id = owner("add_ip", box=box, ip=host)["id"]

    def rejected(data):
        try:
            owner("reissue_invite", **data)
        except AssertionError as error:
            assert "邀请来源" in str(error)
        else:
            raise AssertionError("Unexpected reissue")

    rejected({"box": box, "id": ip_id})
    rejected({"box": "inbox", "id": first["id"]})
    owner("access", **source, blocked=True)
    rejected(source)
    owner("access", **source, expires=1)
    rejected(source)

    pending = owner("invite", box=box)
    ref = {"box": box, "id": pending["id"]}
    changed = owner("reissue_invite", **ref)
    for op, data in [
        ("delete_invitation", {**ref, "invite_tag": pending["invite_tag"]}),
        ("read_invite", {"box": "inbox", "id": pending["id"]}),
        ("read_invite", source),
        ("delete_invitation", {"box": box, "id": ip_id}),
    ]:
        try:
            owner(op, **data)
        except AssertionError as error:
            assert "error" in str(error)
        else:
            raise AssertionError(f"Unexpected success for {op}")
    assert owner("read_invite", **ref) == changed
    owner("delete_invitation", **ref, invite_tag=changed["invite_tag"])
    assert exchange(changed)[0] == 403
    assert not any(r["id"] == pending["id"] for r in owner("snapshot", box=box)["grants"])


def check_sender_routes(owner, http, host):
    box = "routes"
    default = {"kind": "bot", "id": "mailbox-bot"}
    custom = {"kind": "new", "agent": "codex", "workspace": "design", "model": "example"}
    owner("box", box=box, guests=True)

    def send(token=None):
        headers = {"Idempotency-Key": str(uuid.uuid4())}
        if token:
            headers["Authorization"] = "Bearer " + token
        status, receipt = http(f"/v1/inboxes/{box}/requests", {"body": "Review this"}, **headers)
        assert status == 202
        return receipt

    def redeem(grant):
        return http("/v1/exchange", {"code": grant["code"]})[1]["token"]

    def route_of(receipt):
        message = next(m for m in owner("snapshot", box=box)["messages"] if m["id"] == receipt["id"])
        return message["status"], json.loads(message["target"]) if message["target"] else None

    invitation = owner("invite", box=box, auto=True, target=custom, quota=-1)
    source = {"box": box, "id": invitation["id"], "quota": -1}
    token = redeem(owner("reissue_invite", **source))
    other = redeem(owner("invite", box=box, auto=True, quota=-1))
    first = send(token)
    assert route_of(first) == ("queued", custom)
    assert route_of(send(other)) == ("pending", None)
    owner("box", box=box, guests=True, target=default)
    assert route_of(send(other)) == ("queued", default)
    assert route_of(send(token)) == ("queued", custom)
    assert route_of(send()) == ("pending", None)
    try:
        owner("access", box=box, id=f"ip:{host}", auto=True, target=custom)
    except AssertionError as error:
        assert "自动执行需要先信任此来源" in str(error)
    else:
        raise AssertionError("Untrusted guest accepted an automatic route")
    owner("access", **source, auto=True, target=None)
    assert route_of(send(token)) == ("queued", default)
    owner("access", **source, auto=False)
    assert route_of(send(token)) == ("pending", None)
    assert route_of(first) == ("queued", custom)
    owner("access", **source, auto=True, target=custom)
    owner("access", **source, trusted=False)
    assert route_of(send(token)) == ("pending", None)
    row = next(r for r in owner("snapshot", box=box)["grants"] if r["id"] == source["id"])
    assert not row["trusted"] and not row["auto"] and row["route_target"] is None


def exercise(home):
    binary = os.environ["PIGEON_BIN"]
    env = dict(os.environ, PIGEON_HOME=home, HOME=home)

    def owner(action, **data):
        result = json.loads(
            subprocess.check_output(
                [binary, "control"],
                input=json.dumps({"op": action, "data": data}) + "\n",
                text=True,
                env=env,
            )
        )
        assert "error" not in result, result
        return result["result"]

    host = os.environ.get("PIGEON_TEST_IP", "127.0.0.1").strip("[]")
    daemon = subprocess.Popen(
        [binary, "serve", f"[{host}]:0" if ":" in host else f"{host}:0", "--keep"],
        env=env,
        text=True,
        stdout=subprocess.PIPE,
    )
    try:
        endpoint = json.loads(daemon.stdout.readline())
        for protocol in ("https", "http"):
            check_shared_address(binary, env, owner, endpoint, protocol)
        tls = ssl.create_default_context(cafile=endpoint["cert"])
        opener = build_opener(ProxyHandler({}), HTTPSHandler(context=tls))
        check_protocol(opener, endpoint["origin"], "inbox")

        def http(path, body=None, **headers):
            request = Request(
                endpoint["origin"] + path,
                None if body is None else json.dumps(body).encode(),
                {"Content-Type": "application/json", **headers},
            )
            try:
                with opener.open(request, timeout=5) as r:
                    raw = r.read().decode()
                    return r.status, json.loads(raw) if raw.startswith("{") else raw
            except HTTPError as e:
                return e.code, json.load(e)

        assert "Idempotency-Key" in http("/i/inbox")[1]
        owner("box", box="alerts", guests=True, guestQuota=10)
        def arrival():
            status, msg = http("/v1/inboxes/alerts/requests", {"body": "Hello"},
                               **{"Idempotency-Key": str(uuid.uuid4())})
            assert status == 202
            return "mail:" + msg["id"] + ":0"

        owner("pulse", takeNew=True)
        opened = arrival()
        arrival()
        arrival()
        owner("mark_read", box="alerts", tickets=[opened])
        assert owner("pulse", takeNew=True)["newUnread"] == 2
        assert owner("pulse", takeNew=True)["newUnread"] == 0
        arrival()
        owner("set_notification", key="desktop", enabled=False)
        arrival()
        owner("set_notification", key="desktop", enabled=True)
        assert owner("pulse", takeNew=True)["newUnread"] == 0
        assert owner("snapshot", box="alerts")["unread"] == 4
        check_reissue(owner, http, host)
        check_conversations(owner, http, endpoint, home, host)
        owner("box", box="crud", guests=True, guestQuota=2)
        grant = owner("add_ip", box="crud", ip=host, inheritQuota=True, note="original")
        grant_id = grant["id"]
        for ip, expected in [(host, "该 IP 已存在"), ("invalid", "IPv4 或 IPv6")]:
            try:
                owner("add_ip", box="crud", ip=ip)
            except AssertionError as e:
                assert expected in str(e)
            else:
                raise AssertionError("Invalid or duplicate IP accepted")
        owner("access", box="crud", id=grant_id, note="updated", trusted=True, quota=4)
        invite = owner("invite", box="crud", quota=2)
        token = http("/v1/exchange", {"code": invite["code"]})[1]["token"]
        path = "/v1/inboxes/crud/requests"

        def send_as(**auth):
            headers = {**auth, "Idempotency-Key": str(uuid.uuid4())}
            return http(path, {"body": "saved history"}, **headers)

        assert send_as()[0] == 202
        auth = {"Authorization": "Bearer " + token}
        status, msg = send_as(**auth)
        assert status == 202
        owner("delete_source", box="crud", id=invite["id"])
        assert send_as(**auth)[0] == 403
        assert http("/v1/requests/" + msg["id"], **auth)[0] == 404
        pending = owner("invite", box="crud")
        owner("delete_source", box="crud", id=pending["id"])
        assert http("/v1/exchange", {"code": pending["code"]})[0] == 403
        owner("delete_source", box="crud", id=grant_id)
        snap = owner("snapshot", box="crud")
        assert not snap["grants"] and len(snap["messages"]) == 2
        assert send_as()[0] == 202 and send_as()[0] == 429
        restored = owner("snapshot", box="crud")["grants"][0]
        assert restored["used"] == 2 and restored["inherits_quota"] and not restored["trusted"]
        owner("box", box="quota", guests=True, guestQuota=1)
        qpath = "/v1/inboxes/quota/requests"

        def guest_send():
            headers = {"Idempotency-Key": str(uuid.uuid4())}
            return http(qpath, {"body": "guest"}, **headers)[0]

        assert "1 条" in http("/i/quota?lang=zh")[1]
        assert [guest_send(), guest_send()] == [202, 429]
        owner("box", box="quota", guests=True, guestQuota=3)
        assert [guest_send(), guest_send(), guest_send()] == [202, 202, 429]
        g = owner("snapshot", box="quota")["grants"][0]
        assert g["inherits_quota"] and g["used"] == 3
        owner("access", box="quota", id=g["id"], quota=5)
        owner("box", box="quota", guests=True, guestQuota=1)
        assert guest_send() == 202
        owner("access", box="quota", id=g["id"], inheritQuota=True)
        assert guest_send() == 429
        owner("box", box="quota", guests=True, guestQuota=-1)
        assert guest_send() == 202
        assert "不限" in http("/i/quota?lang=zh")[1] and "unlimited" in http("/i/quota")[1]
        key = str(uuid.uuid4())
        status, msg = http(qpath, {"body": "Unlimited"}, **{"Idempotency-Key": key})
        assert status == 202
        auth = {"Authorization": "Receipt " + key, "Idempotency-Key": str(uuid.uuid4())}
        assert http("/v1/requests/" + msg["id"] + "/messages", {"body": "Follow-up"}, **auth)[0] == 201
        owner("box", box="quota", guests=False)
        assert guest_send() == 403 and "仅限受邀" in http("/i/quota?lang=zh")[1]
        path = "/v1/inboxes/inbox/requests"
        owner("box", box="inbox", guests=True, guestQuota=2)
        key = str(uuid.uuid4())
        headers = {"Idempotency-Key": key}
        body = {"body": "请认领这封信"}
        with ThreadPoolExecutor(4) as pool:
            replies = list(pool.map(lambda _: http(path, body, **headers), range(4)))
        assert sorted(s for s, _ in replies) == [200, 200, 200, 202]
        assert len({m["id"] for _, m in replies}) == 1
        item = replies[0][1]["id"]
        assert http(path, {"body": "不同正文"}, **headers)[0] == 409
        assert http(path, body, **{"Idempotency-Key": str(uuid.uuid4())})[0] == 202
        assert http(path, body, **{"Idempotency-Key": str(uuid.uuid4())})[0] == 429
        receipt = "/v1/requests/" + item
        assert http(receipt, Authorization="Receipt " + str(uuid.uuid4()))[0] == 404
        owner("claim", id=item)
        owner("reply", id=item, answer="收到")
        status, answer = http(receipt, Authorization="Receipt " + key)
        assert status == 200 and answer.pop("answeredAt") > 0
        assert answer == {"id": item, "status": "done", "answer": "收到"}
        owner("box", box="inbox", guests=False, target={"kind": "bot", "id": "test"})
        assert http(path, body, **headers)[0] == 403
        grant = owner("invite", auto=True, quota=1, note="receiver test")
        exchange = {"code": grant["code"]}
        token = http("/v1/exchange", exchange)[1]["token"]
        assert http("/v1/exchange", exchange)[0] == 403
        headers = {
            "Idempotency-Key": str(uuid.uuid4()),
            "Authorization": "Bearer " + token,
        }
        status, message = http(path, body, **headers)
        assert status == 202 and message["status"] == "queued"
        assert http(receipt, Authorization="Bearer " + token)[0] == 404
        job = owner("next")
        assert job["id"] == message["id"]
        owner("recover")
        assert not owner("next")
        owner("dispatch", id=job["id"])
        new = owner("next")
        assert new["attempt"] != job["attempt"]
        owner("finish", id=new["id"], attempt=new["attempt"], answer="已完成")
        owner("running", id=new["id"], attempt=new["attempt"], tracking="orca-session")
        finished = owner("snapshot")["messages"][0]
        assert (finished["status"], finished["answer"], finished["tracking"]) == (
            "done",
            "已完成",
            "orca-session",
        )
        owner("access", id=grant["id"], blocked=True, quota=1)
        assert (
            http("/v1/requests/" + new["id"], Authorization="Bearer " + token)[0] == 404
        )
        assert len(owner("snapshot")["messages"]) == 3
        owner("box", box="inbox", guests=True, target={"kind": "bot", "id": "test"})
        guest = next(
            g for g in owner("snapshot")["grants"] if g["id"].startswith("ip:")
        )
        owner("access", id=guest["id"], quota=3, trusted=True, auto=True)
        assert not owner("next")
        assert (
            http(path, body, **{"Idempotency-Key": str(uuid.uuid4())})[1]["status"]
            == "queued"
        )
        assert [m["status"] for m in owner("snapshot")["messages"]].count(
            "pending"
        ) == 1
        check_sender_routes(owner, http, host)
        check_mailbox_data(owner, http, home, endpoint["origin"])
        owner("stop")
        assert daemon.wait(timeout=5) == 0
    finally:
        if daemon.poll() is None:
            daemon.terminate()
            daemon.wait(timeout=5)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as home:
        check_initial_schema(home)
    with tempfile.TemporaryDirectory() as home:
        exercise(home)
    print(
        "HTTP/HTTPS, source CRUD, quota concurrency, receipt isolation, invitation, dispatch recovery and stop passed"
    )
