# Workers

Outbound-connected native Runner owners for the [central Backend](../backend/README.md).
The service owns PostgreSQL; the worker owns model/tool execution using the public
RemoteStorage interface. Pi owns scheduling, tasks, retries and recovery. No new
agent loop, global principal queue, launcher or Fleet coordinator.

```sh
DISPATCH_WORKER_CONFIG=/srv/example/worker.json node packages/workers/dist/main.js
```

`WorkerConfig` / `startWorker(config)` are exported for other trusted native hosts.
Configuration: `service` HTTPS origin, `run`, private `tokenFile`, `definitionsRoot`,
persistent `stateRoot`, authorized authored `names` and `host` (`cwd`, gateway and/or
trusted provider modules, optional service policy). A whole native messaging closure
belongs in one run. A run is not a principal; concurrent conversations share native
harness state and independent runs have no app concurrency cap. Production host
workspace/artifacts must persist outside disposable containers. Run only one owner
for a work scope. Fixed-worker supervision belongs to the consumer; for replaceable
EC2 execution use existing [Fleet](../fleet/README.md) and its fencing contracts.

Only explicit create/send/stop opens an owner. Observation/reconnect does not.
Saved definitions and host bindings must match; no implicit migration. Stop
cancels selected owned work, not independently admitted recipient conversations.
Use matching Backend, Runner, worker and Web builds. The internal `observeOpen`
command inspects only already-open stores. It does not keep a settled chat open.
Older peers cannot confirm the new check for Send or Stop. A connected socket
does not prove an old executor stopped. No automatic replacement or resend.

Stop targets one indexed top-level chat. In layout 2, each chat has its own
store. Stop does not reopen other indexed chats or resume the agent's
calendar. Only the selected chat's scheduler may start for cancellation.
On a paused agent base, each reopen mark must identify an indexed root and
each unfinished task must be a calendar sleeping until its next deadline.
Queued or placed agent input, a due or in-progress calendar admission and
unfinished programs still block Stop.

A refusal is not cancellation. Reconcile with the original operator. Do not
clear marks or send a message as a workaround. Owner setup can still require
provider discovery. Kept inputs and queued writes can survive cancellation.

A clean shutdown can leave reopen marks even for finished chats. On a
paused agent, Create checks every mark and Send checks the other chats'
marks. The worker can clear a mark only while it owns both stores and
verifies the indexed chat, saved host binding and root. It checks the whole
chat store for unfinished tasks and queued or placed submissions without
starting the chat. A chat already open on this worker keeps its mark until
normal idle cleanup.

An unresolved mark, unfinished agent task (including a sleeping calendar)
or pending input on **any** paused agent base still blocks Create and Send.
An admitted Send starts the service. It can resume earlier work or start
enabled nonmanual loops before request deduplication.
Check committed admission through Backend's `inputReceipt`, not by sending.
Even with the original ID, retry is execution. Confirm authority for the full
scope and reconcile the original owner and effects first.

See the [small composition example](../../examples/chat/README.md) for an actual
local PostgreSQL/service/worker setup using a synthetic provider. This qualifies
native integration, not external inference, real tools, hosted identity or EC2.

For planned shutdown, stop and confirm each worker exited **before** stopping its
central storage service. Otherwise native close may remain unable to reach its
remote storage; that live process/lock is not a replacement invitation. Wait for
or deliberately terminate only the confirmed old executor, reconcile effects and
retained receipts, then recover. Never remove an active local owner lock.

## Cloud Coordinator (ECS Fargate) and Scheduled Agents

For ECS Fargate deployments with PostgreSQL, `@dispatch/workers/cloud` ships a
singleton `dispatch-coordinator` and disposable zero-secret `dispatch-cloud-worker`
tasks:

- **Coordinator owns state and credentials:** PostgreSQL storage (`dispatch_cloud`),
  Slack Socket Mode connections, model gateway authentication, shared MCP servers,
  and native schedule ticking.
- **Workers stay stateless and credential-free:** Ephemeral tasks connect outbound
  over pinned TLS/WSS, run one thread or scheduled job per assignment, draw from an
  optional `warmPoolSize`, and scale horizontally via `ecs:RunTask` without app-side
  concurrency limits. A warm worker counts as launching until the coordinator
  has its task ID and a matching `ready-pool` message on an open connection.
  An upgrade attempt consumes the one-use token even if the handshake fails.
  Neither a failed handshake nor a disconnect proves the task stopped. To replace
  a failed warm launch with a known task ID, the coordinator requires both
  `stopped: true` and `lastStatus: "STOPPED"` for that exact task. It then
  retries the profile's deficit with backoff. A missing record or timeout
  checking the task leaves the launch pending. Shutdown stops each unoffered
  warm or direct launch by its exact ID, including IDs returned after shutdown
  begins. A worker cannot be offered before its task ID is known.
  Failure to confirm termination makes shutdown incomplete.

  A spare handed directly to a waiting request also triggers a refill. If the
  request's own worker and the refill both arrive, the coordinator disconnects
  the extra idle worker once the pool is full. Refilling never replays a request.
- **Conversation recovery:** During a planned restart, workers close their native stores
  and checkpoint configured workspace storage while the coordinator is connected. A
  replacement resumes the admitted conversation. Pi applies each tool’s replay policy
  to interrupted calls. A human Stop cancels the outstanding work. A stored Stop
  takes priority over recovery, even if no model is available.
  The saved Slack chat must match the original route, visibility and retained
  profile. For a report discussion with an application origin, the coordinator
  checks the original bot's report metadata in that thread. Missing or changed
  evidence holds the route, including any pending Stop, for reconciliation.
