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
Saved definitions and host bindings must match; no implicit migration. Under native
ownership, send/stop reject unrelated paused work before enabling scheduling. Stop
cancels selected owned work, not independently admitted recipient conversations.
Native request IDs survive uncertain delivery; retry commands deliberately, never
on transport reconnect. Unknown owners/uncertain reservations are not replaced.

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
  concurrency limits.
- **Conversation recovery:** During a planned restart, workers close their native stores
  and checkpoint configured workspace storage while the coordinator is connected. A
  replacement resumes the admitted conversation. Pi applies each tool’s replay policy
  to interrupted calls. A human Stop cancels the outstanding work. A stored Stop
  takes priority over recovery, even if no model is available.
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
- Scheduled runs execute on isolated Fargate workers through the same Coordinator
  model/MCP bridge, and live schedule state is reported on `/health`.

Prefer Coordinator-native scheduling whenever an always-on Cloud Coordinator is
already deployed (avoiding duplicate EventBridge/Terraform cron definitions). Use
an external scheduler such as AWS EventBridge Scheduler only for batch-only
deployments that run no always-on Coordinator and must scale completely to zero.

### Recovering interrupted work

Upgrade coordinator and workers together. Stop intake and checkpoint the old
owner first. Capture active schedule keys, cancellation requests and uncertain
external effects before upgrading or rolling back. Older releases may cancel a
running schedule at shutdown. An older coordinator cannot enforce the new
ownership and pending Stop records. Reconcile them before downgrading.

The coordinator retries interrupted assignment and launch failures with backoff.
A replacement needs a clean release from the assigned worker or launcher proof
that the prior executor stopped. A missing task or elapsed timeout isn't proof.
Keep the original storage and workspace identity, including when restoring the
service after an outage. Check the executor and effect receipts before resolving
an unknown owner. Don't delete a session or replay input to clear an error.

Older coordinators could leave a task ID on an idle HTTP chat after shutdown.
Without workspace sync, the coordinator can reopen that chat when both the
index and chat store have matching close receipts for that exact worker and
task. Pending work, an open session or a missing receipt blocks this upgrade path. New sessions
use the explicit release handshake.

For a scheduled prompt, recovery uses the stored occurrence key, not the current
clock. A changed definition cannot start a replacement for an earlier occurrence.
Legacy active prompts require a native admission receipt. Held work stays held.
An interrupted program might already have changed external state. It is not
run again automatically. Verify its result before deciding whether to retry.
Programs must stay in their process group. After a hard crash, a launcher must
prove the whole process tree stopped before the workspace can be used again.
ECS confirms this for the exact stopped task. A local worker exit alone leaves
an interrupted program held for review.

Health reports counts and categories, not caller-provided keys, raw assignment
errors or historical schedule error text. Worker failure route identifiers are
opaque within each coordinator lifetime.

To check recovery in isolation, use a private database and a synthetic gateway.
Interrupt a prompt during retry, close and restart the coordinator, then restore
the gateway. Compare the original occurrence, request, submission and final
receipt. Check the actual destination for one result. Repeat with Stop during
an outage and verify no inference on restart. Interrupt a program after recording
an effect; confirm the effect is not repeated. Leave one launcher state unknown
and verify no replacement starts until the old owner is fenced.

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

Use `openSlackThreadBridge` from `@dispatch/workers/threads` for one trusted integration and a fixed connection, workspace, channel and agent. Attach the running coordinator and give only the local service the returned origin and token. Close the bridge on shutdown.

The Cloud coordinator and worker honor the same [Slack conversational progress](../slack/README.md) channel selection. This retains live startup status without posting a workspace message. The selected worker uses that interval only for the assigned Slack thread.

Use `connectSlackThreads` in that service. Keep the same key and original timestamp across retries. A successful admission records a durable input. Inspect `status(thread)` for progress or cancellation. A pending Stop returns HTTP 503 and can be retried. HTTP 409 rejects input covered by a Stop or a superseded Stop. Check the application outcome independently.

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
