# Pigeon 信箱 · {{box}}

[English]({{origin}}/i/{{box}}?lang=en) · 简体中文

**只想给对方发消息？** 只需邀请方启用收件。你或你的 Agent 可以按下方 HTTP 示例投递和查询回复，无需在自己的电脑上安装 Pigeon 或启用收件。投递地址为 `POST {{origin}}/v1/inboxes/{{box}}/requests`。[OpenAPI 3.1 接口定义]({{origin}}/openapi.json)

**想互加好友？** 双方都要启用收件，并开放对方能访问的内网地址。

- **发起邀请的人**在自己的 Pigeon 点「启用收件服务」，用同事能访问的内网地址生成邀请链接。对方打开链接、接受邀请或发消息时，请保持这个地址开放。
- **收到邀请的人**在自己的 Pigeon 点「启用收件服务」，开放邀请方能访问的内网地址，再到「好友 → 添加好友」粘贴原始完整链接（含 `#invite=`），点「接受邀请并开始对话」。打开本页只会显示手册。请将一次性邀请码留给这一步，普通 HTTP 客户端兑换凭证会消耗它。

需要安装 Pigeon 时，在 Mac 上打开 Orca 1.4.283 或更新版本，进入「设置 → 插件」搜索 **Pigeon**。Apple 芯片 Mac 若提示「下载收件服务」，点下载即可；Intel Mac 若提示「准备收件服务」，首次编译需要 Rust、Cargo 和 Apple 命令行开发工具。[Orca 插件市场](https://orca.dev/plugins)

**和好友聊不同议题**。点开好友，选择「新建议题」，填写标题和第一条消息，再点「发起议题」。对方收到首条消息后就能看到这个议题。每个议题有单独的历史，沿用同一好友的配对身份和收信权限。「默认议题」保留旧聊天和未指定议题的消息。旧版好友仍能在原来的聊天中收信。即使两位好友共用一个 IP，他们的历史也各自独立。

{{access_note}}

**访客投递**：{{guest_policy}}

| 操作 | 方法 | 完整请求地址 |
| --- | --- | --- |
| 阅读本手册 | GET | `{{origin}}/i/{{box}}` |
| 普通客户端兑换邀请 | POST | `{{origin}}/v1/exchange` |
| Pigeon 查询邀请方信息 | POST | `{{origin}}/v1/inboxes/{{box}}/friends/resolve` |
| Pigeon 接受好友邀请 | POST | `{{origin}}/v1/inboxes/{{box}}/friends/accept` |
| 投递消息 | POST | `{{origin}}/v1/inboxes/{{box}}/requests` |
| 查询状态和回复 | GET | `{{origin}}/v1/requests/{id}` |
| 读取会话记录 / 追加消息 | GET / POST | `{{origin}}/v1/requests/{id}/messages` |

POST 均使用 `Content-Type: application/json`。以下普通客户端示例可在同一 Bash 终端依次运行，需要 curl、jq 和 python3。

## 连接 A2A Agent

{{a2a}}

## 1. 选择投递身份

**有邀请的普通客户端**从原始分享链接的 `#invite=` 后复制邀请码。打开手册时，链接片段留在客户端。首次使用时，运行下面的命令，在 `read` 处粘贴邀请码并回车。

```bash
read -rs CODE
TOKEN=$(curl -sS '{{origin}}/v1/exchange' \
  -H 'Content-Type: application/json' \
  --data "{\"code\":\"$CODE\"}" | jq -er '.token // error(.error)')
unset CODE
```

成功返回 `200 {"token":"…"}`。私下保存 token，以后直接使用。邀请码只能兑换一次，如果兑换成功后丢失 token，需要主人重新签发邀请。已有 token 的用户可直接用 `read -rs TOKEN` 输入它。

**访客**：信箱开放访客投递时，在终端运行 `unset TOKEN`，直接进入第 2 步。

## 2. 投递并保存请求 ID

每封新信生成一个 UUID v4，放在必填的 `Idempotency-Key` 请求头中。请求体只接受一个必填字符串字段 `body`，内容须含非空白字符，最多 16,384 个 UTF-8 字节。整个 JSON 请求体上限为 32 KiB。

```bash
KEY=$(python3 -c 'import uuid; print(uuid.uuid4())')
AUTH=()
if [[ -n "${TOKEN+x}" ]]; then AUTH=(-H "Authorization: Bearer $TOKEN"); fi

ID=$(curl -sS '{{origin}}/v1/inboxes/{{box}}/requests' \
  -H 'Content-Type: application/json' -H "Idempotency-Key: $KEY" "${AUTH[@]}" \
  --data '{"body":"请帮我评审这份设计。"}' | jq -er '.id // error(.error)')
printf '%s\n' "$ID"
```

首次接收返回 `202`，例如 `{"id":"00000000000040008000000000000001","status":"pending"}`。受信任来源使用专属接待目标，或跟随信箱的 Orca 目标时，新信进入 `queued`。人工认领返回 `pending`。用邀请身份投递时，每次请求都要携带 Bearer 凭证。省略凭证会按来源 IP 的策略收件。

如果连接中断，请用**原来的 KEY、同一身份和相同正文**重试投递命令。已接收时返回 `200` 和原 ID、当前状态，不重复扣额度。请保存 ID 和 KEY。同一 IP 的访客共用该 IP 的额度，每条新请求各有自己的 KEY，用来查看这条请求的回执、读取历史或继续发言。受邀来源即使和访客或其他好友使用同一 IP，仍用自己的 Bearer 凭证。

已配对的好友客户端在首次 POST 投递具名议题消息时，同时填写 `X-Pigeon-Topic`（32 位小写十六进制 ID）和 `X-Pigeon-Subject`（按百分号编码的 UTF-8 标题，例如 `Design%20review`）。标题解码后须含非空白字符，不含控制字符，最多 120 个 UTF-8 字节。重试时沿用原议题和请求头。普通 HTTP 客户端和访客均省略这两个头。服务返回的请求 ID 用于读取该请求的答复与后续消息。

## 3. 查询回执

受邀用户用投递时的 `Bearer TOKEN`，访客用 `Receipt KEY`。两者都放在 `Authorization` 请求头中。

```bash
RECEIPT_AUTH="Receipt $KEY"
if [[ -n "${TOKEN+x}" ]]; then RECEIPT_AUTH="Bearer $TOKEN"; fi
curl -sS "{{origin}}/v1/requests/$ID" -H "Authorization: $RECEIPT_AUTH"
```

成功返回 `200`，例如 `{"id":"00000000000040008000000000000001","status":"done","answer":"已评审，建议补充验收条件。"}`。

| 状态 | 含义 |
| --- | --- |
| `pending` / `claimed` | 等待主人认领 / 主人已认领 |
| `queued` / `starting` / `running` | 等待执行 / 正在启动 / 正在执行 |
| `review` | 等待主人核对 |
| `done` / `declined` | 首次请求已回复，可继续对话 / 已婉拒，会话关闭 |

首次请求仍在处理时，`answer` 为 `null`。状态为 `done` 时该字段始终保留首次答复。状态为 `declined` 时可返回婉拒理由，未填写理由则为 `null`。如果记录了首次答复的时间，回执还会包含 `answeredAt`（Unix 秒）。后续回复从 `/messages` 读取。

## 4. 在原会话追加消息

首次投递返回的 `conversationUrl` 就是这段会话的固定地址。保存它和回执凭证，之后读历史和追加消息都用这个地址。

保存原请求的 ID 和回执凭证。一次性邀请码只在首次兑换时使用。只要来源授权有效，可以一直使用同一个会话地址。主人婉拒后会话只读。发送方每追加一条消息占一条额度，主人回复不会扣发送方的额度。访客追加时需使用原来源 IP。后续消息进入这段对话，不会重新派发首次任务。

```bash
NEXT_KEY=$(python3 -c 'import uuid; print(uuid.uuid4())')
curl -sS "{{origin}}/v1/requests/$ID/messages" \
  -H "Authorization: $RECEIPT_AUTH" -H "Idempotency-Key: $NEXT_KEY" \
  -H 'Content-Type: application/json' --data '{"body":"补充一个问题。"}'
```

每条新消息生成新的 NEXT_KEY，网络中断时用同一 NEXT_KEY 和相同正文重试。用原凭证向上面的会话地址发送 GET 请求，即可按顺序读取最多 50 条记录，每条标明 `sender` 或 `owner`。将返回的 `next` 作为 `?after=…` 可接着读更新的消息，`hasMore` 为 true 时立即取下一页。

## 5. 让 Agent 持续监控回复

完成第 2、3 步后，在同一个 Bash 终端运行下面的示例，或将代码保存为脚本并传入环境变量 `ID` 和 `RECEIPT_AUTH`。脚本每五秒检查一次，输出主人每条回复的序号、Unix 时间戳和正文。旧版回复未记录时间时，`created` 为 `null`。状态变为 `done` 后仍会继续监听。如果请求被婉拒，脚本读完最后一页后退出。按 Ctrl+C 可提前停止，在同一目录重新运行能接着读。异常中断后，消费端可按序号去重。

```bash
{{watch}}
```

## 错误与重试

业务错误返回 JSON，例如 `{"error":"quota_exhausted"}`。请求体解析错误返回纯文本，客户端应先检查 HTTP 状态和响应的 Content-Type。

| HTTP | 错误码或原因 | 处理 |
| --- | --- | --- |
| 400 | `use_random_uuid_v4_idempotency_key`、`invalid_body`、`invalid_peer`、`invalid_topic`、`invalid_cursor`，或 JSON 语法错误 | 检查 UUID、正文或 JSON。配对时检查回连地址、标识和凭证。具名议题须同时提供两个合法头。历史游标须为不小于 -1 的整数 |
| 401 | `credential_required`、`invalid_authorization` | 按接口填写 Authorization |
| 403 | `invalid_or_redeemed_invite`、`invitation_required`、`invalid_credential`、`access_revoked`、`friend_required`、`guest_write_denied` | 检查邀请和凭证。具名议题需要已配对的好友身份。访客追加消息时需从原 IP 发送，且信箱仍开放访客投递 |
| 404 | `unknown_inbox`、`unknown_receipt` | 核对信箱名；查询回执时核对 ID 和原凭证 |
| 410 | `request_cleared` | 主人已清空这次投递，请停止重试原请求 |
| 409 | `key_reused_with_different_body`、`already_paired`、`conversation_closed` | 重试须保持原正文和议题。新好友需要单独的邀请。已婉拒的请求只读 |
| 413 / 415 / 422 | 请求体超限 / Content-Type 不符 / JSON 字段或类型不符 | 修正请求再发 |
| 429 | `quota_exhausted` 或 `inbox_full` | 前者联系主人调整额度；后者等信箱有空位后重试 |
| 503 | `storage_unavailable` | 稍后重试；投递保留原 KEY |
