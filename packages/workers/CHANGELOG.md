# Changelog

## [Unreleased]

## [0.85.0] - 2026-12-26

- Release a worker while its thread waits for a person's reply. Hold a scheduled run that needs one, because nobody can reply there.

## [0.84.0] - 2026-12-23

- Forward Pi’s native Gemini streams through the worker and coordinator with the existing authorization and usage tracking.

## [0.83.0] - 2026-12-20

- Forward `verifySender` from Google Chat connection config to `GoogleChatApi`.

## [0.82.0] - 2026-12-18

- Add shared cloud coordinator lifecycle, Slack channel/allowlist, loopback VPC proxy, and database/health-probe helpers (`coordinatorDatabaseUrl`, `ensureCoordinatorDatabase`, `checkCoordinatorHealth`, `omitSecrets`, `selectSlackChannels`, `parseSlackUserList`, `filterSlackWorkspaceUsers`, `resolveSlackWorkspaceUsers`, `startLoopbackHostProxy`, `runCloudCoordinator`, and `dispatch-coordinator-health` CLI) to `@dispatch/workers/cloud`.

## [0.80.0] - 2026-12-18

- Recover older Slack timers from the original scheduling call and placement receipts. Check the tool owner and arguments on all three cloud chat transports.
- Avoid repeating Slack and Teams startup messages or Stop acknowledgments after an interrupted send. Check unconfirmed attempts at the destination.
- Unblock outbound Create and Send after a restart when other marked chats can be verified as settled without resuming them.
- Keep held schedules unchanged on ordinary startup and reject manual triggers while held.
- Recheck scheduling and delivery permissions for Slack replies still waiting after a generation ends.
- Let an ordinary outbound worker stop one indexed chat while other chats and sleeping calendar timers stay suspended. Keep Create and Send guarded.
- Hold conflicting Teams or Google Chat reply deliveries left by an older timed check until reconciled.
- Poll the exact open chat without extending its idle lifetime. Require the matching central observation protocol for Send and Stop.
- Report scheduling only for already-open stores on the outbound worker. Pass selected Stop directly to native cancellation after admission checks, without starting the service.
- Check each buffered Slack key against its original inbox task before clearing a handoff. Reject changed retries and require a saved assistant answer for completed input.
- Bind a worker to its assigned chat before recovery and preserve interrupted first opens. Upgrade the coordinator and workers together.
- Verify Teams and Google Chat senders and destinations before resuming queued work, shared answers, delivery retries and native timed checks.
- Recognize exact duplicates of earlier Slack Stops during startup review after a later Stop replaces them.
- Match idle Slack receipts to late replies without lowering the Stop watermark or starting a recovery worker just because a reply arrived out of order.
- Block ambiguous late Slack routing during review. Bind pending Slack and Teams routing decisions to the parsed input. Recover an exact retry after interrupted intake without accepting changed content as a receipt.
- Keep an authorized covering Stop effective even during a pending Slack withdrawal. Reject reserved object keys before admitting bridge input.
- Let embedded cloud hosts receive and save Slack and Teams input during a bounded startup review. Defer execution and queued Stops until the host authorizes the current checkpoint. Refuse ordinary startup after an incomplete review.
- Keep withdrawal separate from the human Stop cutoff and queue late replies during reconciliation. Bridge wrappers must now forward all four coordinator methods, including `withdrawSlackThread`.
- Check native channel receipts before applying a delayed Stop across buffered input. Let a local Slack integration withdraw its own pending creation or continuation without cancelling a different request.
- Recheck buffered channel input and Stops after a lost database reply. Resume committed work without requiring another request or restart.
- Keep an interrupted coordinator write from committing after recovery has read the old state. Wait for uncertain commits before reopening routes, including new reservations.
- Recheck saved schedules after an uncertain write. Retry disconnect cleanup separately from delivery. Do not let a delayed claim check replay a program or block prompt recovery.
- Check durable worker ownership at shutdown even if a worker disconnected before its assignment was recorded. Report incomplete checkpoints on unresolved storage opens or missing schedule and session writes. Refuse to retire mismatched HTTP sessions.
- Let a Slack integration create a conversation only if no input or Stop has already established the thread.
- Let a local Slack integration continue a reviewed idle thread only if its latest input is still current and not stopped. Keep verified input and timed-wake receipts visible across completed progress writes. Reject held work, control commands and previously submitted native keys. Recheck the original and bridge sender grants after restart, including when a new reply overlaps an unfinished continuation.
- Hold Slack, Google Chat and Teams recovery and Slack bridge admissions behind unresolved routing receipts. Preserve pending revisions across edits and process saved Stops before resuming ordinary work.
- Wait for startup to finish before resuming or launching workers. Keep `/health` for liveness and expose `/ready` for startup and Slack availability. Handle CLI shutdown during startup.
- Preserve the first Teams event time on retry, coalesce concurrent webhooks and check the original connection and thread before acknowledging Teams or Google Chat redelivery.
- Acknowledge routed Teams webhooks only after durable handoff. Stop Teams intake and Google Chat pulls on shutdown, finish accepted callbacks before closing storage and keep buffered input for recovery.
- Revalidate saved channel routes and authorize new Stops before recovery. Disconnect unresponsive workers without giving up the ownership check. Install readiness listeners before the socket can open, and bound the TLS socket close to five seconds before worker exit.
- Retry stalled Slack connections and clean up a failed coordinator startup. Cancel Slack reconnects and drain in-flight events, including Stops, before closing coordinator storage. Report timeouts and incomplete worker shutdowns. Verified termination can release storage without settling the interrupted work.
- Track warm launches through the first readiness message. Refill after a confirmed early exit or when a waiting request takes a spare. Ignore duplicate readiness messages and verify shutdown of pending warm and direct launches.

