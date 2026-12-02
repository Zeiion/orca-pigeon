"""Send a real request to an enabled local.pigeon development plugin."""

import argparse
import json
import ssl
import subprocess
import time
import uuid
from urllib.request import HTTPSHandler, ProxyHandler, Request, build_opener


def panel(op, **data):
    command = [
        "orca",
        "plugin",
        "dev",
        "request",
        ".",
        "pigeon",
        "--json",
        "--data",
        json.dumps({"op": op, "data": data}),
    ]
    raw = subprocess.run(command, capture_output=True, text=True, check=False)
    result = json.loads(raw.stdout)
    if not result["ok"]:
        raise RuntimeError(result["error"]["message"])
    return result["result"]["result"]


def verify(address, target, expect_cwd=None):
    name = "test-" + uuid.uuid4().hex[:10]
    started = not panel("snapshot")["service"]["online"]
    grant = None
    try:
        if started:
            panel("start", address=address, keep=False)
        info = panel("snapshot")["service"]
        opener = build_opener(
            ProxyHandler({}),
            HTTPSHandler(context=ssl.create_default_context(cafile=info["cert"])),
        )

        def api(path, data=None, **headers):
            req = Request(
                info["origin"] + path,
                None if data is None else json.dumps(data).encode(),
                {"Content-Type": "application/json", **headers},
            )
            with opener.open(req, timeout=10) as response:
                return json.load(response)

        panel("box", box=name, target=target, guests=False)
        grant = panel(
            "invite", box=name, note="Pigeon runtime verification", quota=1, auto=True
        )
        token = api("/v1/exchange", {"code": grant["code"]})["token"]
        headers = {"Authorization": "Bearer " + token}
        challenge = uuid.uuid4().hex[:8]
        answer = "PONG-" + challenge
        instruction = "Answer with exactly " + answer + "."
        if expect_cwd:
            instruction += " Append a space and the output of pwd from your current working directory."
            answer += " " + expect_cwd
        result = api(
            "/v1/inboxes/" + name + "/requests",
            {
                "body": "This is an end-to-end receipt check. "
                + instruction
                + " Use the Pigeon reply command. No files need to be read or edited."
            },
            **headers,
            **{"Idempotency-Key": str(uuid.uuid4())},
        )
        print("Request", result["id"], "via", target["kind"], flush=True)
        last = None
        for _ in range(120):
            receipt = api("/v1/requests/" + result["id"], **headers)
            if receipt["status"] != last:
                last = receipt["status"]
                print(last, flush=True)
            if last == "done":
                assert receipt["answer"] == answer, receipt
                print("Verified correlated real Agent reply", flush=True)
                return
            if last in ["review", "declined"]:
                raise RuntimeError(receipt)
            time.sleep(3)
        raise TimeoutError("Original request is still open: " + result["id"])
    finally:
        if grant:
            panel(
                "access",
                box=name,
                id=grant["id"],
                note="Expired runtime test",
                blocked=True,
            )
        if started:
            panel("stop")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--address", default="127.0.0.1:0")
    parser.add_argument(
        "--target", required=True, help="JSON value selected from the plugin's targets"
    )
    parser.add_argument(
        "--expect-cwd",
        help="Also verify the working directory reported by the real Agent",
    )
    args = parser.parse_args()
    verify(args.address, json.loads(args.target), args.expect_cwd)
