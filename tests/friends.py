"""Exercise two independent Pigeon workers, HTTPS receivers, and on-disk inboxes."""

import json
import os
import select
import subprocess
import tempfile
import time
from contextlib import ExitStack, contextmanager
from pathlib import Path
from urllib.parse import urlsplit


ROOT = Path(__file__).resolve().parents[1]
WORKER = """
import { createInterface } from 'node:readline'
import activate, { deactivate } from './src/worker.mjs'

let handle
await activate({
  storage: { get: async () => undefined },
  panels: { handle: (_, fn) => { handle = fn }, post: async () => {} },
  host: { call: async (op) => {
    if (op !== 'statusBar.update') throw Error('Unexpected host call ' + op)
  } },
  log: console.error,
})
try {
  for await (const line of createInterface({ input: process.stdin })) {
    try {
      console.log(JSON.stringify({ result: await handle(JSON.parse(line)) }))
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
        self.env = dict(os.environ, PIGEON_HOME=str(root / box))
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

    def call(self, op, **data):
        request = {"op": op, "data": {"box": self.box, **data}}
        self.worker.stdin.write(json.dumps(request) + "\n")
        self.worker.stdin.flush()
        response = read_response(self.worker)
        assert "result" in response, (op, response)
        return response["result"]

    def wait_for(self, friend, body, status):
        deadline = time.monotonic() + 20
        while True:
            snapshot = self.call("snapshot", friend=friend)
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


def exercise(root):
    with running_pair(root) as (alice, bob):
        addresses = [urlsplit(peer.origin).netloc for peer in (alice, bob)]
        for peer in (alice, bob):
            peer.call("box", guests=False)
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

    with running_pair(root, addresses) as (alice, bob):
        for peer, friend, history in ((alice, bob_id, histories[0]), (bob, alice_id, histories[1])):
            check_contact(peer, friend)
            assert len(history) == 2 and peer.call("snapshot", friend=friend)["chat"] == history
        bob.call("friend_send", id=alice_id, body="Over quota")
        assert bob.wait_for(alice_id, "Over quota", "failed")["error"] == "quota_exhausted"
        received = alice.call("snapshot", friend=bob_id)
        assert len(received["chat"]) == 2 and len(received["messages"]) == 1


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="pigeon-friends-") as root:
        exercise(Path(root))
    print("Two-worker HTTPS invitation, retry, bidirectional chat, replies, restart and quota passed")