## [0.79.0] - 2026-12-18

- Select conversational progress per Slack thread and keep cold-start status transient on selected routes.

## [0.78.0] - 2026-12-17

- Optionally group metered activity by opaque thread and verified delivery, and check an installation budget before paid gateway and tool requests.

## [0.77.1] - 2026-12-17

- Wait for the worker WebSocket to close before exiting so the coordinator can receive final checkpoint and schedule results over TLS.

## [0.77.0] - 2026-12-17

- Meter configured MCP tools by service, account and payer through the usage outbox. Keep unknown prices pending and isolate conflicting provider receipts.

## [0.76.0] - 2026-12-17

- Optionally queue gateway attribution in coordinator PostgreSQL and deliver links to an IAM-authorized collector. Expose queue and capture status without exposing prompts or trace IDs on the health endpoint.

## [0.74.0] - 2026-12-17

- Reopen idle legacy HTTP chats only with verified native close receipts when launcher history has expired and no workspace checkpoint is required.
- Recover interrupted cloud conversations and scheduled prompts under the same identity. Preserve pending Stop and require evidence of release before reassigning a workspace. Never automatically replay an interrupted program.
- Upgrade the coordinator and workers together. Recovery uses additional PostgreSQL columns. Health returns opaque route identifiers and generic failure details.
- Recover interrupted cloud HTTP conversation creation on an explicit matching retry.
  Hide reservations until native creation is verified, reject origin and source changes,
  and return existing send receipts without activating a worker. Upgrade the coordinator
  and workers together; inconsistent legacy routes require reconciliation.

## [0.73.1] - 2026-12-16

- Scope each Teams worker assignment's `teamsConfig` to its assigned thread, tenant, and agent (`teamsThreadConfig`) in `startCloudCoordinator` and `startCloudWorker` so multi-agent / multi-tenant Teams connections do not fail worker startup on unrelated routes or expose other tenants' routing metadata to isolated workers.

## [0.66.0] - 2026-12-14

- Send an immediate Microsoft Teams warm-up acknowledgement (`"Warming up, give me a moment..."`, configurable via `warmUpMessage`) and periodic typing indicator when a Teams turn triggers a cold worker launch, stopping as soon as the worker connects.

## [0.64.0] - 2026-12-14

- Allow a cloud coordinator to use a rotating database password from AWS Secrets Manager without restarting.

## [0.62.0] - 2026-12-13

- Add typed ECS coordinator configuration and private credential files for hosted applications.

## [0.60.0] - 2026-12-13

- For a pending Slack request, show a startup checkpoint after about a minute. Recovering an already-delivered request stays quiet. Slack status delivery runs independently of worker assignment.

## [0.59.0] - 2026-12-13

