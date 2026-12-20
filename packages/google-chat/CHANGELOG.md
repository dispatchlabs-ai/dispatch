# Changelog

## [Unreleased]

## [0.83.0] - 2026-12-20

- Verify HTTP 409 conflict readbacks against `clientAssignedMessageId`, `thread`, `sender.type`, `deleteTime`, and `text`; add opt-in `verifySender` mode with deterministic `requestId` and pinned bot `sender.name`.
- Add declarative `outputPolicy` config (`alertPrefix`, `suppressExact`, `suppressIncomplete`, `disableStatus`, `dedupeAdjacent`) and `npm test` delivery contract tests.

## [0.80.0] - 2026-12-18

- Claim a shared answer once when preparing delivery, including when a steering input settles before its turn catches up.
- Check cancellation during inbox transfer so a late lookup cannot start a turn after Stop.

## [0.47.0] - 2026-12-07

- Export `GoogleChatApiMethod`, `GoogleChatRelayApi`, and `createGoogleChatApiRelay`, and allow `prepareGoogleChat` to accept a pre-wired `api` relay without local Google service-account credentials for zero-secret cloud workers.

## [0.42.0] - 2026-12-05

- Upgrade to Pi Durable 1.8.0 and replace 1 s durable-sleep polling with watch-driven completion.

## [0.40.0] - 2026-11-19

- Deliver the turn's text when request-status bookkeeping closes it after the reply was written.
- Works with the runner's per-chat stores: each turn is created in its chat's store and per-thread state lives there. Google Chat ran against a live space in this layout: two threads, with a request sent while the host was stopped.

## [0.13.0] - 2026-11-13

- Prepare a public reusable package. Share host input validation and preserve native transactional continuation and delivery receipts.

## [0.8.0] - 2026-11-12

- Align shared Pi dependencies with Runner at 1.5.2 for native Fable 5.2 support; existing installations remain pinned.

## [0.7.0] - 2026-11-09

- Carry trusted common-client text/image bytes through existing native admission and delivery; declare explicit background reply transport.

- Reuse the automatic working message for the final answer and one owned status
  for Stop, preserving the chosen acknowledgement across retries and restart.
  Retain earlier progress as history without Google Chat deletion tombstones.
- Add Google Chat app delivery through Pub/Sub, native durable thread admission,
  steering, deduplicated replies, editable progress and authenticated Stop.
- Support host-owned per-thread processes and request-scoped workflow continuation.
