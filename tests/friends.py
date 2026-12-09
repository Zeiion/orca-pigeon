"""Exercise two independent Pigeon workers, HTTPS receivers, and on-disk inboxes."""

import json
import os
import select
import signal
import socket
import sqlite3
import ssl
import subprocess
import tempfile
import time
import uuid
from contextlib import ExitStack, contextmanager
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote, urlsplit
from urllib.request import HTTPSHandler, ProxyHandler, Request, build_opener


ROOT = Path(__file__).resolve().parents[1]
WORKER = """
import { createInterface } from 'node:readline'
import activate, { deactivate } from './src/worker.mjs'

let handle, statusBar, launch
const notices = []
const commands = new Map()
await activate({
  storage: new Map(),
  commands: { register: (id, command) => commands.set(id, command) },
  panels: { handle: (_, fn) => { handle = fn }, post: async () => {} },
  host: { call: async (op, data) => {
    if (op === 'agent.launch') { launch = data; return { terminalId: 'test-orca-terminal' } }
    if (op === 'notifications.show') {
      notices.push(data)
      return { delivered: true }
    }
    if (op === 'statusBar.update') { statusBar = data; return { ok: true } }
    throw Error('Unexpected host call ' + op)
  } },
  log: console.error,
})
try {
  for await (const line of createInterface({ input: process.stdin })) {
    try {
      const req = JSON.parse(line)
      const result = req.op === 'test_launch' ? launch ?? null :
        req.op === 'test_commands' ? [...commands.keys()] :
        req.op === 'test_status' ? statusBar ?? null :
        req.op === 'test_notices' ? notices : await handle(req)
      console.log(JSON.stringify({ result }))
    } catch (error) {
      console.log(JSON.stringify({ error: error.message }))
    }
  }
} finally {
  await deactivate()
}
"""


def read_response(process):
    if not select.select([process.stdout], [], [], 15)[0]:
        raise AssertionError("Timed out waiting for Pigeon")
    line = process.stdout.readline()
    assert line, f"Pigeon exited before responding (exit code {process.poll()})"
    return json.loads(line)


class Peer:
    def __init__(self, stack, root, box, address):
        self.box = box
        self.env = dict(os.environ, PIGEON_HOME=str(root / box), HOME=str(root / box))
        self.env.pop("PIGEON_CERT", None)
        self.env.pop("PIGEON_KEY", None)
        receiver = stack.enter_context(subprocess.Popen(
            [self.env["PIGEON_BIN"], "serve", address, "--keep"],
            env=self.env, stdout=subprocess.PIPE, text=True,
        ))
        stack.callback(receiver.terminate)
        info = read_response(receiver)
        self.origin = info["origin"]
        self.cert = info["cert"]

    def start_worker(self, stack, remote):
        env = dict(self.env, NODE_EXTRA_CA_CERTS=remote.cert, ORCA_CLI_COMMAND="/usr/bin/false")
        self.worker = stack.enter_context(subprocess.Popen(
            ["node", "--input-type=module", "-e", WORKER], cwd=ROOT, env=env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        ))
        stack.callback(self.worker.stdin.close)

    def request(self, op, **data):
        request = {"op": op, "data": {"box": self.box, **data}}
        self.worker.stdin.write(json.dumps(request) + "\n")
        self.worker.stdin.flush()
        return read_response(self.worker)

    def call(self, op, **data):
        response = self.request(op, **data)
        assert "result" in response, (op, response)
        return response["result"]

    def wait_for(self, friend, body, status, **scope):
        deadline = time.monotonic() + 20
        while True:
            snapshot = self.call("snapshot", friend=friend, **scope)
            matches = [row for row in snapshot["chat"] if row["body"] == body]
            if len(matches) == 1 and matches[0]["status"] == status:
                return matches[0]
            assert time.monotonic() < deadline, (self.box, body, status, matches)
            time.sleep(0.15)


@contextmanager
def running_pair(root, addresses=("127.0.0.1:0", "127.0.0.1:0")):
    with ExitStack() as stack:
        alice, bob = (Peer(stack, root, box, addr) for box, addr in zip(("alice", "bob"), addresses))
        assert alice.origin != bob.origin
        alice.start_worker(stack, bob)
        bob.start_worker(stack, alice)
        yield alice, bob