- **Proxied Slack attachments:** Inbound Slack files are streamed through the
  Coordinator's authenticated `/slack/files/:fileId` proxy into the worker's
  `.attachments/` directory without exposing Slack tokens to workers. Agents also
  receive a `fetch_slack_file` tool for older or cross-channel file IDs.
- **On-the-fly package installation:** Cloud workers expose an `install_packages`
  tool (`apt`/`apk`, `python` via `uv`/`pip`, and `npm`) backed by a session tool
  root (`DISPATCH_TOOLS_ROOT`, default `/tmp/dispatch-tools`) added to `PATH`.
  System packages work when the worker image runs as root or grants passwordless
  `sudo` for `apt-get`/`apk`; Python and npm installs work unprivileged. Set
  `DISPATCH_DISABLE_PACKAGE_INSTALL=1` to disable it.
- **Named worker profiles & S3 workspace persistence:** Define `workerProfiles`
  and `agentWorkerProfiles` in `CloudCoordinatorConfig` to route selected root
  agents onto dedicated ECS task definitions (different CPU/RAM, container image,
  IAM task role, `warmPoolSize`, and `workerIdleMs`) without changing the default
  warm pool. Add `workspaceSync: { type: "s3", bucket, prefix, exclude }` on a
  profile to automatically hydrate the thread's workspace on worker start,
  checkpoint after idle turns and clean shutdown, and expose a `sync_workspace`
  tool for explicit milestone checkpoints.

For direct OpenAI billing on selected conversations, add `"openai": {"agents": ["assistant"], "apiKeyEnv": "OPENAI_API_KEY"}` to the Coordinator configuration and supply that environment variable on the Coordinator. Use the `openai` model provider in those agent definitions. A delegate uses its root conversation’s route. Other root agents use the configured gateway.

### Check an interrupted first open

Use matched coordinator and worker versions. Channel and HTTP workers accept
one assigned agent and chat. They cannot open a second chat for a peer. A
reopen mark alone cannot authorize creation of a missing conversation.
Keep the original reservation, index and native identity together. Reconcile
missing history or a mismatched route before attempting recovery.

In an isolated installation, interrupt a new channel input after the index
commit but before the first chat write. Interrupt recovery at the same point.
Check that the same key still opens just one chat. Repeat with Stop during
transfer: let the delayed lookup return and check that it causes no turn.
With a previously populated store missing, neither a fresh message nor a Stop
should recreate the conversation. Check the original IDs and destination.

### Recover an interrupted HTTP conversation

For the cloud coordinator's bearer-authenticated `POST /v1/commands`, keep the
original `create` command until it succeeds. For example:

```json
{"command":{"method":"create","agent":"helper","key":"example-report","source":"cli","title":"Report","origin":{"topic":"report"}}}
```

After an uncertain result, retry that command on the same installation. A
reservation is not a conversation: `find` returns `null` and `send`, `receipt`,
`snapshot` and `stop` return 409 until the native index and chat store agree.
Only `create` can finish the reservation. Keep the original title while it is
pending. The agent, key, source and origin (including no origin) stay bound after
creation. A matching retry returns the same public ID and native creation time;
it does not adopt a new origin, rename the chat or submit input.

Interrupt `create` after the native identity write but before the worker
clears the initialization marker in the index. Retry with the same key. Check
that the marker clears before success, the creation time remains unchanged,
and later `create`, `snapshot` and `stop` still work on that conversation.

Use a separate, stable `requestId` for each `send`. Retry with identical input.
An existing native input receipt returns its submission ID without starting a
worker. If an entry exists, changed text or source returns 409. Before placement
there is no entry to compare; the ID identifies only the original submission.
A conflict does not disprove an earlier admission. Check the original receipt.

Upgrade the singleton coordinator and workers together with the same database,
store prefix and Runner namespace. Startup adds a nullable `creating_namespace`
column to `dispatch_cloud.http_chats`. Do not run an older coordinator against
pending reservations. Existing rows never authorize creation. If an older row
lacks matching native history, an identity conflicts or a prior executor cannot
be verified stopped, preserve the binding and reconcile the owner, native
receipts and external effects before recovery. Do not delete rows or switch keys.
See [Postgres ownership](../postgres/README.md) for the storage boundary.

### ECS settings from the environment

`ecsCoordinatorConfig` from `@dispatch/workers/cloud` builds the TLS listener,
gateway, database file reference and worker launcher for `startCloudCoordinator`.
Supply `definitionsRoot`, `databaseUrlFile`, `storeNamespace`, a service tag,
region, public IP policy and gateway. The deployment sets `COORDINATOR_PUBLIC_ORIGIN`,
`ECS_CLUSTER`, `ECS_WORKER_TASK_DEF`, `ECS_WORKER_SUBNETS` and `ECS_WORKER_SECURITY_GROUPS`.
Pass channel grants, worker profiles and scheduled agents in the application.
For a private runtime directory, `await coordinatorSecretFiles(directory)` returns a
writer that atomically replaces named files with owner-only permissions.

### Scheduled agents on ECS

Declare `schedules` once in `agents/<id>/agent.ts` using the standard
[Agent-local schedules](../runner/docs/schedules.md) contract, then list those agent
IDs in `CloudCoordinatorConfig.scheduledAgents`:

```json
{
  "definitionsRoot": "/app",
  "storeNamespace": "example",
  "scheduledAgents": ["curator"],
  "warmPoolSize": 2
}
```

At startup, `dispatch-coordinator` reconciles each schedule against
`dispatch_cloud.schedules` in PostgreSQL:

