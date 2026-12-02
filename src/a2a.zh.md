此信箱的 Agent Card 地址为 <{{https}}/a2a/{{box}}/agent-card.json>。使用客户端已信任的 HTTPS 地址。名片描述 A2A 1.0 HTTP+JSON 接口，可以在兑换凭证前读取。

给客户端配置名片地址与 Pigeon Bearer 凭证。可以复用已有凭证。首次兑换时，在下面的输入提示中粘贴邀请链接中 `#invite=` 后的邀请码。邀请码只能兑换一次。如果双方需要成为 Pigeon 好友，请先走好友配对流程。

```bash
read -rs CODE
TOKEN=$(curl -fsS '{{https}}/v1/exchange' -H 'Content-Type: application/json' \
  --data "{\"code\":\"$CODE\"}" | jq -er .token)
unset CODE
```

```bash
export A2ACLI_AGENT_CARD='{{https}}/a2a/{{box}}/agent-card.json'
export A2ACLI_BEARER="$TOKEN"
a2acli send '请帮我评审这个补丁' --async --return-immediately
a2acli task get "$TASK_ID"   # 填入上一步返回的任务 ID
```

此信箱支持文本任务和文本回复。同一议题可以沿用 context ID 发新任务。每个凭证只能查看自己投递到本信箱的任务，额度与接待方式沿用主人为该来源设置的规则。