def check_contact(peer, friend):
    snapshot = peer.call("snapshot")
    assert [f["id"] for f in snapshot["friends"]] == [friend], snapshot["friends"]
    assert [g["id"] for g in snapshot["grants"]] == [friend], snapshot["grants"]
    assert not snapshot["grants"][0]["unpaired_invitation"] and not snapshot["grants"][0]["link_saved"]
    assert "error" in peer.request("delete_invitation", id=friend, invite_tag=None)


def check_default_sharing(root):
    with ExitStack() as stack:
        peer = Peer(stack, root, "sharing", "127.0.0.1:0")
        peer.start_worker(stack, peer)
        peer.call("stop")
        invite = "/i/inbox#invite=" + uuid.uuid4().hex
        assert "Start receiving on this device" in peer.request("acceptFriend", link=peer.origin + invite)["error"]
        stack.callback(peer.call, "stop")
        peer.call("start", address="127.0.0.1:0")
        service = peer.call("snapshot")["service"]
        assert service["preferredProtocol"] == "http"
        assert "Open a sharing address on this device" in peer.request("acceptFriend", link="http://[fd00::1]:9469" + invite)["error"]
        # Use the local interface with a closed port to distinguish a remote connection failure.
        with socket.socket() as port:
            port.bind(("127.0.0.1", 0))
            link = f"http://127.0.0.1:{port.getsockname()[1]}" + invite
            assert "Could not reach the inviter" in peer.request("acceptFriend", link=link)["error"]
        [plain] = [e for e in service["endpoints"] if e["protocol"] == "http"]
        with build_opener(ProxyHandler({})).open(plain["origin"] + "/i/inbox", timeout=5) as response:
            assert plain["origin"] in response.read().decode()
        peer.call("shareAddress", ip="127.0.0.1", protocol="https")
        peer.call("unshareAddress", ip="127.0.0.1", protocol="http")
        peer.call("stop")
        peer.call("start", address="127.0.0.1:0")
        service = peer.call("snapshot")["service"]
        assert service["preferredProtocol"] == "https"
        assert [e["protocol"] for e in service["endpoints"]] == ["https"]


def check_receiver_recovery(root):
    with ExitStack() as stack:
        peer = Peer(stack, root, "recovery", "127.0.0.1:0")
        peer.start_worker(stack, peer)
        assert peer.call("test_status")["text"] == "Pigeon · Receiving"
        peer.call("language", language="zh-CN")
        assert peer.call("test_status")["text"] == "Pigeon · 收件中"
        peer.call("stop")
        assert peer.call("test_status")["text"] == "Pigeon · 已停止"
        peer.call("start", address="127.0.0.1:0")
        stack.callback(peer.call, "stop")
        assert peer.call("test_status")["text"] == "Pigeon · 收件中"
        binary = peer.env["PIGEON_BIN"]

        def network():
            data = subprocess.check_output([binary, "network"], env=peer.env, input=b"{}")
            return {r["key"]: r["value"] for r in json.loads(data)["service"]}

        def wait_for(check, timeout=25):
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                state = network()
                if check(state):
                    return state
                time.sleep(.25)
            raise AssertionError("Receiver did not reach expected state")

        state = network()
        binding = "bind:http/127.0.0.1"
        session = state["receiveSession"]
        pid = int(state["receiverPid"])
        share = json.loads(state[binding])
        opener = build_opener(ProxyHandler({}))
        assert state["keep"] == "false" and share["pid"] != pid
        # Pause all participants longer than both old deadlines. Wake the listeners first.
        pids = [peer.worker.pid, pid, share["pid"]]
        try:
            for child in pids:
                os.kill(child, signal.SIGSTOP)
            time.sleep(22)
            os.kill(share["pid"], signal.SIGCONT)
            time.sleep(1.4)
            os.kill(pid, signal.SIGCONT)
            time.sleep(1.4)
        finally:
            for child in pids:
                try:
                    os.kill(child, signal.SIGCONT)
                except ProcessLookupError:
                    pass
        with opener.open(share["origin"] + "/i/inbox", timeout=3) as response:
            assert response.status == 200
        assert network()["instance"] == state["instance"]

        os.kill(share["pid"], signal.SIGKILL)

        def new_share(s):
            row = json.loads(s.get(binding, "{}"))
            return bool(s.get("instance")) and row.get("instance") == s["instance"] and row["pid"] != share["pid"]
        wait_for(new_share)
        os.kill(pid, signal.SIGKILL)
        restored = wait_for(lambda s: s.get("instance") != state["instance"] and new_share(s))
        assert restored["receiveSession"] == session and restored["origin"] == state["origin"]
        assert peer.call("test_status")["text"] == "Pigeon · 收件中"
        with opener.open(share["origin"] + "/i/inbox", timeout=3) as response:
            assert response.status == 200

        subprocess.run([binary, "stop"], env=peer.env, check=True, stdout=subprocess.DEVNULL)
        time.sleep(9)
        assert "instance" not in network() and "receiveSession" not in network()
        assert peer.call("test_status")["text"] == "Pigeon · 已停止"
        stale = subprocess.run([binary, "serve", "127.0.0.1:0", "--resume", session],
                               env=peer.env, capture_output=True, timeout=4)
        assert stale.returncode != 0 and b"stopped or replaced" in stale.stderr


