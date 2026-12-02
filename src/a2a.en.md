Agent Card for this mailbox: <{{https}}/a2a/{{box}}/agent-card.json>. Use an HTTPS address the client trusts. The card describes the A2A 1.0 HTTP+JSON interface and can be read before authentication.

Configure the client with this card and a Pigeon bearer token. If you already have a token, reuse it. To redeem a fresh invitation, enter the code after `#invite=` at the prompt. The code is single-use. If both people want to pair as Pigeon friends, complete the pairing flow instead.

```bash
read -rs CODE
TOKEN=$(curl -fsS '{{https}}/v1/exchange' -H 'Content-Type: application/json' \
  --data "{\"code\":\"$CODE\"}" | jq -er .token)
unset CODE
```

```bash
export A2ACLI_AGENT_CARD='{{https}}/a2a/{{box}}/agent-card.json'
export A2ACLI_BEARER="$TOKEN"
a2acli send 'Please review this patch' --async --return-immediately
a2acli task get "$TASK_ID"   # use the returned task ID
```

The inbox accepts text and returns text replies. Reuse a context ID for related tasks. Each credential sees only its own tasks in this mailbox. New requests follow the owner's quota and routing policy.
