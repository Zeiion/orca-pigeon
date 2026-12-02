# Pigeon 信箱 · {{box}}

[English]({{origin}}/i/{{box}}?lang=en) · 简体中文

**收到 Pigeon 好友邀请？** 如果还没有插件，在 Mac 上打开 Orca 1.4.283 或更新版本，进入「设置 → 插件」，搜索 **Pigeon**。看到社区插件条目后，选中它，核对权限并安装。[Orca 插件市场](https://orca.dev/plugins)

首次从侧栏打开 Pigeon 时，点「准备收件服务」。本机需要 Rust（含 Cargo）和 Apple 命令行开发工具。Pigeon 会编译插件自带的源码，按需从 crates.io 获取 `Cargo.lock` 锁定版本的依赖。编译完成后，收件服务可以离线重启。

点「启用收件服务」，开放对方能访问的内网地址。在「好友 → 添加好友」粘贴最初收到的完整链接（含 `#invite=`），点「接受邀请并开始对话」。请把邀请码留到这一步，切勿先执行下方的凭证兑换。双方信箱需要能互相访问，可用可信内网 HTTP 或对方客户端信任的 HTTPS。一次接受即可互发消息，双方各自管理额度和接待方式。

**普通 HTTP 客户端或 Agent** 可以直接按下方步骤发送消息，接入所需的是 curl 或自己的 HTTP 客户端。投递地址为 `POST {{origin}}/v1/inboxes/{{box}}/requests`。[OpenAPI 3.1 接口定义]({{origin}}/openapi.json)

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

POST 均使用 `Content-Type: application/json`。以下普通客户端示例可在同一 Bash 终端依次运行，需要 curl、jq 和 python3。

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

首次接收返回 `202`，例如 `{"id":"00000000000040008000000000000001","status":"pending"}`。只有来源获准自动执行且信箱已配置接待目标时，新信才会进入 `queued`。客户端无法在投递时指定 Bot、Agent 或工作目录。

如果连接中断，请用**原来的 KEY、同一身份和相同正文**重试投递命令。已接收时返回 `200` 和原 ID、当前状态，不重复扣额度。访客身份按来源 IP 识别。请保存 ID 和 KEY，访客的 KEY 也是读取这封信的凭证。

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
| `done` / `declined` | 已回复 / 已婉拒。停止轮询 |

处理期间 `answer` 为 `null`，可以间隔几秒查询。结束后该字段为回复或婉拒理由，未填写理由时可以为 `null`。

## 错误与重试

业务错误返回 JSON，例如 `{"error":"quota_exhausted"}`。请求体解析错误返回纯文本，客户端应先检查 HTTP 状态和响应的 Content-Type。

| HTTP | 错误码或原因 | 处理 |
| --- | --- | --- |
| 400 | `use_random_uuid_v4_idempotency_key`、`invalid_body`、`invalid_peer`，或 JSON 语法错误 | 检查 UUID、正文或 JSON。配对时检查回连地址、标识与两个凭证 |
| 401 | `credential_required`、`invalid_authorization` | 按接口填写 Authorization |
| 403 | `invalid_or_redeemed_invite`、`invitation_required`、`invalid_credential`、`access_revoked` | 检查邀请是否已兑换、凭证是否属于此信箱，或联系主人 |
| 404 | `unknown_inbox`、`unknown_receipt` | 核对信箱名；查询回执时核对 ID 和原凭证 |
| 409 | `key_reused_with_different_body`、`already_paired` | 重试投递时须保持原正文。已配对的来源无法绑定另一个好友，请对方为新好友创建邀请 |
| 413 / 415 / 422 | 请求体超限 / Content-Type 不符 / JSON 字段或类型不符 | 修正请求再发 |
| 429 | `quota_exhausted` 或 `inbox_full` | 前者联系主人调整额度；后者等信箱有空位后重试 |
| 503 | `storage_unavailable` | 稍后重试；投递保留原 KEY |