def exercise(root):
    with running_pair(root) as (alice, bob):
        addresses = [urlsplit(peer.origin).netloc for peer in (alice, bob)]
        for peer in (alice, bob):
            peer.call("box", guests=False)
        bob.call("set_notification", key="unreadDot", enabled=False)
        invitation = alice.call("invite", quota=1)
        link = f"{alice.origin}/i/alice#invite={invitation['code']}"
        bob_id = invitation["id"]  # Alice's local ID for Bob.
        alice_id = bob.call("acceptFriend", link=link)["id"]
        assert bob.call("acceptFriend", link=link)["id"] == alice_id
        for peer, friend in ((alice, bob_id), (bob, alice_id)):
            check_contact(peer, friend)

        alice.call("friend_send", id=bob_id, body="Hello Bob")
        bob.call("friend_send", id=alice_id, body="Hello Alice")
        conversations = (
            (alice, bob_id, bob, alice_id, "Hello Bob", "Received by Bob"),
            (bob, alice_id, alice, bob_id, "Hello Alice", "Received by Alice"),
        )
        for sender, contact, receiver, source, body, answer in conversations:
            assert sender.wait_for(contact, body, "pending")["incoming"] == 0
            assert receiver.wait_for(source, body, "pending")["incoming"] == 1
            [message] = receiver.call("snapshot")["messages"]
            assert (message["sender"], message["body"]) == (source, body)
            receiver.call("reply", id=message["id"], answer=answer)
        for sender, contact, receiver, source, body, answer in conversations:
            assert sender.wait_for(contact, body, "done")["answer"] == answer
            assert receiver.wait_for(source, body, "done")["answer"] == answer
        histories = [p.call("snapshot", friend=f)["chat"] for p, f in ((alice, bob_id), (bob, alice_id))]
        for peer in (alice, bob):
            deadline = time.monotonic() + 10
            while sum(int(n["body"].split()[0]) for n in peer.call("test_notices")) < 2:
                assert time.monotonic() < deadline
                time.sleep(.1)
            notices = peer.call("test_notices")
            assert sum(int(n["body"].split()[0]) for n in notices) == 2
            assert all(n["title"] == "Pigeon" and n["body"] in ("1 new message", "2 new messages") for n in notices)
        assert bob.call("test_status")["tone"] == "neutral"
        assert bob.call("test_status")["text"] == "Pigeon · Receiving (2)"
        for peer, expected in ((alice, {"Hello Alice", "Received by Bob"}), (bob, {"Hello Bob", "Received by Alice"})):
            assert "previewUnread" in peer.call("test_commands")
            preview = json.loads(subprocess.check_output([peer.env["PIGEON_BIN"], "unread_preview"], input="{}", text=True, env=peer.env))
            assert preview["unread"] == 2 and not preview["older"]
            assert {row["body"] for row in preview["items"]} == expected
            assert all(row["sender"] and row["box"] == peer.box and row["created"] > 0 for row in preview["items"])

    with running_pair(root, addresses) as (alice, bob):
        assert bob.call("snapshot")["notifications"] == {"desktop": True, "unreadDot": False}
        bob.call("set_notification", key="unreadDot", enabled=True)
        for peer, friend, history in ((alice, bob_id, histories[0]), (bob, alice_id, histories[1])):
            check_contact(peer, friend)
            assert len(history) == 2 and peer.call("snapshot", friend=friend)["chat"] == history
            grouped = peer.call("snapshot", friend=friend, topic="general")
            assert [t["id"] for t in grouped["topics"]] == ["general"]
            assert grouped["unread"] == grouped["friends"][0]["unread"] == grouped["topics"][0]["unread"] == 2
            tickets = [r["unread_ticket"] for r in grouped["chat"]]
            assert len(set(tickets)) == 2 and all(tickets)
            deadline = time.monotonic() + 10
            while not (status := peer.call("test_status")) or status["text"] != "Pigeon · Receiving • 2":
                assert time.monotonic() < deadline
                time.sleep(.1)
            assert status["icon"] == "bell" and status["tone"] == "neutral"
            assert peer.call("test_notices") == []
            peer.call("mark_read", tickets=tickets)
            assert peer.call("test_status")["text"] == "Pigeon · Receiving"
            assert peer.call("snapshot")["unread"] == peer.call("snapshot")["messages"][0]["unread"] == 0
            assert [row["seq"] for row in grouped["chat"]] == [row["seq"] for row in history]
        bob.call("friend_send", id=alice_id, body="Over quota")
        assert bob.wait_for(alice_id, "Over quota", "failed")["error"] == "quota_exhausted"
        received = alice.call("snapshot", friend=bob_id)
        assert len(received["chat"]) == 2 and len(received["messages"]) == 1


