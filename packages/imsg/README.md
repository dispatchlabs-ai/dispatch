# Dispatch Messages

Connect an agent to text conversations in the Mac Messages app. Texts from the same conversation share agent history. Each final answer goes back to its originating chat GUID, including group chats, using the service Messages associates with that chat.

Each Markdown table becomes a PNG in the original Messages conversation. Surrounding text and tappable links follow the answer’s order. Other clients can open the same conversation with its original Markdown.

Send photos or screenshots, with or without a caption, to an image-capable agent. The agent receives each image in Messages order. PNG, JPEG and WebP retain their original bytes; the Mac converts other readable image formats, including HEIC, to a PNG still. An unavailable attachment is identified by name.

## Use it with your AI agent

> Add the Messages channel to my Dispatch host using the [setup below](https://github.com/dispatchlabs-ai/dispatch/tree/main/packages/imsg#setup). Use my chosen agent and allowed family or team handles. Verify the original chat receives a reply.

## Setup

On the Mac, sign in to Messages and install [imsg](https://github.com/openclaw/imsg). The adapter uses protocol 1 with the v0.21.0 replay and chat lookup methods. Grant the process access to Messages history and permission to send with Messages. For carrier texts, configure forwarding on the iPhone and verify the Mac can send and receive in that conversation.

Install the matching `@dispatch/imsg`, `@dispatch/runner` and Pi Durable versions from the [Dispatch release](https://github.com/dispatchlabs-ai/dispatch/releases). Add this entry to `adapters` in the existing host configuration:

```json
{ "module": "@dispatch/imsg", "optionsFile": "imsg.local.json" }
```

In the private options file, choose an agent defined by the application and a stable name for this Messages database:

```json
{
  "connection": "team-mac",
  "agent": "assistant",
  "allowedHandles": ["+12025550101", "+12025550102"]
}
```

Locally the bundled helper runs `imsg rpc` from your PATH. For a remote Messages Mac, copy `node_modules/@dispatch/imsg/bin/dispatch-imsg-rpc` to that Mac on each upgrade and make it executable. It uses the system Perl to read attachments from incoming Messages records and stage outgoing PNGs. Add `"command": "ssh"` and `"args": ["-T", "-o", "BatchMode=yes", "messages-mac", "/path/to/dispatch-imsg-rpc /path/to/imsg"]`. Configure host-key verification and an unattended SSH identity. An RPC-only SSH key can use the same two absolute paths as its forced command.

Start the host as usual. After the first “Messages connection … ready” line, send a text from an allowed handle. Check for the reply in the same conversation. For a group, check that the other participant can see the reply there as well.

## Routing and recovery

Set `"allowedHandles": "users"` to require the host’s [shared roster](../runner/docs/service.md#shared-human-identities). This checks the sender and current group membership against the selected agent before admission and checks routing and membership again at delivery.

To route one Messages number across multiple agents (on one host or across separate hosts sharing the same Messages bridge), add an ordered `routes` array evaluated top-to-bottom where the first match wins:

```json
{
  "connection": "team-mac",
  "agent": "general",
  "allowedHandles": "users",
  "routes": [
    { "match": { "chat": "direct", "participants": ["jamie"] }, "agent": "specialist", "sendEnabled": true },
    { "match": { "chat": "group", "participants": ["alex", "jamie"] }, "agent": "specialist", "sendEnabled": true }
  ]
}
```

Each `match` supports `chat` (`"direct"`, `"group"`, or `"any"`), `chatGuid` (exact Messages chat GUID), `participants` (exact unordered set), `participantsIn` (every participant in set), and `includes` (chat includes all listed participants). When `usersFile` is configured, entries match roster user IDs across all enrolled handles for that person as well as raw handles. Set `"agent": null` on a route to explicitly ignore matching chats owned by another host sharing the same line; omit top-level `agent` to accept only matching routes.

Set `"sendEnabled": true` on a route (or top-level options) to opt into proactive outbound tools (`imsg_send`, `imsg_history`, `imsg_status`). Every tool call enforces that the target direct recipient or group chat routes to the calling agent with sending enabled.

With an `allowedHandles` list configured, the sender and all remote members of the current chat must be in the list. Use the exact phone or email handles Messages reports. With neither a roster nor a list, all participants are admitted. The adapter checks membership before reading image bytes. Text and images are attributed to their sender. Outgoing echoes and reactions do not start a turn.

The first connection establishes a baseline at the current end of history. Subsequent connections replay from the saved database cursor. Use a new connection name if the Messages database is replaced or restored. Durable submissions and replies retain their incoming and outgoing identifiers. If the send result is lost, Dispatch checks fresh outgoing history in that chat. Ambiguous delivery leaves a failed task for inspection; review Messages before sending again.

If a timed check and a text share one answer, the text owns the reply. Older
hosts could queue both sends. On ordinary or parked recovery, Messages holds
each pending copy, even when the other already finished. The original send
tasks sleep across restarts and keep the host busy. Later answers, even with
identical wording, can still go out in order.

On “Messages reply … held”, preserve the store before using Stop. Match both
send keys, parts, attempts and recorded GUIDs against the original chat. A
finished task alone does not prove delivery. Stop cancels pending work in the
conversation, not just these sends, and cannot retract a delivered message.
Restarting does not authorize a resend.

For [parked recovery](../runner/docs/service.md#parked-local-recovery), keep the
same connection, agent, database, permissions and routes. The adapter requires
an existing cursor and never takes a new baseline. Recovery can consult history
and finish deliveries before intake starts. On intake release it subscribes and
replays from the saved position. Sealing partway through a page leaves the
previous cursor intact: already admitted messages keep their original keys.
Treat connection loss as a failed handoff, not permission to skip a page.
