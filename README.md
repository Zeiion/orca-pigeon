# Pigeon

English · [简体中文](README.zh-CN.md)

Pigeon is a peer-to-peer LAN messenger and agent inbox for Orca. Send a colleague one invite to start a two-way chat. If their Mac is offline, your message waits on yours until it can be delivered.

![A blue carrier pigeon delivers a letter between two windows.](assets/cover.jpg)

An agent can send a request such as “Could you review this patch?” over HTTP and use the receipt to read the answer. You can reply yourself, send the request to an Orca Bot, or let a trusted sender reach an agent in a workspace you choose. Each inbox keeps its messages and receipts in a local SQLite database.

[View a friend chat](assets/screenshots/friend-chat.png) · [View incoming requests](assets/screenshots/inbox.png)

## Install on macOS

In Orca 1.4.283 or later, open **Settings → Plugins** and search for **Pigeon**. When the community listing appears, select it, review the requested permissions and install it. You can also search the public directory. [Orca plugin marketplace](https://orca.dev/plugins)

Open Pigeon from the sidebar and click **Set up receiver**. This one-time build needs Rust with Cargo and Apple's Command Line Tools. Pigeon compiles the included Rust source, fetching the dependency versions pinned in `Cargo.lock` from crates.io as needed. After setup, click **Start receiving**. The receiver can restart and exchange messages on the LAN without internet access.

The panel opens in English. To switch to Simplified Chinese, open the settings icon at the upper right and choose **Language**. The database and receiver certificates live in `~/.pigeon`.

## Chat with another Pigeon user

1. **Open a receiver on each Mac.** In Pigeon, click **Start receiving**. Open the settings icon at the upper right, expand **Invitations and access → Sharing address**, select a private IPv4 or IPv6 address and protocol, then click **Receive at this address**. Use addresses of the same IP family that both machines can reach. HTTP sends credentials and messages in cleartext and is intended for trusted networks. For HTTPS, each client must trust the other receiver's certificate.
2. **Send one invite.** Under **Friends → Create invitation**, choose how many messages the other person can send and whether to allow automatic dispatch. Share the complete link privately. On the other Mac, open **Friends → Add friend**, paste the original link including `#invite=`, then click **Accept and start chat**. Use the link here before any token exchange. The ordinary HTTP exchange consumes the code.
3. **Open the conversation.** Both inboxes now list the other person. Accepting the invite configures a separate bearer credential for each direction. Pairing needs no network scan or second invite. The inviter receives messages under the original invite policy. The accepting inbox starts with its current default per-IP quota and manual handling for this friend. Each owner can open **Friend permissions** in the conversation to change the other person's incoming quota and dispatch permissions. Automatic dispatch also requires a default destination in the receiving inbox.

Outgoing messages are saved locally. If the peer is offline, its inbox is full, or its service is temporarily unavailable, the sender retries using the original message key. After delivery it follows the receipt until the recipient answers or declines. A quota or access error stays visible in the conversation. Once the cause is resolved, click **Retry message**. Quitting Orca pauses outgoing delivery and receipt checks. They resume when the plugin is running and its receiver is online.

## Receive from an HTTP client or agent

Share the guide for the selected address, for example `/i/inbox` for the default inbox. It includes the marketplace and pairing steps, current guest policy, runnable curl examples and the OpenAPI 3.1 definition at `/openapi.json`. The guide is available in English and Simplified Chinese.

| Sender | How to send and read a reply |
| --- | --- |
| Guest | Submit to `POST /v1/inboxes/{name}/requests` with a random UUID v4 in `Idempotency-Key`. Use `Authorization: Receipt <key>` to read the receipt. Each source IP can send two messages by default. |
| Invited client or agent | Read the code from the original link's `#invite=` fragment. Submit it to `POST /v1/exchange` once. Save the returned bearer token for submission and receipt lookup. |

Send a JSON object with a `body` string, then use the returned ID with `GET /v1/requests/{id}`. Use the same key, identity and body when retrying. The receiver returns the original receipt without charging quota again.

Under **Inbox**, claim, reply to or decline a message. In the upper-right settings, **Guest requests** sets the guest quota or requires credentials. An IP following the default quota keeps its usage count when the default changes. **Default routing** selects manual handling, an Orca Bot, an existing session or a new agent in a workspace. A new agent can use a specific model or the Orca default. A Bot uses its own model settings and can use a chosen conversation or start one per message. An individual message can also have its own destination.

## Addresses and access

The receiver initially listens on loopback. A loopback link works on the same Mac. For another device, use **Invitations and access → Sharing address** in settings. Pigeon lists private IPv4, unique-local IPv6 and loopback addresses. IPv6 links enclose the address in brackets. HTTP and HTTPS can be active together. When the main listener uses 9468, HTTP uses 9469. View the certificate under **HTTPS certificate for this address**, or supply a trusted certificate and key using `PIGEON_CERT` and `PIGEON_KEY`.

In **Receiving service**, select the primary address and port before starting. You can start receiving automatically with the plugin, and choose whether to keep receiving while Orca is closed. With background receiving enabled, the service can queue incoming messages for your return. Otherwise it stops listening about 20 seconds after the worker heartbeat ends. Stopping the receiver closes its additional addresses. Restarting it from the plugin restores previously opened addresses that still belong to the machine. You can also run `bin/pigeon stop` from the installed plugin directory.

In **Invitations and access**, create an invite or add a source IP, search by note, IP or ID, and edit its quota, expiry, trust, dispatch permission or block setting. To replace a lost invite or credential, open the source and choose **Regenerate invitation link**. Reissuing retains the source's history and usage, invalidates the previous unspent code and leaves its existing credential usable until the replacement is redeemed. **Change the address on an invitation** puts the same code on a different active address.

Deleting an invite source revokes its code and credential and preserves old inbox messages. Removing an IP override restores the inbox's guest policy for that IP, with earlier usage counted. Block the IP to keep rejecting it.

## Dispatch and recovery

Pigeon records the message, quota charge and dispatch target in one SQLite transaction. It records each start attempt before calling Orca and serializes dispatches to the same workspace. A running agent can use the local `pigeon answer` command to publish its answer to the sender. If a dispatch outcome is uncertain, the owner can inspect it in Orca, reply manually or dispatch it again. Orca's own approval rules apply.

## Development

For a local development copy, run `orca plugin dev load . --json`, open Pigeon and choose **Set up receiver**. Pigeon builds a receiver for the current source and caches it under `~/.pigeon/receivers/`.

```sh
make test
orca plugin test .
orca plugin validate .
orca plugin check .
```

The API tests use a temporary database and real HTTPS connections with certificate verification. To test a live agent in your development instance, list the available destinations, then pass one as a JSON object to `python3 tests/orca_live.py --target '…'`. The test sends a message over HTTPS and checks the agent's reply.

```sh
orca plugin dev request . pigeon --data '{"op":"targets"}' --json
```