def check_paired_route(root):
    with running_pair(root) as (alice, bob):
        alice.call("box", guests=False)
        bob.call("box", guests=False, target={"kind": "bot", "id": "bob-default"})
        target = {"kind": "bot", "id": "alice-design"}
        invite = alice.call("invite", auto=True, target=target)
        link = f"{alice.origin}/i/alice#invite={invite['code']}"
        contact = bob.call("acceptFriend", link=link)["id"]
        bob.call("friend_send", id=contact, body="Design review")
        alice.call("friend_send", id=invite["id"], body="For Bob")
        bob.wait_for(contact, "For Bob", "pending")
        [incoming] = bob.call("snapshot")["messages"]
        bob.call("conversation_settings", thread=incoming["id"], context="Bob's private project brief",
                 responder={"kind": "new", "workspace": "design-studio", "agent": "codex"})
        bob.call("dispatch", id=incoming["id"])
        deadline = time.monotonic() + 15
        while not (launch := bob.call("test_launch")):
            assert time.monotonic() < deadline
            time.sleep(.1)
        assert launch["agent"] == "codex" and launch["workspaceId"] == "design-studio"
        prompt = launch["prompt"]
        assert "Bob's private project brief" in prompt and "For Bob" in prompt
        callback = prompt.split(" answer ")[-1].split()
        assert callback[0] == incoming["id"]
        subprocess.run([bob.env["PIGEON_BIN"], "answer", *callback[:2], "Reviewed in Studio"],
                       env=bob.env, capture_output=True, check=True)
        answer = alice.wait_for(invite["id"], "For Bob", "done")
        assert answer["answer"] == "Reviewed in Studio" and "private project brief" not in str(answer)
        deadline = time.monotonic() + 15
        while not (messages := alice.call("snapshot")["messages"]):
            assert time.monotonic() < deadline
            time.sleep(.1)
        [request] = messages
        assert request["sender"] == invite["id"] and json.loads(request["target"]) == target
        assert request["status"] in ("queued", "starting", "review")
        file = Path(alice.call("export_data", scope="mailbox")["path"])
        assert file.parent == root / "alice" / "Downloads"
        assert json.loads(file.read_text())["requests"][0]["id"] == request["id"]
        alice.call("clear_data", scope="mailbox", mode="history")
        cleared = alice.call("snapshot")
        assert not cleared["messages"] and [p["id"] for p in cleared["friends"]] == [invite["id"]]


