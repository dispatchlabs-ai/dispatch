# Cloud Coordinator Split Plan

Status: draft plan for behavior-preserving extraction of `packages/workers/src/cloud-coordinator.ts` (5,199 lines).
Nothing here changes runtime behavior or external wire contracts.

## Goal

Split `cloud-coordinator.ts` **by concept** (not line count) into focused sibling modules inside `packages/workers/src/`
so agents and reviewers can reason about one responsibility at a time without crossing into unrelated subsystems.

## Invariants That Must Not Change

1. Public exports stay unchanged: `startCloudCoordinator`, `startReviewedCloudCoordinator`, and all exported config interfaces in `packages/workers/src/cloud.ts`.
2. Startup order inside `openCoordinator` stays exact (PostgreSQL -> coordinator store + `PostgresStorageService` -> gateway auth -> MCP servers -> worker launcher/profiles -> TLS/HTTP/WSS server -> Slack/Google Chat/Teams -> schedules & recovery).
3. Failed startup must still trigger the same intake fence and close rollback as normal shutdown.
4. Thread-lock ownership, Slack receipt idempotency, Stop precedence, and advisory-lock semantics stay identical.
5. `npm run check && npm test` must stay green after every slice.

## Planned Vertical Slices (Behavior-Preserving)

| Slice | Extract from `cloud-coordinator.ts` | Target module | Notes |
| --- | --- | --- | --- |
| 1 | Pure helpers & Slack error/store-ID utilities (`threadStorePrefix`, `storeIdFor`, `extractSlackError`, `slackTsToMs`, `ALLOWED_SLACK_METHODS`) | `coordinator-helpers.ts` | Zero I/O; add direct unit tests first. |
| 2 | Coordinator health listener & sanitized status projection | `coordinator-health-server.ts` | Preserves unauthenticated health-leak protections. |
| 3 | TLS/HTTP/WSS listener, TCP tracking, upgrade auth, and `coordinatorClose` drain | `coordinator-transport.ts` | Keeps pre-HTTP/TLS connection tracking intact. |
| 4 | Channel ingress adapters (Slack two-pass Socket Mode, Google Chat pull, Teams webhook) | `coordinator-slack.ts`, `coordinator-google-chat.ts`, `coordinator-teams.ts` | One slice per channel, each verified with its own characterization test. |

## Rules Per Slice

- One slice per PR, zero behavior change bundled with cleanup or dependency upgrades.
- Fresh builder in a task worktree; independent reviewer checks the diff against this doc and `AGENTS.md`.
- Any new pure helper extracted gets a focused test in `packages/workers/test/`.

## Rejected

- Splitting `packages/workers` into more npm packages before a second consumer needs them.
- Replacing `cloud-coordinator.ts` in one big rewrite PR.
- Adding generic service-container / DI framework abstractions to wire these modules together (pass plain explicit arguments and `ctx`).
