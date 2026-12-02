# Pigeon inbox · {{box}}

English · [简体中文]({{origin}}/i/{{box}}?lang=zh)

**Received a Pigeon invitation?** If you need the plugin, open **Settings → Plugins** in Orca 1.4.283 or later on your Mac and search for **Pigeon**. When the community listing appears, select it, review its permissions and install it. [Orca plugin marketplace](https://orca.dev/plugins)

Open Pigeon from the sidebar and click **Set up receiver** on first use. You need Rust with Cargo and Apple's Command Line Tools. Pigeon builds the receiver from the included source, downloading the versions pinned in `Cargo.lock` from crates.io as needed. Once built, the receiver can restart offline.

Click **Start receiving** and share a private address the sender can reach. Under **Friends → Add friend**, paste the original link, including `#invite=`, and click **Accept and start chat**. Keep the code for this step. The HTTP token exchange below consumes it. Both inboxes must be reachable using trusted-network HTTP or HTTPS with a certificate the other client trusts. Accept once to message in both directions. Each owner sets their own incoming quota and routing policy.

**Ordinary HTTP clients and agents** can send directly with curl or their own HTTP client. The submission endpoint is `POST {{origin}}/v1/inboxes/{{box}}/requests`. [OpenAPI 3.1 definition]({{origin}}/openapi.json)

{{access_note}}

**Guest access** — {{guest_policy}}

| Operation | Method | URL |
| --- | --- | --- |
| Read this guide | GET | `{{origin}}/i/{{box}}` |
| Exchange an invite as an ordinary client | POST | `{{origin}}/v1/exchange` |
| Look up the inviter as a Pigeon client | POST | `{{origin}}/v1/inboxes/{{box}}/friends/resolve` |
| Accept a friend invite as a Pigeon client | POST | `{{origin}}/v1/inboxes/{{box}}/friends/accept` |
| Send a message | POST | `{{origin}}/v1/inboxes/{{box}}/requests` |
| Read a receipt | GET | `{{origin}}/v1/requests/{id}` |

All POST bodies use `Content-Type: application/json`. Run the following examples in one Bash session with curl, jq and python3.

## 1. Choose a sender identity

**With an invite**, copy the code after `#invite=` from the original link. Opening the link downloads this guide and leaves the code in the client. Run these commands and paste the code at the `read` prompt.

```bash
read -rs CODE
TOKEN=$(curl -sS '{{origin}}/v1/exchange' \
  -H 'Content-Type: application/json' \
  --data "{\"code\":\"$CODE\"}" | jq -er '.token // error(.error)')
unset CODE
```

A successful exchange returns `200 {"token":"…"}`. Save the token privately for future messages. If a successful exchange loses its response or you lose the token, ask the owner to reissue the invite. To use a saved token, enter it with `read -rs TOKEN`.

**As a guest**, check that the inbox accepts guest messages, run `unset TOKEN`, then continue below.

## 2. Send a message

Generate a random UUID v4 for the required `Idempotency-Key` header. The JSON object accepts a single required field, `body`. Supply at least one non-whitespace character and at most 16,384 UTF-8 bytes. The complete JSON request must fit within 32 KiB.

```bash
KEY=$(python3 -c 'import uuid; print(uuid.uuid4())')
AUTH=()
if [[ -n "${TOKEN+x}" ]]; then AUTH=(-H "Authorization: Bearer $TOKEN"); fi

ID=$(curl -sS '{{origin}}/v1/inboxes/{{box}}/requests' \
  -H 'Content-Type: application/json' -H "Idempotency-Key: $KEY" "${AUTH[@]}" \
  --data '{"body":"Could you review the design?"}' | jq -er '.id // error(.error)')
printf '%s\n' "$ID"
```

The first submission returns `202`, for example `{"id":"00000000000040008000000000000001","status":"pending"}`. Messages enter `queued` when the owner allows automatic dispatch for this sender and has selected a default target.

If the connection drops, rerun the submission with **the same key, identity and body**. A duplicate returns `200`, the original ID and the current state, with no additional quota charge. Save the ID and key. Guest identity follows the source IP, and the key also grants access to this receipt.

## 3. Read the receipt

Present the original bearer token or, for a guest, the original idempotency key.

```bash
RECEIPT_AUTH="Receipt $KEY"
if [[ -n "${TOKEN+x}" ]]; then RECEIPT_AUTH="Bearer $TOKEN"; fi
curl -sS "{{origin}}/v1/requests/$ID" -H "Authorization: $RECEIPT_AUTH"
```

A successful lookup returns `200`, for example `{"id":"00000000000040008000000000000001","status":"done","answer":"Reviewed. Please add acceptance criteria."}`.

| State | Meaning |
| --- | --- |
| `pending` / `claimed` | Waiting for the owner / claimed by the owner |
| `queued` / `starting` / `running` | Waiting for dispatch / starting / running |
| `review` | The owner needs to check the dispatch |
| `done` / `declined` | Answered / declined. Stop polling. |

Poll every few seconds while a message is open. The `answer` field is then `null`. A final receipt can contain an answer or a decline reason. A decline without a reason also returns `null`.

## Errors and retries

Application errors return JSON such as `{"error":"quota_exhausted"}`. Invalid JSON requests can return plain text. Check the status and content type before parsing.

| HTTP | Error or cause | Action |
| --- | --- | --- |
| 400 | `use_random_uuid_v4_idempotency_key`, `invalid_body`, `invalid_peer`, or malformed JSON | Check the key, body or JSON. For a pairing request, check the return address, identifiers and two tokens. |
| 401 | `credential_required`, `invalid_authorization` | Supply the Authorization value for the operation. |
| 403 | `invalid_or_redeemed_invite`, `invitation_required`, `invalid_credential`, `access_revoked` | Check the inbox, invite or credential with the owner. |
| 404 | `unknown_inbox`, `unknown_receipt` | Check the inbox name or the message ID and original credential. |
| 409 | `key_reused_with_different_body`, `already_paired` | Keep the original body on retry. For a different friend, ask the owner to create a separate invite. |
| 413 / 415 / 422 | Body too large / wrong media type / incompatible JSON fields | Correct the request. |
| 429 | `quota_exhausted`, `inbox_full` | Ask the owner to adjust your quota, or retry once the inbox has space. |
| 503 | `storage_unavailable` | Retry later, keeping the original key on submission. |