- First activation starts at the next future occurrence; `endAt` prevents admission
  after expiry.
- Across restarts or deployments, `missed: "latest"` admits only the single most
  recent missed occurrence (never a backlog); `missed: "skip"` advances to the next
  future occurrence.
- Overlapping ticks for the same schedule are skipped while `active_run_key` is live.
- A saved `held` schedule keeps its original deadline, occurrence and owner
  evidence. Restarts and ticks do not advance it. `triggerSchedule` rejects
  it even if there is no active key. Reconcile the original work first.
- Scheduled runs execute on isolated Fargate workers through the same Coordinator
  model/MCP bridge, and live schedule state is reported on `/health`.

Prefer Coordinator-native scheduling whenever an always-on Cloud Coordinator is
already deployed (avoiding duplicate EventBridge/Terraform cron definitions). Use
an external scheduler such as AWS EventBridge Scheduler only for batch-only
deployments that run no always-on Coordinator and must scale completely to zero.

### Review intake before recovery

For a stop-first upgrade with one writer, an embedded host can call
`startReviewedCloudCoordinator(config, { until, readRelease }, signal)` from
`@dispatch/workers/cloud` instead of `startCloudCoordinator`. Use authenticated
Slack Socket Mode and/or Teams webhooks, TLS on the coordinator and unchanged
scheduled definitions. Google Chat pulls and test receivers aren't supported.
Use this entry on **every** replacement requiring review, including the first.
The ordinary CLI does not select this mode.

While startup waits, `/health` reports `startupReview: true` and `/ready` returns
503. Keep liveness separate. Setup, schema updates, route reads, channel writes
and protocol receipts can occur. No worker assignment, native cancellation,
calendar advancement or chat recovery starts. Attach local integrations only
after startup returns. A Stop can be acknowledged before it takes effect.
Check the saved intent, queued Stops, buffered inputs and destination separately.

Set `until` to a future UTC ISO timestamp with milliseconds and `Z`, at most
one hour away. Expiry, abort or exceeding 2,048 parsed candidates or 16 MiB of
serialized candidates fails startup, never releases it. Count redeliveries.
One current cancellation can have 32 later Stops queued per thread. A receipt
failure, ambiguous order or lost receiver can block the boot while intake
continues. Check `DISPATCH_STARTUP_BLOCKED` and reconcile before a new review.

Match `DISPATCH_STARTUP_HELD` on the exact task to its deadline and the boot
marker in storage. Read its private `DISPATCH_STARTUP_REVIEW` checkpoint.
Independently check executor termination, bindings, all saved schedules and
occurrences, unresolved handoffs, inputs, Stops and effects through that point.
Account for delivery gaps outside the receiver. A new Slack envelope or Teams
POST invalidates the checkpoint before processing. The host's `readRelease`
takes an abort signal and returns a promise of the independently authorized
checkpoint for this exact owner, or `undefined`. Use a trusted, bounded read;
never derive a grant from the log alone. The coordinator checks about every
five seconds. Only a matching current grant with settled receivers, the same
boot marker and no pending handoffs can release work. Verify
`DISPATCH_STARTUP_RELEASED`, readiness and the resulting work separately.

Startup adds `dispatch_cloud.startup_review`, `threads.queued_stops` and
`slack_events.handoff_digest`. For new Slack and Teams claims a fingerprint
binds the original parsed message or Stop, including the sender and route.
Interrupt between saving the claim and saving the thread; retry that exact
revision during a fresh review. Verify the original is saved once. Repeat
with changed text, recipient or sender: the hold must remain. Pending edits
retain separate fingerprints. For older claims without a fingerprint, check
against the original saved input. If neither exists, reconcile the missing
provider receipt independently; a retry alone cannot release review.

After a later Slack Stop replaces the first, retry the first Stop twice in
review. Check that its pending handoff completes once and the exact duplicate
is acknowledged without another cancellation. A cutoff alone is not proof.

During review a later Slack address cannot authorize an earlier untagged
reply or Stop. Check by delaying a reply until another bot is addressed.
Verify the original recipient on an exact pending retry; with no prior
decision the ambiguous first arrival must block release. Reconcile the
missing event as well as any saved claims before another boot.

An incomplete review vetoes ordinary startup on compatible versions. A fresh
review replaces the marker, not any earlier obligation. Check marker removal
after release. It is neither a lock nor authorization. Don't downgrade across
these records, clear them manually or start a second writer on timeout.

### Recovering interrupted work

