# Pigeon

English · [简体中文](README.zh-CN.md)

Pigeon gives Orca an HTTP inbox for agent mail and a peer-to-peer chat for local communication. Send a colleague on your LAN one invite to start a conversation. If their Mac is offline, your message waits on yours until it can be delivered.

![A blue carrier pigeon delivers a letter between two windows.](assets/cover.jpg)

A standard A2A 1.0 client can send “Could you review this patch?” and read the reply with its task ID. You can reply yourself, send the request to an Orca Bot, or let a trusted sender reach an agent in a workspace you choose. Each inbox keeps its messages and receipts in a local SQLite database.

[View a friend chat](assets/screenshots/friend-chat.png) · [View incoming requests](assets/screenshots/inbox.png)

## Install on macOS

In Orca 1.4.283 or later, open **Settings → Plugins** and search for **Pigeon**. When the community listing appears, select it, review the requested permissions and install it. You can also search the public directory. [Orca plugin marketplace](https://orca.dev/plugins)

On an Apple Silicon Mac, open Pigeon and select **Download receiver** if offered. Pigeon downloads the matching release once, verifies its SHA-256 checksum, and keeps it for offline use. Click **Start receiving**. This path requires only Orca and macOS.

For an offline installation, or if your installed version only offers a source build, download `Pigeon-macOS-arm64.zip`, extract it, and install the extracted `Pigeon` folder with `orca plugin install /path/to/Pigeon`. The ZIP includes the receiver. Intel Macs currently use **Set up receiver** and need Rust, Cargo and Apple’s Command Line Tools for the first build. Colleagues sending mail over HTTP only need an HTTP client. [Apple Silicon release package](https://github.com/Zeiion/orca-pigeon/releases/latest/download/Pigeon-macOS-arm64.zip)

The panel opens in English. To switch to Simplified Chinese, open the settings icon at the upper right and choose **Language**. The database and receiver certificates live in `~/.pigeon`.

## Chat with another Pigeon user

Open **Friends → Sent invitations** to manage a link you have shared. Select its row to view or copy an unused link, edit its permissions and expiry, regenerate it, or delete the invitation and revoke its credential. After Pigeon pairing, use the friend's **Friend permissions**. An ordinary HTTP client's redeemed invitation stays in **Sent invitations**. Pigeon keeps a local copy of each new code until redemption. For an invitation created before 0.0.6, use **Regenerate invitation link** if you need another copy.

1. **Open a receiver on each Mac.** In Pigeon, click **Start receiving**. Open the settings icon at the upper right, expand **Invitations and access → Sharing address**, select a private IPv4 or IPv6 address and protocol, then click **Receive at this address**. Use addresses of the same IP family that both machines can reach. HTTP sends credentials and messages in cleartext and is intended for trusted networks. For HTTPS, each client must trust the other receiver's certificate.
2. **Send one invite.** Under **Friends → Create invitation**, choose the message limit and how incoming requests should be handled. **Follow mailbox** shows the current destination and follows future changes. You can also select manual handling, a specific Bot, an existing session, or a new agent in a workspace. Share the complete link privately. On the other Mac, open **Friends → Add friend**, paste the original link including `#invite=`, then click **Accept and start chat** before exchanging the code.
3. **Manage a friend's incoming requests.** Pairing gives each direction a separate credential. The inviter receives under the invitation's policy. On the accepting side, the initial limit is the mailbox's per-IP limit and requests start with manual handling. Open the friend and select **Friend permissions** to change how future requests across their topics are handled. Each friend's settings are independent, even when two friends share an IP. Ordinary HTTP clients must include their bearer token on each submission to use their invitation's policy.
4. **Start a topic.** Open the friend to see **Topics**. Choose **New topic**, give it a title such as “Design review”, write the first message and select **Start topic**. Once the message arrives, both people can open that topic and see its separate history. **General** contains the chat from before topics were available and new messages sent without a topic. Older Pigeon peers can still exchange messages, but show them together in their original chat.

Outgoing messages are saved locally. If the peer is offline, its inbox is full, or its service is temporarily unavailable, the sender retries using the original message key. The first answer appears on the original message. If the owner later adds a follow-up in **Inbox**, it is also sent to the paired friend as a new message in the same topic. A quota or access error stays visible in the conversation. Once the cause is resolved, click **Retry message**. Quitting Orca pauses outgoing delivery and receipt checks. They resume when the plugin is running and its receiver is online.

## Connect an A2A client

If your certificate is issued for a DNS name, set `PIGEON_A2A_ORIGIN` on the receiver to the reachable HTTPS origin (including its port). The invitation and card will advertise that exact origin.

Start receiving on an HTTPS interface reachable by the sender. Share a Pigeon invitation. The **Connect an A2A agent** section of the invitation guide gives the client the mailbox's Agent Card URL and explains the one-time bearer token exchange. Use an HTTPS certificate the client trusts. A client using a private CA can configure its CA file directly.

The default inbox publishes `/.well-known/agent-card.json`. Each mailbox has its own card at `/a2a/{mailbox}/agent-card.json`. The advertised HTTP+JSON interface accepts text messages, including multiple text parts. By default a send waits for the reply. Clients can set `configuration.returnImmediately` and poll `GetTask`, or list their own tasks with `ListTasks`.

Reuse a message ID when retrying. A context ID groups related tasks. Once work has started, or a task has finished, send a new message with the same context ID and omit the previous task ID. The owner's quota, trust and routing rules apply. The card advertises the text and polling capabilities shipped in 0.1.0. The receiver owns task execution and cancellation policy.

## Receive from an HTTP client or agent

The Orca status bar shows **Pigeon · Receiving** or **Pigeon · Stopped**, even when all mail has been read. Unread mail adds a count, for example **Pigeon · Receiving • 3**. Turning off the dot puts the count in parentheses. Click **Pigeon** to preview the five newest unread messages. Each entry shows the sender and excerpt, followed by the mailbox and time. Select **Older messages** to page back or press **Esc** to dismiss. Opening a conversation or friend topic marks the displayed messages as read.

Under **Mailbox settings → Notifications**, you can switch the unread dot and desktop notifications on or off independently. Both start on. While Orca is running, new messages and replies that arrive together produce one system banner with a count. Message text stays in Pigeon. Restarting Orca restores the count without replaying banners for older mail. Your system controls banner placement and whether Orca may display notifications.

Open an answered request in **Inbox** to continue the conversation under its original request ID. Each turn identifies the speaker. New replies include their time, and older replies without a timestamp show **Time not recorded**. Long messages expand in place. The original receipt keeps the first answer. The resumable Bash watcher in the shared guide reads the full history and prints further owner replies, including after `done`. A decline closes that request to new messages.

Share the guide for the selected address, for example `/i/inbox` for the default inbox. It includes the marketplace and pairing steps, current guest policy, runnable curl examples and the OpenAPI 3.1 definition at `/openapi.json`. The guide is available in English and Simplified Chinese.

| Sender | How to send and read a reply |
| --- | --- |
| Guest | Submit with a fresh random UUID v4 in `Idempotency-Key`. Keep the returned request ID and use `Authorization: Receipt <key>` for that request's receipt and history. Guests behind one IP share its quota. New mailboxes and invitations default to unlimited (`-1`). Each request has its own key, including requests from the same IP. |
| Invited client or agent | Read the code from the original link's `#invite=` fragment. Submit it to `POST /v1/exchange` once. Save the returned bearer token for submission and receipt lookup. |

Send a JSON object with a `body` string to `POST /v1/inboxes/{name}/requests`. Retry with the same key, identity and body to recover the original request ID without a second charge. Use `GET /v1/requests/{id}` for the initial status and answer, or `GET /v1/requests/{id}/messages` for later replies. To continue, POST to that same history URL with the original receipt credential and a fresh idempotency key. A guest follow-up also requires the original source IP and an inbox that still accepts guests.

Under **Inbox**, claim, reply to or decline a message. In the upper-right settings, **Guest requests** sets the guest quota or requires credentials. An IP following the default quota keeps its usage count when the default changes. **Default routing** selects manual handling, an Orca Bot, an existing session or a new agent in a workspace. A new agent can use a specific model or the Orca default. A Bot uses its own model settings and can use a chosen conversation or start one per message. An individual message can also have its own destination.

## Addresses and access

On first start the plugin opens HTTP sharing on the selected receiving interface, initially loopback. With the default ports, the local guide is `http://127.0.0.1:9469/i/inbox`. For another device, select a reachable private IPv4 or IPv6 address in **Invitations and access → Sharing address**. HTTP is the default sharing protocol. A saved HTTPS preference takes precedence. HTTPS can run alongside HTTP on port 9468 and supports A2A. View the certificate under **HTTPS certificate for this address**, or supply a trusted certificate and key using `PIGEON_CERT` and `PIGEON_KEY`.

In **Receiving service**, select the primary address and port before starting. After sleep, the receiver gives the worker time to renew its heartbeat. While the plugin is running, it restores a failed receiver on the same port and retries missing sharing addresses, backing off to one attempt per minute if an address is unavailable. Recovery events appear in the Orca plugin log. **Stop receiving** and `bin/pigeon stop` cancel recovery for that session.

**Start receiving when the plugin is enabled** controls startup. **Keep receiving after Orca exits** lets the service queue mail while Orca is closed. With this option off, the receiver exits after about 20 consecutive one-second checks without a new worker heartbeat. Time spent asleep does not count as missed checks.

In **Invitations and access**, create an invite or add a source IP, search by note, IP or ID, and edit its quota, expiry, trust, dispatch permission or block setting. To replace a lost invite or credential, open the source and choose **Regenerate invitation link**. Reissuing retains the source's history and usage, invalidates the previous unspent code and leaves its existing credential usable until the replacement is redeemed. **Change the address on an invitation** puts the same code on a different active address.

Deleting an invite source revokes its code and credential and preserves old inbox messages. Removing an IP override restores the inbox's guest policy for that IP, with earlier usage counted. Block the IP to keep rejecting it.

## Export or clear local mailbox data

Open **Mailbox settings → Data management** and select the current mailbox or all mailboxes. **Export as JSON** writes a private file to your Downloads folder with the full inbox and friend conversation history, topics, friends, source permissions, usage and mailbox settings. The export omits authentication credentials and invitation links. It is a readable archive.

**Clear history (keep friends)** removes local conversations, replies, topics, pending deliveries, unread counts and receipts. Friend connections, invitations, access policies and usage counters remain available. **Clear all data (including friends)** also removes those connections and authorizations. Both actions require confirmation and preserve mailbox and listener settings. Clearing affects this device. Other participants may retain their copies and previously launched Orca agents may continue running.

## Dispatch and recovery

Open an inbox thread or a friend topic and expand **Conversation settings** to see who answers. Add private background instructions and choose manual handling, an Orca Bot, an existing session, or a new agent with a workspace and optional model. **Use inherited responder** follows the source and mailbox defaults. A friend topic or A2A context shares its settings across incoming requests from that sender. Only trusted sources with automatic dispatch enabled can start an agent automatically.

Pigeon saves the responder and base context when it queues a job. On a later message in an answered thread, **Send to Orca** can delegate that follow-up. With conversation settings and automatic dispatch enabled, new follow-ups are queued automatically. The agent gets the current message and recent turns. Its answer appears in the same thread.

Pigeon records the message, quota charge and dispatch target in one SQLite transaction. It records each start attempt before calling Orca and serializes dispatches to the same workspace. A running agent can use the local `pigeon answer` command to publish its answer to the sender. If a dispatch outcome is uncertain, the owner can inspect it in Orca, reply manually or dispatch it again. Orca's own approval rules apply.

## Development

For a local development copy, run `orca plugin dev load . --json` and open Pigeon. A change to the receiver sources selects a local Cargo build. Each build is cached under `~/.pigeon/receivers/`. For a release, run `make package`, pin the source digest and SHA-256 of `Pigeon-receiver-macOS-arm64.zip` in `src/receiver.mjs`, then rerun `make package` to include the pin in the offline plugin. Publish both ZIPs with the version tag.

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
