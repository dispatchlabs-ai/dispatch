# Changelog

## [Unreleased]

## [0.80.0] - 2026-12-18

- Let central activity summaries prefer unfinished submissions over later terminal writes. The default still returns the latest submission per conversation.
- Let a dropped PostgreSQL connection reject an outstanding query without crashing the host. Do not replay the query.

## [0.74.0] - 2026-12-17

- Reconcile a stopped worker's interrupted open without releasing another executor's session.

## [0.64.0] - 2026-12-14

- Refresh cached credentials on demand for new PostgreSQL connections, including pooled clients. Retry password rejection once before any SQL.

## [0.59.0] - 2026-12-13

- Scope advisory locks for external delivery to a transaction or a single pooled session.

## [0.55.0] - 2026-12-08

- Add `PostgresStorage.exportStoreSnapshot` (and exported `PostgresStoreSnapshot` type) to read one store's Pi Durable tables in a single repeatable-read read-only transaction for disposable SQLite replay.

## [0.43.0] - 2026-12-05

- Add `PostgresStorageService.retireRemoteSession` for retiring crashed remote worker sessions after task termination is verified, and export `pgClientConfig`.

## [0.42.0] - 2026-12-05

- Upgrade to Pi Durable 1.8.0 (`CommitResult`), add `layout: 2` per-chat store routing (`<base>:chat:<n>`), `PostgresReadPool`, batch summary/catalog queries, store eviction on close/failure, PostgreSQL artifact storage (schema v3), and `createPostgresStorageFactory` / `createPostgresArtifactBackend` for single-host `host.json`.

## [0.38.0] - 2026-11-18

- Parse CA certificate bundles without a backtracking regular expression, preserving certificate and surrounding-content validation.

## [0.8.0] - 2026-11-12

- Align shared Pi dependencies with Runner at 1.5.2 for native Fable 5.2 support; existing installations remain pinned.

## [0.7.0] - 2026-11-09

- Prepare public npm metadata and the complete reusable runtime closure with dependency-order archives and a separately authorized publishing path.

- Extract postgres as an independently consumable package with Pi 1.5.0 public contracts, emitted exports and the local central-service/worker composition.
