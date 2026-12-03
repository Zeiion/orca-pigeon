"""Exercise the A2A 1.0 REST binding against an isolated inbox over real TLS."""

import json
import os
import ssl
import subprocess
import tempfile
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from urllib.error import HTTPError
from urllib.request import HTTPSHandler, ProxyHandler, Request, build_opener


def exercise(home):
    binary = os.environ["PIGEON_BIN"]
    env = dict(os.environ, HOME=home, PIGEON_HOME=home)
    for key in ("PIGEON_CERT", "PIGEON_KEY", "PIGEON_A2A_ORIGIN"):
        env.pop(key, None)

    def owner(op, **data):
        out = subprocess.check_output(
            [binary, "control"],
            env=env,
            text=True,
            input=json.dumps({"op": op, "data": data}) + "\n",
        )
        return json.loads(out)["result"]

    with subprocess.Popen(
        [binary, "serve", "127.0.0.1:0", "--keep"],
        env=env,
        stdout=subprocess.PIPE,
        text=True,
    ) as receiver:
        try:
            info = json.loads(receiver.stdout.readline())
            origin = info["origin"]
            client = build_opener(
                ProxyHandler({}),
                HTTPSHandler(context=ssl.create_default_context(cafile=info["cert"])),
            )

            def call(path, body=None, token=None, **extra):
                headers = {"Content-Type": "application/a2a+json", **extra}
                if token:
                    headers["Authorization"] = "Bearer " + token
                req = Request(
                    origin + path,
                    None if body is None else json.dumps(body).encode(),
                    headers,
                )
                try:
                    with client.open(req, timeout=10) as res:
                        return res.status, json.load(res)
                except HTTPError as e:
                    return e.code, json.load(e)

            def grant(box, **opts):
                invite = owner("invite", box=box, **opts)
                token = call("/v1/exchange", {"code": invite["code"]})[1]["token"]
                return invite["id"], token

            def message(key, text, **extra):
                return {
                    "message": {
                        "role": "ROLE_USER",
                        "messageId": key,
                        "parts": [{"text": text}],
                        **extra,
                    },
                    "configuration": {"returnImmediately": True},
                }

            owner("box", box="work", guests=True)
            sender, token = grant("work", quota=5)
            _, other = grant("work")
            _, wrong_box = grant("inbox")
            base = "/a2a/work"
            send, tasks = base + "/message:send", base + "/tasks"
            card = call(base + "/agent-card.json")[1]
            assert card["supportedInterfaces"] == [
                {
                    "url": origin + base,
                    "protocolBinding": "HTTP+JSON",
                    "protocolVersion": "1.0",
                }
            ]
            assert call(base + "/agent-card.json", Host="other.invalid")[1] == card
            assert call("/.well-known/agent-card.json")[1]["name"].endswith("inbox")
            guide = client.open(origin + "/i/work?lang=zh").read().decode()
            assert origin + base + "/agent-card.json" in guide and "{{" not in guide
            req = message("first", "First task")
            assert call(send, req)[0] == 401 and call(send, req, wrong_box)[0] == 403
            assert call(send, req, token, **{"A2A-Version": "0.3"})[1]["type"].endswith(
                "version-not-supported"
            )
            image = message("image", "")
            image["message"]["parts"] = [{"raw": "aGk=", "mediaType": "image/png"}]
            assert call(send, image, token)[1]["type"].endswith(
                "content-type-not-supported"
            )
            with ThreadPoolExecutor(2) as pool:
                a, b = pool.map(lambda _: call(send, req, token), range(2))
            assert a == b and a[0] == 200, (a, b)
            task = a[1]["task"]
            tid, context = task["id"], task["contextId"]
            path = tasks + "/" + tid
            assert task["status"]["state"] == "TASK_STATE_SUBMITTED"
            assert call(send, message("first", "Changed"), token)[0] == 400
            assert call(path, token=other)[0] == 404
            assert call(tasks, token=other)[1]["totalSize"] == 0
            assert call("/a2a/inbox/tasks/" + tid, token=wrong_box)[0] == 404
            extra = message("more", "One detail", taskId=tid, contextId=context)
            for _ in range(2):
                assert call(send, extra, token)[0] == 200
            owner("reply", box="work", id=tid, answer="Reviewed")
            result = call(path + "?historyLength=2", token=token)[1]
            assert result["artifacts"][0]["parts"] == [{"text": "Reviewed"}]
            assert [m["parts"][0]["text"] for m in result["history"]] == [
                "One detail",
                "Reviewed",
            ]
            assert call(send, message("late", "After completion", taskId=tid), token)[
                1
            ]["type"].endswith("unsupported-operation")
            assert call(path + ":cancel", {}, token)[1]["type"].endswith(
                "task-not-cancelable"
            )
            assert call(path + ":subscribe", token=token)[1]["type"].endswith(
                "unsupported-operation"
            )
            assert (
                call(send, message("second", "Second task", contextId=context), token)[
                    0
                ]
                == 200
            )
            page1 = call(tasks + "?contextId=" + context + "&pageSize=1", token=token)[
                1
            ]
            page2 = call(
                tasks
                + "?contextId="
                + context
                + "&pageSize=1&pageToken="
                + page1["nextPageToken"],
                token=token,
            )[1]
            assert (
                page1["totalSize"] == 2
                and page1["tasks"][0]["id"] != page2["tasks"][0]["id"]
                and not page2["nextPageToken"]
            )
            assert (
                call(tasks + "?status=TASK_STATE_COMPLETED", token=token)[1]["tasks"][
                    0
                ]["id"]
                == tid
            )
            assert call(tasks + "?pageToken=bogus", token=token)[0] == 400
            blocking = message("wait", "Wait for me")
            del blocking["configuration"]
            with ThreadPoolExecutor(1) as pool:
                future = pool.submit(call, send, blocking, token)
                for _ in range(60):
                    row = next(
                        (
                            r
                            for r in owner("snapshot", box="work")["messages"]
                            if r["body"] == "Wait for me"
                        ),
                        None,
                    )
                    if row:
                        break
                    time.sleep(0.05)
                assert row and not future.done()
                owner("reply", id=row["id"], answer="Blocking reply")
                assert (
                    future.result()[1]["task"]["status"]["state"]
                    == "TASK_STATE_COMPLETED"
                )
            assert (
                next(
                    g
                    for g in owner("snapshot", box="work")["grants"]
                    if g["id"] == sender
                )["used"]
                == 4
            )
            owner("access", box="work", id=sender, blocked=True)
            assert call(path, token=token)[0] == call(tasks, token=token)[0] == 403
            owner("clear_data", scope="mailbox", box="work", mode="history")
            owner("access", box="work", id=sender, blocked=False)
            assert call(send, req, token)[0] == 410
            assert call(path, token=token)[0] == 404

            owner("box", box="botbox", target={"kind": "bot", "id": "test-bot"})
            _, auto_token = grant("botbox", auto=True, quota=3)
            auto_send = "/a2a/botbox/message:send"
            started = call(auto_send, message("route", "Check"), auto_token)[1]["task"]
            assert (
                call(
                    auto_send,
                    message("details", "the logs", taskId=started["id"]),
                    auto_token,
                )[0]
                == 200
            )
            job = owner("next")
            assert job["id"] == started["id"] and job["body"] == "Check\n\nthe logs"
            assert json.loads(job["target"]) == {"kind": "bot", "id": "test-bot"}
            owner("finish", id=job["id"], attempt=job["attempt"], answer="Checked")
            assert call("/a2a/botbox/tasks/" + job["id"], token=auto_token)[1][
                "artifacts"
            ][0]["parts"] == [{"text": "Checked"}]

            route = {
                "kind": "new",
                "agent": "codex",
                "workspace": "studio",
                "model": "review-model",
            }
            owner(
                "conversation_settings",
                box="botbox",
                thread=job["id"],
                context="Private checklist",
                responder=route,
            )
            later = call(
                auto_send,
                message("again", "One more", contextId=started["contextId"]),
                auto_token,
            )[1]["task"]
            owner(
                "conversation_settings",
                box="botbox",
                thread=later["id"],
                context="New checklist",
                responder={"kind": "manual"},
            )
            ready = owner("next")
            assert (
                ready["id"] == later["id"]
                and json.loads(ready["target"]) == route
                and ready["context"] == "Private checklist"
            )
            owner(
                "finish",
                id=ready["id"],
                attempt=ready["attempt"],
                answer="Second answer",
            )
            assert "checklist" not in json.dumps(
                call("/a2a/botbox/tasks", token=auto_token)[1]
            )
            assert (
                owner("snapshot", box="botbox", thread=job["id"])["thread"]["settings"][
                    "context"
                ]
                == "New checklist"
            )

            # A guest can continue this thread without triggering its saved agent.
            owner("box", box="guestbox", guests=True, guestQuota=12)
            key = str(uuid.uuid4())
            req = call(
                "/v1/inboxes/guestbox/requests",
                {"body": "Opening"},
                **{"Idempotency-Key": key},
            )[1]
            scope = {"box": "guestbox", "thread": req["id"]}
            owner(
                "conversation_settings", **scope, context="Owner only", responder=route
            )
            owner("reply", id=req["id"], answer="First answer")
            path = "/v1/requests/" + req["id"]

            def append(text):
                code, response = call(
                    path + "/messages",
                    {"body": text},
                    Authorization="Receipt " + key,
                    **{"Idempotency-Key": str(uuid.uuid4())},
                )
                assert code == 201, response
                return response["seq"]

            turn = append("A follow-up")
            assert not owner("next")
            owner("dispatch_followup", **scope, turn=turn)
            ready = owner("next")
            assert (
                ready["body"] == "A follow-up"
                and ready["context"] == "Owner only"
                and json.loads(ready["target"]) == route
            )
            assert [e["body"] for e in ready["history"]] == ["Opening", "First answer"]
            owner(
                "finish",
                id=ready["id"],
                attempt=ready["attempt"],
                answer="Second answer",
            )
            assert (
                call(path, Authorization="Receipt " + key)[1]["answer"]
                == "First answer"
            )
            history = call(path + "/messages", Authorization="Receipt " + key)[1]
            assert history["messages"][-1][
                "body"
            ] == "Second answer" and "Owner only" not in json.dumps(history)
            owner("access", box="guestbox", id="ip:127.0.0.1", trusted=True, auto=True, inheritQuota=True)
            append("Automatic follow-up")
            ready = owner("next")
            assert (
                ready["body"] == "Automatic follow-up"
                and ready["context"] == "Owner only"
            )
            owner(
                "follow_up",
                box="guestbox",
                id=req["id"],
                key=str(uuid.uuid4()),
                body="I handled it",
            )
            owner(
                "finish", id=ready["id"], attempt=ready["attempt"], answer="Superseded"
            )
            assert (
                call(path + "/messages", Authorization="Receipt " + key)[1]["messages"][
                    -1
                ]["body"]
                == "I handled it"
            )
            print(
                "Conversation routing, context snapshots and private follow-up replies passed"
            )

            if cli := os.environ.get("A2ACLI_BIN"):
                _, cli_token = grant("inbox")
                cli_env = dict(
                    env,
                    A2ACLI_BEARER=cli_token,
                    NO_PROXY="127.0.0.1",
                    no_proxy="127.0.0.1",
                )
                args = [
                    cli,
                    "--agent-card",
                    origin,
                    "--ca-cert",
                    info["cert"],
                    "--output",
                    "json",
                ]

                def run(*op):
                    return json.loads(
                        subprocess.check_output(
                            args + list(op), env=cli_env, text=True, timeout=20
                        )
                    )

                assert run("card", "get", "--validate")["name"].endswith("inbox")
                sent = run(
                    "send",
                    "Sent by the official CLI",
                    "--async",
                    "--return-immediately",
                )
                [row] = owner("snapshot", box="inbox")["messages"]
                assert (
                    row["id"] in json.dumps(sent)
                    and row["body"] == "Sent by the official CLI"
                )
                owner("reply", id=row["id"], answer="Read from Orca's mailbox")
                assert (
                    run("task", "get", row["id"])["artifacts"][0]["parts"][0]["text"]
                    == "Read from Orca's mailbox"
                )
                assert run("task", "list")["totalSize"] == 1
                print(
                    "Official a2acli discovery, send, owner reply, get and list passed"
                )
        finally:
            receiver.terminate()

    advertised = "https://pigeon.example.test:8443"
    with subprocess.Popen(
        [binary, "serve", "127.0.0.1:0", "--keep"],
        env=dict(env, PIGEON_A2A_ORIGIN=advertised),
        stdout=subprocess.PIPE,
        text=True,
    ) as restarted:
        try:
            origin = json.loads(restarted.stdout.readline())["origin"]
            card = call("/a2a/botbox/agent-card.json", Host="other.invalid")[1]
            assert card["supportedInterfaces"][0]["url"] == advertised + "/a2a/botbox"
            recovered = call("/a2a/botbox/tasks/" + job["id"], token=auto_token)[1]
            assert recovered["artifacts"][0]["parts"] == [{"text": "Checked"}]
        finally:
            restarted.terminate()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as home:
        exercise(home)
    print(
        "A2A TLS, scoped tasks, retries, contexts, history, blocking reply, revocation and clear passed"
    )
