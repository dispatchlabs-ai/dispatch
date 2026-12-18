# Postgres

A service-only implementation of Pi Durable **1.10.0 public Storage**. Native
conversation/task/entry/document/submission records remain authoritative. No Web
company/project schema. [Runnable composition](../../examples/chat/README.md).

```ts
import { PostgresStorage } from "@dispatch/postgres";
// Consumer supplies a private connection string and verified CA outside source.
const storage = await PostgresStorage.open({connectionString, ca, storeId: "example:helper"});
// Transfer storage to Harness.open(); its native close owns storage.close().
```

A connection owns exactly one logical store under a PostgreSQL advisory lock,
never reconnects silently, and fails closed after uncertain COMMIT. Text JSON
preserves embedded NULs/surrogates. Grouped commit delivers ordered per-batch
sequence receipts after confirmed SQL commit; semantic refusal retains only the
accepted prefix, driver errors roll back the group. Safe-integer allocation and
read-only repeatable snapshots use the released public interface.
`readSnapshot(options, callback)` never claims writer ownership, initializes a
store or opens/resumes a Harness. Page until native cursors are exhausted.

`readBatchSummary(options, storeIds)` returns nonterminal tasks and the latest
submission per conversation. Pass `true` as the third argument for activity
views that need the latest queued or placed submission if one exists. A pending
record alone does not establish execution.

`PostgresStorageService(options, authorizeStore)` accepts Remote StorageRequest
operations, including per-chat `layout: 2` store routing (`<base>:chat:<n>`). A persistent executor session, monotonic mutation sequence and content
hash bind retries; mutation plus receipt share one SQL transaction. A clean close
evicts the store handle and allows a new session; disconnect/crash does not. Retired sessions never reopen.
`createPostgresStorageFactory` and `createPostgresArtifactBackend` also allow a
single-host `host.json` to use PostgreSQL directly via `"storage": { "type": "postgres", "urlFile": "...", "prefix": "..." }`.
`retireRemoteSession(exactSession)` is **offline administration only**, after an
operator proves the old executor stopped and reconciles external effects. An SQL
lock alone is not external-effect fencing. No elapsed-time replacement. The coordinator
uses `{ openIntent: true }` only after proving the worker stopped and draining its
requests. This tombstones an unclaimed open if the store is unowned or closed.
A different active session still blocks recovery.

Only the central service holds SQL credentials. A trusted route must authorize the
exact run/agent store before calling the storage service. Never expose it as raw SQL
or let workers select arbitrary stores. Use verified TLS/CA for network PostgreSQL;
plain URLs without CA are for an isolated local database only.

Source/type/build and interactive synthetic central composition are distinct from
full storage conformance or production-recovery qualification. No automated tests
are added or run in Dispatch. [Upstream MIT notice](NOTICE).

### Rotating passwords

Pass a password-free connection URL, a verified `ca` and one shared
`password: new PostgresPassword(loadPassword)` per database identity.
`loadPassword` returns a promise for the current password. New connections
share a lazy 15-minute cache and concurrent loads. A rejected password
(SQLSTATE `28P01`) expires the cache and allows one more connection attempt.
Dispatch never retries a query, transaction or held writer session.
`PostgresPool` applies this policy to connection acquisition. Raw driver
options from `pgClientConfig` supply the callback only.

### Lost connections

A socket failure during a query rejects the operation. It does not tell
you whether the server committed the write. Check the original receipt
on a healthy connection before deciding how to recover. Keep a failed
writer fenced. If you supply your own `pg` pool, handle errors on the
pool and its clients, including clients checked out for a lock.

To check this, interrupt a pooled connection after a write commits but
before its reply reaches the client. Confirm the caller sees the failure,
the host stays up and the next lookup sees the original write exactly once.
Also disconnect a store writer and verify that it cannot keep writing.

## Package distribution

The reusable runtime closure is prepared for public npm publication; this source
change is not a registry release. For dependency-order builds, reviewed archives,
external consumers and publishing, follow the
[package release path](https://github.com/dispatchlabs-ai/dispatch/blob/main/scripts/README.md).