def check_topics(root):
    with running_pair(root) as (alice, bob):
        for peer in (alice, bob):
            peer.call("box", guests=False, guestQuota=20)
        invite = alice.call("invite", quota=20)
        bob_id = invite["id"]
        alice_id = bob.call("acceptFriend", link=f"{alice.origin}/i/alice#invite={invite['code']}")["id"]
        one, two = uuid.uuid4().hex, uuid.uuid4().hex
        title = "交接与发布 / EMEA + 🐦"
        send = dict(id=bob_id, topic=one, title=title, key=str(uuid.uuid4()), body="First topic")
        alice.call("friend_send", **send)
        alice.call("friend_send", **send)
        for changes in [dict(topic=two), dict(body="Different")]:
            assert "key_reused" in alice.request("friend_send", **dict(send, **changes))["error"]
        for changes in [dict(topic="zz"), dict(title="line\nbreak"), dict(title="字" * 41)]:
            assert "invalid_topic" in alice.request("friend_send", **dict(send, **changes))["error"]
        assert alice.request("friend_send", id=bob_id, topic=two, body="No title")["error"] == "invalid_topic_title"
        alice.call("friend_send", id=bob_id, topic=two, title=title, body="Second topic")
        for topic, body in ((one, "First topic"), (two, "Second topic")):
            bob.wait_for(alice_id, body, "pending", topic=topic)
        for peer, friend in ((alice, bob_id), (bob, alice_id)):
            snap = peer.call("snapshot", friend=friend, topic=one)
            assert {(t["id"], t["title"], t["count"]) for t in snap["topics"]} == {
                (one, title, 1), (two, title, 1),
            }
            assert [c["body"] for c in snap["chat"]] == ["First topic"]
            assert not peer.call("snapshot", friend=friend, topic="general")["chat"]

        request_id = next(m["id"] for m in bob.call("snapshot")["messages"] if m["body"] == "First topic")
        responder = {"kind": "bot", "id": "design", "chat": "design-thread"}
        bob.call("conversation_settings", friend=alice_id, topic=one, context="Design review notes", responder=responder)
        topic_settings = bob.call("snapshot", friend=alice_id, topic=one)["topicSettings"]
        assert topic_settings == bob.call("snapshot", thread=request_id)["thread"]["settings"]
        assert topic_settings["responder"] == responder and topic_settings["context"] == "Design review notes"
        assert not bob.call("snapshot", friend=alice_id, topic=two)["topicSettings"]["context"]
        assert not alice.call("snapshot", friend=bob_id, topic=one)["topicSettings"]["context"]
        bob.call("reply", id=request_id, answer="Received")
        answer = alice.wait_for(bob_id, "First topic", "done", topic=one)
        local = bob.wait_for(alice_id, "First topic", "done", topic=one)
        assert answer["answer"] == local["answer"] == "Received"
        assert answer["answer_created"] == local["answer_created"] > 0
        turn = dict(id=request_id, key=str(uuid.uuid4()), body="Owner follow-up")
        bob.call("follow_up", **turn)
        bob.call("follow_up", **turn)
        alice.wait_for(bob_id, turn["body"], "pending", topic=one)
        with sqlite3.connect(root / "alice" / "inbox.sqlite3") as db:
            token, = db.execute("SELECT out_token FROM friends WHERE box='alice' AND id=?", (bob_id,)).fetchone()
        opener = build_opener(ProxyHandler({}), HTTPSHandler(context=ssl.create_default_context(cafile=bob.cert)))
        submit = bob.origin + "/v1/inboxes/bob/requests"
        headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json",
                   "Idempotency-Key": send["key"], "X-Pigeon-Subject": quote(title, safe="")}
        opening = json.dumps({"body": send["body"]}).encode()
        with opener.open(Request(submit, opening, dict(headers, **{"X-Pigeon-Topic": one})), timeout=3) as response:
            assert response.status == 200 and json.load(response)["id"] == request_id
        try:
            opener.open(Request(submit, opening, dict(headers, **{"X-Pigeon-Topic": two})), timeout=3)
        except HTTPError as error:
            assert error.code == 409
        else:
            raise AssertionError("Reused wire key was accepted for a different topic")
        append = Request(bob.origin + f"/v1/requests/{request_id}/messages",
                         json.dumps({"body": "Sender follow-up"}).encode(),
                         {"Authorization": "Bearer " + token, "Idempotency-Key": str(uuid.uuid4()),
                          "Content-Type": "application/json"})
        for status in (201, 200):
            with opener.open(append, timeout=3) as response:
                assert response.status == status
        thread = bob.call("snapshot", friend=alice_id, topic=one)["chat"]
        assert [(c["body"], c["answer"]) for c in thread] == [
            ("Sender follow-up", None), ("Owner follow-up", None), ("First topic", "Received"),
        ]
        assert bob.call("snapshot", friend=alice_id, topic=one, chatBefore=thread[0]["seq"])["chat"] == thread[1:]
        assert [c["body"] for c in bob.call("snapshot", friend=alice_id, topic=two)["chat"]] == ["Second topic"]

        # Both contacts have the same device name and reuse the exact same topic ID.
        bob.call("box", box="other", guests=False)
        extra = alice.call("invite", quota=4)
        other = bob.call("acceptFriend", box="other", link=f"{alice.origin}/i/alice#invite={extra['code']}")["id"]
        alice.call("friend_send", id=extra["id"], topic=one, title="Private scope", body="Other contact")
        bob.wait_for(other, "Other contact", "pending", topic=one, box="other")
        scoped = alice.call("snapshot", friend=extra["id"], topic=one)
        assert [t["title"] for t in scoped["topics"]] == ["Private scope"]
        assert [c["body"] for c in scoped["chat"]] == ["Other contact"]
        assert not any(c["body"] == "Other contact" for c in alice.call("snapshot", friend=bob_id, topic=one)["chat"])
        # A newly paired grant for exactly the same two inboxes starts with its own topics.
        alice.call("delete_source", id=extra["id"])
        bob.call("delete_source", box="other", id=other)
        fresh = alice.call("invite", quota=4)
        fresh_id = bob.call("acceptFriend", box="other", link=f"{alice.origin}/i/alice#invite={fresh['code']}")["id"]
        assert fresh["id"] != extra["id"] and fresh_id != other
        assert not alice.call("snapshot", friend=fresh["id"], topic=one)["chat"]
        alice.call("friend_send", id=fresh["id"], topic=one, title="New contact", body="New grant")
        bob.wait_for(fresh_id, "New grant", "pending", topic=one, box="other")
        bob.call("friend_send", box="other", id=fresh_id, topic=one, body="Same topic without title")
        alice.wait_for(fresh["id"], "Same topic without title", "pending", topic=one)

        page_id = uuid.uuid4().hex
        alice.call("friend_send", id=bob_id, topic=page_id, title="Page test", body="0")
        for i in range(1, 51):
            alice.call("friend_send", id=bob_id, topic=page_id, body=str(i))
        page = alice.call("snapshot", friend=bob_id, topic=page_id)
        assert len(page["chat"]) == 50 and page["chatHasOlder"]
        older = alice.call("snapshot", friend=bob_id, topic=page_id, chatBefore=page["chat"][-1]["seq"])
        assert [r["body"] for r in older["chat"]] == ["0"] and not older["chatHasOlder"]


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="pigeon-recovery-") as root:
        check_receiver_recovery(Path(root))
    with tempfile.TemporaryDirectory(prefix="pigeon-sharing-") as root:
        check_default_sharing(Path(root))
    with tempfile.TemporaryDirectory(prefix="pigeon-friends-") as root:
        exercise(Path(root))
    with tempfile.TemporaryDirectory(prefix="pigeon-topics-") as root:
        check_topics(Path(root))
    with tempfile.TemporaryDirectory(prefix="pigeon-friend-route-") as root:
        check_paired_route(Path(root))
    print("Two-worker HTTPS pairing, topics, retries, scoped follow-ups, timestamps, restart and quota passed")