- Expose route-scoped Slack thread admission, cancellation receipts and status to local coordinator services.

## [0.56.0] - 2026-12-11

- Add native Microsoft Teams support (`teamsConnections` and `teamsWebhook`) to `@dispatch/workers/cloud` (`startCloudCoordinator` and `startCloudWorker`) backed by `@dispatch/teams`, with Microsoft Bot Framework JWT verification, fast post-Postgres-commit webhook acknowledgement, scoped zero-secret Bot Connector API relay (`sendMessage`, `updateMessage`, `stopMessage`, `deleteMessage`), and durable restart/Stop recovery.

## [0.55.2] - 2026-12-09

- Resume active cloud conversations after a coordinator restart and honor a pending user Stop across recovery.

## [0.55.1] - 2026-12-09

- Route Slack corrections to the agent handling the original message, including edits after a turn finishes.

## [0.53.0] - 2026-12-08

- Expose workspace peer agent `<@USER_ID>` tags in cloud worker Slack channel context so agents can directly `@mention` sibling agents in Slack, and align pre-upgrade thread history initialization with direct peer-agent mentions.

## [0.52.2] - 2026-12-08

- Run the Coordinator's gateway catalog readiness check asynchronously with a 15-second timeout after the `/health` liveness listener opens (starting in `status: "pending"` and emitting `DISPATCH_GATEWAY_READINESS_OK` or `DISPATCH_GATEWAY_READINESS_DEGRADED` on completion) so a stalled gateway cannot block ECS liveness.

## [0.52.0] - 2026-12-08

- Check configured gateway aliases against the Coordinator's visible `/v1/catalog` at startup (non-fatally, keeping `/health` HTTP 200 for liveness) and expose per-agent alias readiness (`gateway`) and recent worker failures (`workerFailures`) in `/health` and `status()`, alongside structured `DISPATCH_GATEWAY_READINESS_DEGRADED` and `DISPATCH_WORKER_FAILURE` logs.
- Report explicit worker assignment errors back to the Coordinator via `assign-failed` before shutdown so logs and `/health` capture the underlying error instead of a generic worker disconnect.

## [0.51.0] - 2026-12-08

- Collect sibling Slack bot user IDs and display names per workspace in `CloudCoordinator` before starting Socket Mode listeners, merging them into each connection's `peerBotUserIds` and `peerBotNames`.
- Persist the latest explicitly addressed Slack thread recipients (`dispatch_cloud.slack_thread_routes`, ordered by Slack message timestamp) and per-connection routing decisions (`dispatch_cloud.slack_events.decision` / `recipients_json`) so multi-bot handoffs, joint addresses, untagged/image-only follow-ups, `message`/`app_mention` deduplication, pre-upgrade threads, and coordinator restarts route cleanly without duplicate or cross-bot admissions.
## [0.50.0] - 2026-12-07

- Add named `workerProfiles` and `agentWorkerProfiles` routing to `@dispatch/workers/cloud` so a single Cloud Coordinator can keep lightweight warm spares for routine agents while launching specialized on-demand ECS task definitions (different CPU/RAM, container image, IAM task role, idle timeout, and warm pool size) for selected root agents.
- Add optional persistent `workspaceSync` (`s3` or `local`) per worker profile with automatic workspace hydration on worker assignment, background checkpointing on turn completion, final checkpoint on clean idle/cancel shutdown, configurable exclusions, and an explicit `sync_workspace` worker tool.

## [0.49.0] - 2026-12-07

- Add Coordinator-proxied Slack file downloads (`GET /slack/files/:fileId`), automatic `.attachments/` staging for inbound `sharedFiles`, and a worker-side `fetch_slack_file` tool so zero-secret cloud workers can inspect images, audio, video, PDFs, and other Slack attachments locally.
- Add ephemeral container package installation (`install_packages` tool + `prepareWorkerPackageEnv` session `PATH` for `apt`/`apk`, `python` via `uv`/`pip`, and `npm`; opt out with `DISPATCH_DISABLE_PACKAGE_INSTALL=1`).

## [0.48.1] - 2026-12-07

- Route Slack file shares through the cloud coordinator to the owning worker with their file references.

## [0.48.0] - 2026-12-07

- Route selected root agents and their delegates directly to the OpenAI Responses API with a Coordinator-owned key.

