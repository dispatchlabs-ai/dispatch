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
  to interrupted calls. A human Stop cancels the outstanding work. Program schedules
  retain their existing interruption policy.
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

Use `connectSlackThreads` in that service. Keep the same key and original timestamp across retries. A successful admission records a durable input. Inspect `status(thread)` for progress or cancellation. A pending Stop returns HTTP 503 and can be retried. HTTP 409 rejects input covered by a Stop or a superseded Stop. Check the application outcome independently.