For manual verification before a change, see [Recovery drills](#recovery-drills).

Upgrade coordinator and workers together. Stop intake and checkpoint the old
owner first. Capture active schedule keys, cancellation requests and uncertain
external effects before upgrading or rolling back. Older releases may cancel a
running schedule at shutdown. An older coordinator cannot enforce the new
ownership and pending Stop records. Reconcile them before downgrading.
Capture a consistent recovery point and check native document compatibility
before upgrading. After a newer Pi version has written to the store, an older
reader may not be able to open it. Use a compatible recovery image. Restoring
a previous snapshot also requires reconciliation of subsequent work and effects.

The coordinator retries interrupted assignment and launch failures with backoff.
A replacement needs a clean release from the assigned worker or launcher proof
that the prior executor stopped. A missing task or elapsed timeout isn't proof.
Keep the original storage and workspace identity, including when restoring the
service after an outage. Check the executor and effect receipts before resolving
an unknown owner. Don't delete a session or replay input to clear an error.

Older coordinators could leave a task ID on an idle HTTP chat after shutdown.
Without workspace sync, the coordinator can reopen that chat when both the
index and chat store have matching close receipts for that exact worker and
task. Pending work, an open session or a missing receipt blocks this upgrade
path. New sessions use the explicit release handshake.

A worker that misses a heartbeat or RPC deadline is disconnected. This does
not prove that its last operation failed. After a timeout, check the original
request ID and destination before retrying. A pending Stop survives the handoff
and runs before native work resumes.

`GET /health` checks liveness, including startup. On the same listener,
`GET /ready` returns 503 until setup finishes or while a Slack receiver is
unavailable. Check `ready` and `slackStates` in the response, not just the
configured connection list. Gateway readiness is reported separately.

The coordinator waits for all initial Slack greetings, transport setup,
schedule registration and recovery reads before launching any worker.
An embedded host can pass a startup `AbortSignal` as the second argument to
`startCloudCoordinator`. Aborting seals intake and cancels Slack reconnects
without waiting for setup. Startup rejects after cleanup; a database query
or other operation that cannot be cancelled can delay that rejection. Once
startup returns, use `close()` instead.

Slack retries transient failures with backoff. The coordinator starts closing
stalled handshakes after 15 seconds. A permanent authorization failure or a
minute without an initial greeting on a connection fails startup and drains
the partial coordinator. Check failed connections and credentials before
restarting. On shutdown it cancels reconnects and stops accepting socket events. It allows up
to ten seconds for in-flight receipts before disconnecting and suspending
workers. A saved Stop can still require native cancellation. Input buffered
during shutdown keeps its original key for recovery. New envelopes after the
cutoff get no acknowledgment; don't assume Slack will redeliver them.

Concurrent Teams retries share the original handoff result. A successful
receipt for routed Teams or Google Chat input means the coordinator saved
it or an existing thread decision covered it, not that a worker finished.
For an uncertain inbound handoff, reconcile the original event first.
Any redelivery must use the same event, connection and thread.
A conflicting route gets no success receipt. Don't assume the provider
will redeliver a pending event.

Shutdown also stops the Teams listener and Google Chat pulls. The coordinator
waits for accepted webhook handlers and polling before closing storage, even
if the webhook client disconnects. It finishes batches received before the
cutoff, including Stops, and leaves later pulls unacknowledged. Ordinary
input stays buffered for recovery instead of going to a draining worker.
New commands and worker upgrades are refused. Assigned workers retain access
to the model and file proxies until their shutdown handshake.

The coordinator joins accepted Slack callbacks before closing storage.
If an assigned worker fails to release or shutdown takes more than 25 seconds,
`close()` rejects and the CLI exits with an error. A verified task exit can
free storage without proving that the worker checkpoint succeeded. The original
input or schedule key remains the reference for recovery. After a timeout in
an embedded host, call `close()` again to join the same cleanup. Don't start
another owner on timeout. Check outstanding requests, delivery and release
receipts before recovery.

For a scheduled prompt, recovery uses the stored occurrence key, not the current
clock. A changed definition cannot start a replacement for an earlier occurrence.
Legacy active prompts require a native admission receipt. Held work stays held.
An interrupted program might already have changed external state. It is not
run again automatically. Verify its result before deciding whether to retry.
Programs must stay in their process group. After a hard crash, a launcher must
prove the whole process tree stopped before the workspace can be used again.
ECS confirms this for the exact stopped task. A local worker exit alone leaves
an interrupted program held for review.

Channel recovery checks the current route, sender and agent before assigning a
worker. Keep each connection ID bound to its original account and bot, with
the same store namespace and worker profile. Not all historical inputs identify
the original receiving bot. Never reuse a connection ID for another principal.
When authorization has changed, reconcile the saved ownership and pending Stops
before enabling the route again. A revoked route cannot deliver a Stop receipt.

For Teams and Google Chat, check the senders of all queued inputs, steers
and pending replies, including steers that share one answer. A timed check
also needs the original scheduling input and the actual reply destination.
Teams delivery must match the assigned tenant, conversation, bot and service
URL, including the saved route for background replies. If a grant changed or
older records cannot establish that chain, keep the thread suspended for
reconciliation. A newer authorized reply cannot release it.

Cloud startup messages and Stop acknowledgments for Teams and Slack are
best effort. A new admission can reserve one notice of each kind in
`dispatch_cloud.channel_notices`. A delivery attempt consumes that reservation
before posting. A crash can suppress an unsent notice. On upgrade, already
buffered requests and saved Stops without reservations do not create notices.
Typing and transient status may still refresh. Keep the records across restarts.
Compare any attempt without a receipt with the original thread. Do not reset
an attempt or infer cancellation from a message. Verify the native cutoff,
remaining input, open activities and worker release separately.

Interrupt a cold launch after the provider accepts the warm-up but before
returning a receipt. Restart with the same buffer and check that the worker
can still recover without another warm-up. Interrupt a Stop after the edit
falls back to a new message. Check the original cancellation, a single
acknowledgment attempt and independent later input, including a queued Stop.

A pending Slack, Teams or Google Chat handoff can be a Stop even without a
saved cancellation. The coordinator holds ordinary assignment and delivery
for that connection and thread. It still processes saved Stops.
The local Slack bridge returns HTTP 503
for status and ordinary admission while held, including continuation where
supported. Check the original request before retrying. Later messages
can be buffered but cannot lift the hold. Check that a pending Stop blocks
startup and retries on each channel, then redeliver the exact original. Verify
cancellation before any newer buffered input and no duplicate delivery.
To check delayed cancellation, deliver a newer reply while a worker is
active and interrupt the routing write that clears its buffer. Deliver an
older Stop before retry. Check the native inbox and the actual newer answer,
not just an empty buffer. Repeat with a new reply not yet received by the
worker: the Stop must still cover earlier work before the new reply runs.
A Teams retry uses the first recorded event time. If the original legacy
order is unknown or a pending Stop predates already delivered input without
proof of cancellation, reconcile the affected thread before resuming. Check a
timestamp-less Stop with a failed receipt followed by another Stop and new
input. Retrying the first event must not cancel the new work. Send an ordinary
message and a Stop with the same activity ID concurrently. Only the first
kind may receive a successful receipt, even while its write is pending.
Only a matching Slack delivery for the original thread, message, revision and
recipient can finish the handoff under current permissions. An edit preserves
an unresolved earlier revision as a separate pending receipt.

Use one coordinator writer. Before upgrading, reconcile outstanding handoffs,
input order, sender and bot identities, cancellations and actual effects. Do
not clear pending flags or replay reconstructed messages. A missing event,
an overwritten revision, a historical default or an ACK cannot prove what
ran. If delivery is missing or ordering is uncertain, keep the affected work
suspended for reconciliation. This check neither captures events before the
routing write nor suspends workers already running. Older coordinators do
not enforce it; do not downgrade with outstanding handoffs.

Health reports counts and categories, not caller-provided keys, raw assignment
errors or historical schedule error text. Worker failure route identifiers are
opaque within each coordinator lifetime.

### Managed PostgreSQL passwords

For a rotating password set `database.passwordSecretArn` to the full AWS Secrets
Manager ARN. Provide a password-free PostgreSQL URL with the login name and
`database.caFile` for verified TLS. Give the coordinator task role
`secretsmanager:GetSecretValue` for that secret only. Workers need no grant.
The current JSON secret must contain the matching `username` and a `password`.
The coordinator caches the password in memory for up to 15 minutes and reloads
on demand after a rejected login. Existing sessions stay open. Remove any
rotation-triggered restart after verifying a fresh connection across rotation.

## Review cloud sessions on AWS

The [cloud-web module](https://github.com/dispatchlabs-ai/terraform-aws-dispatch/tree/main/modules/cloud-web) adds a read-only Dispatch Web service to an existing Cloud Coordinator on ECS Fargate. It reuses the HTTPS listener and reads the coordinator’s PostgreSQL database with a separate login. Google Workspace sign-in and an email allowlist control access. Each viewer can read the entire installation.

1. Copy the [example configuration](https://github.com/dispatchlabs-ai/terraform-aws-dispatch/blob/main/examples/cloud-web/main.tf) into your infrastructure repository. Pin the module and its image builder to the same reviewed commit.
2. Follow the module guide to configure the hostname, Workspace app and database reader.
3. Build the Web image from your agent application and deploy it by digest. The builder picks up agent avatars and schedules automatically. Rebuild the image when those definitions change.

## Package distribution

The reusable runtime closure is prepared for public npm publication; this source
change is not a registry release. For dependency-order builds, reviewed archives,
external consumers and publishing, follow the
[package release path](https://github.com/dispatchlabs-ai/dispatch/blob/main/scripts/README.md).

## Local Slack thread handoff

Use `openSlackThreadBridge` from `@dispatch/workers/threads` for one trusted integration and a fixed connection, workspace, channel and agent. Attach the running coordinator and give only the local service the returned origin and token. Seal the bridge and drain calls, including disconnected clients, before closing the coordinator.

When upgrading a wrapper around `attachCoordinator`, add `withdrawSlackThread`
alongside `admitSlackThread`, `requestSlackStop` and `slackThreadStatus`. Forward
all arguments, including the fourth admission argument (condition) and the sixth
status argument (receipt). Dropping the condition admits unreviewed work.
`close()` closes the HTTP server. Track accepted operations to settlement even
when the client disconnects before its handler returns.

The Cloud coordinator and worker honor the same [Slack conversational progress](../slack/README.md) channel selection. This retains live startup status without posting a workspace message. The selected worker uses that interval only for the assigned Slack thread.

Use `connectSlackThreads` in that service. Keep the same key and original timestamp across retries. A successful admission records a durable input. Inspect `status(thread)` for progress or cancellation. A pending Stop returns HTTP 503 and can be retried. HTTP 409 rejects input covered by a Stop or a superseded Stop. Check the application outcome independently.

To open a new conversation for a Slack root, use `createThread(input)` with the
root timestamp and `threaded: false`. This checks for an absent thread under the
same lock as incoming messages and Stops. A pending handoff returns HTTP 503.
If another input won the race or a prior attempt succeeded, creation returns
HTTP 409. Inspect the saved key and original delivery. Do not fall back to
`admitThread`, which also accepts new input on an existing thread.

When your integration has verified unfinished work on an idle thread, pass the reviewed
`{ key, latest, interruption }` from `status(thread, { receipt: true })` to `continueThread(input, checkpoint)`.
Do not continue if active, cancelling, stopped or `pending` (unsettled or no matching receipt).
`latest` is the external timestamp high water for Stop ordering. `key` identifies the
input to verify against native history. A late first delivery can change `key`
without advancing `latest`. Use the pair together, not the timestamp alone.
An optional `interruption` identifies the latest unanswered model failure. A new failure
has a distinct submission ID even if the external work has not changed. A completed
`report_progress` write does not replace the input receipt. After a detached
`wait_until` wake, use the wake's interruption, not the earlier Slack input ID.
Held input or an unrelated submission blocks continuation. Runtime continuations
preserve the external high water, so a delayed Stop
or user reply still takes precedence. They do not report progress to Slack.

Upgrade coordinator and workers together. The coordinator adds nullable
`threads.slack_tail` for a different last admission. Reconcile older mismatched
receipts before upgrade; the coordinator does not infer a checkpoint from an
unrelated native submission. Do not downgrade across split identities.
To verify, finish a delayed reply, restart and check its key with the original
high water. Retry an earlier input: no new native turn or changed checkpoint.
Check a superseded Stop and a covering Stop separately.

Before clearing a Slack buffer, the coordinator verifies each admission or
its superseding edit against the native inbox. To check a lost admission,
keep the prior cursor intact but interrupt the next input before the inbox
write. Neither that cursor nor an acknowledgment is a receipt for the new
key. Verify the original input recovers once without a client retry. Repeat
with a continuation at the same timestamp. A changed retry of a cancelled
key must not move the Stop cutoff. A completed input missing its answer
must not authorize continuation or withdrawal.

In an isolated chat, Stop leaves a verified self-message explicitly queued
with `onAbort: "keep"` in place. It does not restart the chat. Check the
original submission ID after Stop and after restarting: only a later input
can release the held message. A queued message is not a settled receipt or
permission for an automatic continuation. Never clear an unverified queue.

The coordinator retains the original sender across runtime wakes. It checks both
that sender and the bridge sender on recovery, even if another user replies before
the wake finishes. The grant pair is saved in `threads.wake_senders`, separately from the latest message, until
confirmed settlement at idle or a completed Stop. Do not downgrade a coordinator
while continuations are outstanding: older versions do not enforce these grants.
To verify, interrupt a second wake after a new reply is admitted, remove each grant
separately and restart. Neither restart should activate work. Restore the grants and
check the interrupted input and the new reply for one completion each.

If an integration loses authority while a conditional request is in flight,
use `withdrawThread(input, checkpoint)` with the same request key, root,
sender and original checkpoint (omit the checkpoint for creation). This
fences a delayed request without opening the thread or stopping unrelated
input. Withdrawal does not advance the human Stop cutoff or post a Stop reply.
An exclusive continuation is withdrawn by a matching worker on a suspended
service. Adapter receipt and chat placement do not transfer ownership of a
previous request or its open question. A different message admitted before
withdrawal, even with an older timestamp, ends the right to cancel. A later
message waits behind the withdrawal and retains its own timestamp. Withdrawal cannot undo completed effects.
Keep the reservation until a matching receipt. If the response is lost,
repeat the identical withdrawal to read its receipt, not to widen its scope.
On a conflict, inspect the original request, current thread and any pending handoff. Do not substitute
a wider Stop, reuse a withdrawn key or downgrade across outstanding requests.

To verify, interrupt a continuation between inbox receipt and chat transfer,
on both sides of the coordinator’s buffer clear. Withdraw it, lose the reply,
restart and repeat the same withdrawal. Check the original question, cutoff
and receipt. Deliver a lower-timestamp human reply during and after withdrawal:
each distinct reply must run once without reactivating the withdrawn input.
Also interrupt a wake with an owned child still running. Issue a later human
Stop while withdrawal is pending. Verify the Stop is stored independently,
cancels the conversation even if exclusive withdrawal cannot complete,
and advances the cutoff once. Confirm the exact withdrawal receipt only
after cancellation and check that replies newer than the Stop survive.

Use the Stop endpoint for cancellation. Admission and continuation reject exact
`stop`, `/stop` and `cancel` commands (case insensitive, including a trailing `.` or `!`).
Verify this returns HTTP 400 without a new input, cancellation or Slack post. Check
that a real Stop still cancels work and an ordinary continuation still reaches the thread.

Use a distinct stable key and `threaded: true`. Prefix keys with your integration name.
Keys inherited from `Object.prototype` (for example `toString` or `__proto__`) are rejected before admission.
Omit `timestamp` or supply a valid
Slack timestamp; admission keeps the original one. The coordinator checks
that the same route is still idle and the reviewed input is still current and not stopped.
HTTP 409 means recheck, never fall back to ordinary admission. On a lost response, inspect
the original key before retrying against the same checkpoint. This check does not grant
authority to resume, retry side effects or treat an idle thread as unfinished.

## Optional cloud gateway usage

Upgrade coordinator and worker packages together. An operator with a private
collector can add this block to the coordinator configuration. Existing
installations need no change. For ECS, the equivalent settings are
`DISPATCH_USAGE_INSTALLATION`, `DISPATCH_USAGE_ACCOUNT` and
`DISPATCH_USAGE_COLLECTOR_ARN`. Omit the ARN to leave collection off.

```json
{
  "usage": {
    "installation": "example",
    "account": "example-pool",
    "collectorArn": "arn:aws:lambda:us-east-1:123456789012:function:example-collector"
  }
}
```

Grant only the coordinator role permission to invoke the matching collector.
The function must verify its installation and accept synchronous JSON with
`v: 1`, `installation` and `events`. Each event has `kind: "link"`, source
`gateway`, the configured account, start time `at` in Unix milliseconds,
the gateway response ID `root`, assigned `agent`, and hex `trace` and `span`.
Workers may also supply `executor`, `run` and `work`. These labels grant no
access. The coordinator sends only W3C trace context on the gateway hop.
The collector receives no prompts, tool arguments, transcripts or prices.

The gateway's parent request ID (or request ID for a single attempt) links
each independently metered receipt. Never sum parent rollups with receipts.
A work reference follows the native run's first entry across retries. New
delegates and reviews inherit it, with separate execution runs. A thread
can have many work references. Delivery boundaries belong to the application.
Calls without native context can still identify the assigned agent. Catalog
reads and direct provider requests bypass this collector.

After upgrading the collector, set `DISPATCH_USAGE_ACTIVITY=true` to include
the assignment kind and a scoped thread hash. When native context is missing,
an assignment hash is labeled as a fallback. Verified Slack file shares
produce a separate `direct` link with account `dispatch-artifacts` and the
originating work reference as `delivery`. Group costs once per turn even if
the turn delivered multiple files. No file name, contents or URL are sent.

Leave `DISPATCH_USAGE_ADMISSION_ARN` unset for alert-only budgets. To enforce
limits, grant the coordinator invoke access to a same-region guard and set
the ARN. The guard receives `v: 1`, installation, agent, route (service and
account joined by a colon) and an opaque reservation ID. It must reply with
boolean `allowed` and `held` fields. A denied or unavailable guard blocks
the gateway call or metered tool before dispatch. Customer-paid tools bypass
the guard. Direct provider routing is incompatible with admission. Reconcile
unresolved reservations against provider evidence before releasing funds.

The coordinator creates `dispatch_cloud.usage_outbox` in its existing database.
It queues each outbound request before sending and adds the gateway response
ID at headers. A lost response leaves an unresolved local row. Investigate
these without repeating inference or matching by time. An authentication
refresh occurs before admission. The collector must deduplicate exact
redeliveries and return counts such as `{"accepted":2,"duplicate":1}` totaling
the submitted batch. A failed or uncertain acknowledgment leaves the batch
queued for replay. Drain the queue before changing installation, account,
namespace, gateway origin or collector, since these isolate pending links.

Use the coordinator's `usage` health field to monitor pending and unresolved
rows. Delivered, missing-work, capture-error and delivery-error counters
cover the running coordinator process. Stopping collection leaves queued
records in PostgreSQL. Restore the same settings to resume delivery.

### Paid tools and customer accounts

Use the same coordinator collector for optional MCP receipts. Configure
`usage` under the server that holds the credential, keyed by the advertised
tool name. This example shows two independent Exa connections. The coordinator
expands the environment references. Keep the key values outside the file.

```json
{
  "mcpServers": {
    "sharedSearch": {
      "command": "node",
      "args": ["node_modules/@dispatch/mcp/dist/exa.js"],
      "env": { "EXA_API_KEY": "${SHARED_SEARCH_KEY}" },
      "usage": {
        "web_search_exa": { "service": "exa", "account": "shared", "payer": "dispatch", "basis": "api" },
        "web_fetch_exa": { "service": "exa", "account": "shared", "payer": "dispatch", "basis": "api" }
      }
    },
    "customerSearch": {
      "command": "node",
      "args": ["node_modules/@dispatch/mcp/dist/exa.js"],
      "env": { "EXA_API_KEY": "${CUSTOMER_SEARCH_KEY}" },
      "tools": ["web_search_exa"],
      "usage": {
        "web_search_exa": { "service": "exa", "account": "customer-search", "payer": "customer", "basis": "api" }
      }
    }
  }
}
```

Grant the agent only the server it should use. Keep the customer connection
independent so a missing customer key cannot fall back to a shared account.
Choose a stable, opaque label per provider account and keep it when rotating
keys for that account. Update the binding when changing accounts. The host
cannot infer who owns a key. The coordinator rejects conflicting payer
assignments for one service and account. Omitted payer or basis is `unknown`.
Keep customer-paid and unknown usage separate from Dispatch expense.
A receipt records provider usage and does not authorize an invoice.

For a Node media server using `@dispatch/mcp/stdio`, add the following to
its existing server entry, using the actual tool names and accounts.

```json
{
  "usage": {
    "synthesize_narration": { "service": "elevenlabs", "account": "speech", "payer": "dispatch" },
    "score_picture": { "service": "elevenlabs", "account": "music", "payer": "customer" }
  }
}
```

A metered tool can make multiple requests to its configured service. The
coordinator stamps the assigned owner, work, execution, service account and
payer. Only trusted adapters should supply provider evidence. Use separate
tool bindings for different credentials or services. MCP metadata is removed
before the worker receives the result. No tool arguments or output are used
as receipt fields. Shell commands, arbitrary HTTP calls and unconfigured
tools are outside this path. See the [adapter guide](../mcp/README.md#provider-usage).

The collector must accept `kind: "receipt"` events and deduplicate by
installation, source, account and request ID. Exa and ElevenLabs have their
own sources. Other services use `direct` with `service:account` as the account.
Prices are integer USD micros. Unknown prices stay null. A missing provider
ID produces an unpriced local reference. A disconnected MCP call or absent
adapter evidence leaves an unresolved row. A collector reporting `conflict`
must durably quarantine that event. The coordinator counts it separately
in health and continues delivering other records.

## Recovery drills

Use an isolated database, disposable workers, synthetic channels and a local
gateway. Record original input, ownership, Stop and delivery receipts. Check
what reached the destination, not just the last worker status. See
[Recovering interrupted work](#recovering-interrupted-work) for operating limits.

### Worker and database shutdown

Interrupt an assigned prompt and reject its final
storage close. Check that shutdown reports failure, retains the original key
and does not launch a replacement. A missing task must keep the owner fenced.
Repeat with a successful close and check the original answer after restart
without submitting another input.

Delay a schedule or HTTP owner write until the worker has released and
its connection has closed. Let the write commit before the deadline.
Check that the exact owner is cleared, or that shutdown fails if cleanup
cannot be saved. Try both a database error and a write that changes no
rows. For an unsuccessful HTTP close, also try a mismatched
storage registration. The coordinator must not retire that session or
stop another task. Also test a disconnect immediately before shutdown with
an owner write still pending. Reject the first native storage open after
the coordinator has registered it. An unsuccessful open must not count
as a clean checkpoint, even if the worker never obtained a store handle.
Drop the worker during its final storage close. Start shutdown after the
route callback finishes but before the write returns. Expect incomplete
shutdown even if that write succeeds.

Lose the acknowledgment after a schedule owner write commits. Shut down
before the first retry. Check the saved owner, not the cached schedule.
Then try a failed owner write and a failed first lookup on disconnect.
After the database recovers, verify that the original work can continue
and the unsuccessful assignment no longer blocks a clean shutdown.
Repeat with an HTTP snapshot. Close the replacement cleanly and stop the
coordinator before the first worker's cleanup retry. Verify that the first
task stopped, neither owner ID remains and no storage sessions are open.
Shutdown should succeed only if the first worker never received an
assignment or released it. A lost reply to a committed owner write must
still trigger reconciliation.

Block an HTTP or schedule owner write before it can lock its row. For
example, hold a table SHARE lock and confirm the pending writer is waiting
for RowExclusiveLock. Drop only the client side of the connection. Let
disconnect cleanup read the old state, then stop the coordinator. Release
the table lock and verify the late statement cannot commit a dead owner.
Repeat with the first cleanup read cancelled. Then drop the reply to COMMIT
instead: recovery must see the committed pair or stay fenced. Verify the
original route can open after a clean shutdown. Also try a first insert
and an open native session with no matching schedule registration.
Check the latter before cutoff and when an unassigned worker releases during
shutdown. Neither path should treat that release as ownership of the session.

### Admission and calendar claims

Lose the COMMIT reply to a bridge create, an idle continuation and an active
Stop. Without another request or restart, check the saved key reaches a worker
once or the cancellation settles. Abort before COMMIT instead: no new input
should run. Repeat with a newer reply and a pending provider handoff. An
unresolved event still needs the original provider revision, not a retry of
the buffered input.

Fail a calendar claim before commit and fail its first lookup so the next
tick can claim the same key. Interrupt the worker after its first effect
and fail the write of its final status.
Check that a program's first effect happens only once and a prompt can
still recover. Repeat with the delayed lookup queued behind the tick.
Finally, lose the reply to a committed claim with no intervening launch.
That occurrence should start once.

### Connection lifecycle

Delay a Slack Stop in storage and recycle the socket.
Close the coordinator during a retry delay, while opening the connection and
before Slack sends its greeting. Check the saved Stop, a single cancellation
and no receiver after shutdown. Without shutdown, verify that the socket
reconnects and the next eligible input arrives once. Drop a connection just
as Slack greets it and delay TCP close. Verify the old receiver retires before
its replacement starts. Fail a second connection during startup and check that
transient failure recovers, invalid credentials release the first connection
and all listener ports can be rebound. Delay the last recovery read, send
input on the first connection, then interrupt startup. Verify liveness but
not readiness, no launched workers and recovery of the original saved key on
the next start. Repeat with a second connection losing authorization. Keep
the read blocked past the retry delay and check for new socket attempts.
While serving, delay a file request until shutdown begins and verify that
the assigned worker can fetch it on a new connection before release.

### Slack delivery permissions

For Slack, interrupt a timed check with a second sender, then interrupt
again after the final answer is saved but before delivery. Remove either
sender's grant before restart. Check that neither a generation nor a post
starts. Restore the original grants and verify the pending answer arrives
once without new inference. Repeat with an authorized Stop pending. The
pending delivery should be cancelled instead. Reconcile older output tasks
that lack attribution before releasing a suspended thread.

For an older Slack timer without saved inputs, recovery uses the exact
`wait_until` call, its active tool or completed result and all native inputs
placed by that call, including earlier steers. Their grants must still hold.
Check a foreground wait and a detached wait whose original inputs already
answered. Withhold the first sender's grant while keeping the latest one.
The timer must not run. Restore the original grant and check the same timer
and its actual reply. A changed call, incomplete list or conflicting result
must not authorize execution.

### Shared answers

Interrupt a timed check with a second message. Confirm that both inputs
settle on the same answer and the channel delivers it once. Repeat with
delivery unavailable until after restart. Check that a separate answer
from a later check still reaches its original thread. If an older writer
queued both a timed reply and a channel reply for one answer, verify the
hold with either or both pending. Inspect both original delivery records
and the destination before resuming. A verified Stop cancels pending work;
it does not retract a delivered message.

### Worker launch and outage

Interrupt a prompt during retry, close and restart the coordinator, then restore
the gateway. Compare the original occurrence, request, submission and final
receipt. Check the actual destination for one result. Repeat with Stop during
an outage and verify no inference on restart. Interrupt a program after recording
an effect; confirm the effect is not repeated. Leave one launcher state unknown
and verify no replacement starts until the old owner is fenced. Use the real
worker CLI over TLS for a clean close, a cancellation and a successful program.
With slow package setup, check for a single readiness message on both cold and
warm workers. Try a disconnect during startup and verify it cannot create a second
owner. Delay the launch response across shutdown, disconnect before readiness
and check for exactly one stop of that task, proof of exit and no refill.
Repeat when a spare takes the request before the direct launch connects.
Verify a missing ID or an invalid stop result prevents a successful drain.
Verify the coordinator received the release and final result before exit; a
zero exit status alone is not evidence. Repeat with a suspended worker mid-RPC,
a failed stream checkpoint and a revoked channel. Check the original response
and confirm no new admission, unauthorized delivery or second effect.