## [0.47.0] - 2026-12-07

- Add Google Chat transport support (`googleChatConnections`) to `@dispatch/workers/cloud`: Pub/Sub pull ingestion in the Coordinator, per-thread isolated zero-secret workers, thread-scoped Google Chat API relay, stop-card handling, and crash recovery.
- Add Bearer-authenticated inbound HTTP `POST /v1/commands` API (`commandApi`) to `@dispatch/workers/cloud` (`info`, `agents`, `schedules`, `create`, `find`, `send`, `receipt`, `snapshot`, `stop`) backed by `dispatch_cloud.http_chats` and per-conversation isolated workers with transparent idle scale-to-zero and reopen.

## [0.46.2] - 2026-12-07

- Refresh HTTP MCP `headersCommand` and `headerFile` credentials on every request (with automatic single retry and `DISPATCH_MCP_FORCE_REFRESH=1` on HTTP 401, plus connection reset on `McpAuthRequiredError`) in `CloudMcpBridge` (`packages/workers/src/cloud-mcp.ts`).
- Isolate per-run Cloud Coordinator stores for `PromptSchedule` runs with `instance.mode === "new"` and use a stable per-schedule workspace key for `fixed` schedules so recurring scheduled runs never fail with `"The saved agent belongs to a different working directory"` (`packages/workers/src/cloud-coordinator.ts`, `packages/workers/src/cloud-worker.ts`).

## [0.45.2] - 2026-12-06

- Fix Cloud Coordinator `PromptSchedule` runs failing with `"The saved agent belongs to a different working directory"` by removing the stray `service.resume()` call in `handleScheduleAssign` (`packages/workers/src/cloud-worker.ts`).

## [0.45.1] - 2026-12-06

- Honor `missed: "latest"` and `endAt` across Cloud Coordinator restarts and tick delays, and document the ECS Cloud Coordinator + `scheduledAgents` pattern in `packages/workers/README.md`, `packages/runner/docs/schedules.md`, and `docs/architecture.md`.

## [0.45.0] - 2026-12-06

- Add native `AgentSchedule` execution (`PromptSchedule` and `ProgramSchedule`) to `@dispatch/workers/cloud` (`CloudCoordinatorConfig.scheduledAgents`, PostgreSQL `dispatch_cloud.schedules` state, warm-pool/on-demand scheduled worker dispatch, and `/health` schedule reporting).

## [0.43.0] - 2026-12-05

- Add company-neutral ECS Fargate + Central PostgreSQL cloud runtime (`@dispatch/workers/cloud`, `dispatch-coordinator`, `dispatch-cloud-worker`): pure-Postgres Coordinator state (`dispatch_cloud`), multi-connection Slack Socket Mode routing with per-thread isolated workers, optional warm spare pool + unbounded ECS Fargate burst, Coordinator-proxied Inference Gateway models, scoped Slack Web API relay, Coordinator-proxied MCP servers, ephemeral pinned ECDSA TLS, idle scale-to-zero, and provable crash recovery (`ecs:DescribeTasks` `STOPPED` verification before `retireRemoteSession`).

## [0.42.0] - 2026-12-05

- Convert worker hosts to `layout: 2` per-chat stores over Central PostgreSQL with Central artifact storage, fingerprint eviction, and graceful shutdown that closes stores before dropping the WebSocket.

## [0.40.0] - 2026-11-19

- Refuses a chat before anything is saved for it.
- Not converted to the runner's per-chat stores: creating a chat on a worker host fails with a message.

## [0.13.0] - 2026-11-13

- Use Runner's shared message provenance directly instead of scanning native history a second time.

## [0.8.0] - 2026-11-12

- Align shared Pi dependencies with Runner at 1.5.2 for native Fable 5.2 support; existing installations remain pinned.

## [0.7.0] - 2026-11-09

- Port reviewed native chat improvements: installation-scoped routing and read-only catalogs, retained tool traces and UTF-8/image input/recovery through local and central workers; refresh current shadcn Web compositions.

- Prepare public npm metadata and the complete reusable runtime closure with dependency-order archives and a separately authorized publishing path.

- Extract workers as an independently consumable package with Pi 1.5.0 public contracts, emitted exports and the local central-service/worker composition.
