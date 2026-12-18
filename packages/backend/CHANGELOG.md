# Changelog

## [Unreleased]

## [0.80.0] - 2026-12-18

- Show stopped native chats in Unanswered even without a private inbox. A completed follow-up clears the label.
- Check the connected worker again before central Send or Stop. Offer a read-only input receipt by chat and request ID. Require live task evidence for Working in the central sidebar.
- Distinguish suspended central chats from executing or unavailable work. Identify retained aborted assistant messages by native entry and model index.

## [0.77.2] - 2026-12-17

- Pass the original question time through to the private inbox when available.

## [0.74.1] - 2026-12-17

- Preserve the native schedule ID on connected runs so Web can link them to their schedule and group daily reports.

## [0.74.0] - 2026-12-17

- Allow hosts to retain an originating schedule ID on a chat for authorized review.

## [0.73.0] - 2026-12-15

- Forward a selected schedule to the connected host for account-scoped inspection.

## [0.72.0] - 2026-12-15

- Forward schedule summaries to clients using the enrolled account on a connected host.

## [0.71.0] - 2026-12-15

- Expose the optional recording capability for the signed-in account.

## [0.70.0] - 2026-12-14

- Expose the optional dictation model for the signed-in user.

## [0.69.0] - 2026-12-14

- Join current application questions and saved request questions to authorized private catalog rows.

## [0.68.0] - 2026-12-14

- Expose optional private inbox placement for local service catalogs and sidebar updates.

## [0.67.0] - 2026-12-14

- Generate shorter conversation titles from the opening request or assignment name. Use the schedule name for recurring runs and keep saved chats available during title model outages.

## [0.42.0] - 2026-12-05

- Upgrade Central PostgreSQL runtime to `layout: 2` per-chat stores, Postgres artifacts, `PostgresReadPool`, and `readBatchSummary`.
- Thread authenticated `ClientUser` identity through single-host, multi-installation and shared-history runtimes with per-user caching and fail-closed offline store filtering.

## [0.40.0] - 2026-11-19

- Local history and Web read each chat from its own store. The central PostgreSQL mode is not converted to per-chat stores.

## [0.37.0] - 2026-11-18

- Use the trusted host connection’s keyed creation policy for single-host Web clients.

## [0.29.0] - 2026-11-17

- Carry host-supplied agent artwork through single and named installations without requiring local access to definition files.

## [0.23.0] - 2026-11-16

- Carry verified browser identity to native hosts and retain public human authorship.

## [0.21.0] - 2026-11-15

- Document that central-runtime watches poll every 500 ms; host watches stream without polling.

## [0.16.1] - 2026-11-13

- Carry optional thinking and partialThinking summary text in the shared chat contract.

## [0.13.0] - 2026-11-13

- Connect only to explicit hosts through the shared Runner client, using native watch streams. Remove local writer discovery/startup, duplicate metadata/provenance readers and unqualified installation aliases. Central storage is an optional subpath with optional peers.

## [0.8.0] - 2026-11-12

- Chat messages carry an optional `details` field (a background reply's supporting material).

- Adopt selected definitions for idle local chats after a release update while retaining unfinished work's stored configuration, matching ordinary CLI recovery.

- Open ordinary session stores under the installation's single Pi Durable version record; a Web build carrying an older Pi Durable refuses to own a store instead of running beside a newer runtime.

- Return a newly created or keyed chat only after a discovery pass that started after its native create, so the first message sent right after creation is admitted instead of reported as not found.

- Report each conversation's native `transport`, `addressable` and a typed snapshot `readOnly` reason (worker, internal, owner, unavailable) instead of a generic owner-process warning; do not generate titles for task-run workers. Addressability reflects observed access (worker, unregistered, live legacy owner or unreachable endpoint), including PostgreSQL workers and offline saved snapshots.

- Add lightweight native sidebar summaries and optional persistent AI title metadata without native ownership changes.

- Allow explicitly configured service item-key creation without enabling ordinary creation or submitting messages.

- Always steer active work for ordinary user chat input at native boundaries; keep internal peer/schedule policies and explicit Stop unchanged.
- Align shared Pi dependencies with Runner at 1.5.2 for native Fable 5.2 support; existing installations remain pinned.

- Retain exact-session service restrictions in combined local bindings, including offline snapshots and artifact reads; accept exact-session source roots consistently.

- Resolve native conversation links within exact named installations; expose explicit service restrictions and exclude nested sessions from saved discovery.

- Discover ordinary CLI native owners before writer admission, preserving canonical history IDs and explicit service bindings alongside ordinary sources.
- Compose shared native owners with read-only saved history, canonical identities and live catalogs; support trusted workflow factories without opening replacement owners.

## [0.7.0] - 2026-11-09

- Bind each shared service command/read to its expected native root or stable installation identity, rejecting mismatched socket replacement before dispatch.

- Add public owner-only local service connections, live native observations and file inputs without opening a second storage owner.

- Port reviewed native chat improvements: installation-scoped routing and read-only catalogs, retained tool traces and UTF-8/image input/recovery through local and central workers; refresh current shadcn Web compositions.

- Prepare public npm metadata and the complete reusable runtime closure with dependency-order archives and a separately authorized publishing path.

- Use Runner public native message projection for saved PostgreSQL history so failed generations remain visible without acquiring an owner.

- Extract backend as an independently consumable package with Pi 1.5.0 public contracts, emitted exports and the local central-service/worker composition.
