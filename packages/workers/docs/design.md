# Cloud Coordinator Split Plan

Status: draft plan for behavior-preserving extraction of `packages/workers/src/cloud-coordinator.ts` (5,199 lines).
Nothing here changes runtime behavior or external wire contracts.

## Goal

Split `cloud-coordinator.ts` **by concept** (not line count) into focused sibling modules inside `packages/workers/src/`
so agents and reviewers can reason about one responsibility at a time.

## Shared Mutable State Ownership (the hard part)

Today `openCoordinator` (lines 520 to end) holds nested functions closing over shared mutable state.
Before extracting a slice, its state moves into an explicit **owner object** passed as a parameter (never module globals):

| State in `openCoordinator` today | Owner after split | Who reads/calls it |
| --- | --- | --- |
| `pendingTokens`, `workersById`, `workersByToken`, `threadWorkers`, `httpWorkers`, `pendingBindings`, `launches`, `profiles` (warm pool) | **WorkerRegistry** (`coordinator-workers.ts`) | Transport upgrade/auth, HTTP chat API, channel ingress, Stop/recovery, drain |
| `threadLocks`, `threadRetries`, `threadRetryDelay`, `pendingStorage`, `activeStartupProgress`, `startupReceipts`, `startupNotices`, `startupThreads` | **ThreadRouter** (`coordinator-threads.ts`) | Slack/Google Chat/Teams ingress, Stop/withdrawal, startup review, schedules |
| `slackConns`, `googleChatConns`, `teamsConns` | **Channel adapters** (`coordinator-slack.ts`, `coordinator-google-chat.ts`, `coordinator-teams.ts`) | Channel ingress, Slack file proxy (`slackConns` only), health/status projection, route and ownership checks, worker assignment, worker channel API calls, Stop/withdrawal, startup, drain |
| `slackEvents`, `slackShutdown`, `teamsEvents` | **Channel adapters** (`coordinator-slack.ts`, `coordinator-google-chat.ts`, `coordinator-teams.ts`) | Channel ingress, startup review (`slackEvents`, `teamsEvents`), drain |
| `closing`, `commands`, `review`, TCP socket set | **CoordinatorLifecycle** (`openCoordinator` / `coordinator-transport.ts`) | All handlers check lifecycle gate; drain seals intake before closing stores |

## Invariants That Must Not Change

1. Public exports stay unchanged: `startCloudCoordinator`, `startReviewedCloudCoordinator`, and all exported config interfaces in `packages/workers/src/cloud.ts`.
2. Startup order inside `openCoordinator` stays exact (PostgreSQL -> coordinator store + `PostgresStorageService` -> gateway auth -> MCP servers -> worker launcher/profiles -> TLS/HTTP/WSS server -> Slack/Google Chat/Teams -> schedules & recovery).
3. Failed startup must still trigger the same intake fence and close rollback as normal shutdown.
4. Thread-lock ownership, Slack receipt idempotency, Stop/withdrawal precedence, `StartupReview` admission/blocking, and advisory-lock semantics stay identical.
5. `npm run check && npm test` must stay green after every slice.

## Planned Vertical Slices (Behavior-Preserving)

| Slice | Extract from `cloud-coordinator.ts` | Target module | Verification |
| --- | --- | --- | --- |
| 1 | Pure helpers (`threadStorePrefix`, `storeIdFor`, `extractSlackError`, `slackTsToMs`, `ALLOWED_SLACK_METHODS`) | `coordinator-helpers.ts` | Extract & export first, then add direct unit tests in `packages/workers/test/`. |
| 2 | Health listener & sanitized status projection (no keys, worker IDs, or provider error details) | `coordinator-health-server.ts` | Test unauthenticated response shape against a local HTTP socket. |
| 3 | Model proxy (`handleModelProxy`) & Slack file proxy (`handleSlackFileProxy`) | `coordinator-proxy.ts` | Test bearer auth, error mapping, and header stripping. |
| 4 | TLS/HTTP/WSS transport, TCP tracking, bearer/pending-token upgrade auth, and `coordinatorClose` drain | `coordinator-transport.ts` | Test pre-HTTP socket teardown and drain cutoff. |
| 5 | Worker registry, warm pool, launch supervision, assignment (`assignWorkerToHttpChat`, `offerWorker`, `ensureTaskStopped`, `replenishWarmPool`) | `coordinator-workers.ts` | Test token consumption, launch slot ownership, and stale disconnect cleanup. |
| 6 | HTTP command API (`handleCommandApi`, `createHttpChat`, `inspectHttpChat`, `resumeHttp`) | `coordinator-http-api.ts` | Test auth, route validation, and duplicate/conflict handling. |
| 7 | Thread routing, Stop/withdrawal precedence, receipts, and notice claims (`postNotice`, `trackNotice`, retry scheduling) | `coordinator-threads.ts` | Test Stop precedence over buffered inputs and idempotent receipt retries. |
| 8 | Channel ingress adapters (Slack two-pass Socket Mode, Google Chat pull, Teams webhook) | `coordinator-slack.ts`, `coordinator-google-chat.ts`, `coordinator-teams.ts` | One PR per channel with characterization tests. |
| 9 | Native coordinator schedules & startup recovery | `coordinator-schedules.ts` | Test reload-under-lock behavior on lost acknowledgement. |

## Rules Per Slice

- One slice per PR; zero behavior change bundled with cleanup or dependency upgrades.
- Fresh builder in a task worktree; independent reviewer checks the diff against this doc and `AGENTS.md`.
- Every slice must prove its tests fail when the guarded invariant is broken.

## Rejected

- Splitting `packages/workers` into more npm packages before a second consumer needs them.
- Replacing `cloud-coordinator.ts` in one big rewrite PR.
- Adding a generic DI / service-container framework to wire collaborators (pass explicit owner objects and `ctx`).
