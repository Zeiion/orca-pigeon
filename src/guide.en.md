# Pigeon inbox · {{box}}

English · [简体中文]({{origin}}/i/{{box}}?lang=zh)

**Just sending a message?** Only the inviter needs to run a receiver. You or your agent can use the HTTP examples below to send a message and read its replies without installing Pigeon. Send to `POST {{origin}}/v1/inboxes/{{box}}/requests`. [OpenAPI 3.1 definition]({{origin}}/openapi.json)

**Adding each other as friends?** Both people need to start receiving and share a LAN address reachable from the other device.

- **If you sent the invitation**, click **Start receiving** in your Pigeon and generate the link with a LAN address your colleague can reach. Keep that address open while they open the link, accept the invitation or send you messages.
- **If you received the invitation**, click **Start receiving** in your own Pigeon and open a LAN address the inviter can reach. Under **Friends → Add friend**, paste the original link including `#invite=` and click **Accept and start chat**. Opening this guide leaves the invitation available. Save the one-time code for pairing because exchanging it for an HTTP credential consumes it.

To install Pigeon, search for **Pigeon** in **Settings → Plugins** in Orca 1.4.283 or later on your Mac. On Apple Silicon, select **Download receiver** if offered. On Intel, **Set up receiver** needs Rust, Cargo and Apple's Command Line Tools for the first build. [Orca plugin marketplace](https://orca.dev/plugins)

**Topics with a friend.** Open the friend and choose **New topic**. Enter a title and the first message, then click **Start topic**. The other person sees the topic when that message arrives. Each topic keeps its own history under the same paired identity and incoming policy. **General** holds earlier messages and messages sent without a topic. Older peers still receive messages in their original chat. Friends sharing an IP keep separate histories.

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
| Read or append to the conversation | GET / POST | `{{origin}}/v1/requests/{id}/messages` |

All POST bodies use `Content-Type: application/json`. Run the following examples in one Bash session with curl, jq and python3.

## Connect an A2A agent

{{a2a}}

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

The first submission returns `202`, for example `{"id":"00000000000040008000000000000001","status":"pending"}`. A trusted sender's new request enters `queued` when its own route or the mailbox default selects an Orca destination. Manual handling returns `pending`. Include the bearer token on every invited submission. A request without it uses the source IP's policy.

If the connection drops, rerun the submission with **the same key, identity and body**. A duplicate returns `200`, the original ID and the current state, with no additional quota charge. Save the ID and key. Guests on one IP share its quota. Each new guest request has its own key for reading or continuing that conversation. An invited sender uses its bearer credential even if it shares an IP with a guest or another friend.

Paired clients can send a named topic with the initial POST by supplying both `X-Pigeon-Topic` (32 lowercase hex digits) and `X-Pigeon-Subject` (a percent-encoded UTF-8 title, for example `Design%20review`). The decoded title must contain a non-whitespace character, have no control characters and fit in 120 UTF-8 bytes. Keep the topic and headers on retry. Ordinary HTTP clients and guests omit both. The request ID returned by this POST addresses one request and its follow-ups.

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
| `done` / `declined` | First answer delivered, conversation remains open / declined, conversation closed |

Until the initial request is answered or declined, `answer` is `null`. At `done` it holds the first answer, even after the owner adds a follow-up. At `declined` it holds the reason if one was supplied. The receipt includes `answeredAt` in Unix seconds when the first reply's time was recorded. Read later replies from `/messages`.

## 4. Continue the conversation

The submission response includes `conversationUrl`, the address for reading and appending messages in this conversation. Save it with your receipt credential.

Keep the original request ID and receipt credential. The invitation code is only needed for the initial exchange. The same conversation URL works while access remains valid. A declined conversation is read-only. Each new sender message uses one unit of the sender's quota. Owner replies leave that quota unchanged. Guests send follow-ups from their original IP. Appending to the request keeps its history together and does not dispatch the original task again.

```bash
NEXT_KEY=$(python3 -c 'import uuid; print(uuid.uuid4())')
curl -sS "{{origin}}/v1/requests/$ID/messages" \
  -H "Authorization: $RECEIPT_AUTH" -H "Idempotency-Key: $NEXT_KEY" \
  -H 'Content-Type: application/json' --data '{"body":"One more question."}'
```

Generate a fresh NEXT_KEY per message. Retry a lost response with the same NEXT_KEY and body. To read the full conversation, GET the same URL with the original credential. It returns up to 50 entries in order, each marked `sender` or `owner`. Pass the returned `next` as `?after=…` to read newer entries. While `hasMore` is true, fetch the next page immediately.

## 5. Watch for owner replies

After steps 2 and 3, run this example in the same Bash session, or save it as a script and supply the environment variables `ID` and `RECEIPT_AUTH`. It checks every five seconds and prints each owner reply with its sequence, Unix timestamp and body. Older replies with no recorded time have `created: null`. The watcher stays active after `done` and exits after reading the last page of a declined request. Press Ctrl+C to stop it earlier. Run it from the same directory to resume. Consumers can deduplicate by sequence if interrupted during output.

```bash
{{watch}}
```

## Errors and retries

Application errors return JSON such as `{"error":"quota_exhausted"}`. Invalid JSON requests can return plain text. Check the status and content type before parsing.

| HTTP | Error or cause | Action |
| --- | --- | --- |
| 400 | `use_random_uuid_v4_idempotency_key`, `invalid_body`, `invalid_peer`, `invalid_topic`, `invalid_cursor`, or malformed JSON | Check the key, body or JSON. For pairing, check the return address, identifiers and tokens. For a named topic, send both valid headers. For history, supply an integer cursor of at least -1. |
| 401 | `credential_required`, `invalid_authorization` | Supply the Authorization value for the operation. |
| 403 | `invalid_or_redeemed_invite`, `invitation_required`, `invalid_credential`, `access_revoked`, `friend_required`, `guest_write_denied` | Check the inbox, invite or credential. Named topics require a paired friend. Guest follow-ups need the original source IP and enabled guest delivery. |
| 404 | `unknown_inbox`, `unknown_receipt` | Check the inbox name or the message ID and original credential. |
| 410 | `request_cleared` | The owner cleared the original request. Stop retrying that submission. |
| 409 | `key_reused_with_different_body`, `already_paired`, `conversation_closed` | Keep the original body and topic on retry. For a different friend, ask for a separate invite. Declined requests are read-only. |
| 413 / 415 / 422 | Body too large / wrong media type / incompatible JSON fields | Correct the request. |
| 429 | `quota_exhausted`, `inbox_full` | Ask the owner to adjust your quota, or retry once the inbox has space. |
| 503 | `storage_unavailable` | Retry later, keeping the original key on submission. |
