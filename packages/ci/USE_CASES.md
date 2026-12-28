# Use cases

This catalog records intended outcomes for `@dispatch/ci` and observed
verification status.

## 1. Core worker goals

- **CI-001 — Per-commit signed evidence:** Check one exact Git commit in
  isolation and emit an Ed25519-signed receipt that binds the worker identity,
  repository, commit, tree, check contract, check file digests, stages, outcome,
  actionable evidence, and log hash.
- **CI-002 — Idempotent durable submission:** Derive job identity from
  `(worker, repository, commit, contract)` so concurrent or repeated submissions
  converge to one job without overwriting other commits or earlier attempts.
- **CI-003 — Submitter/runner decoupling:** Execute checks in a detached runner
  process (using `systemd-run --user --collect` when available with CPU and
  memory limits, else detached spawn) under a process-bound exclusive lock so
  submitter failure does not interrupt running work and callers can reattach by
  job ID. `submit`, `status`, and `wait` all ensure a runner is alive whenever a
  job is not finished.
- **CI-004 — Derived state, crash recovery, and bounded retries:** Derive job
  state directly from immutable attempt directories (`jobs/<id>/<attempt>/`),
  try markers, cancel markers, and signed receipts without mutable status files.
  Re-attempt unfinished jobs after a dead runner up to `maxAttempts`, ending as
  `infrastructure` once exhausted. Allow explicit `{ retry: true }` (including a
  fresh pack) only for `timeout`, `infrastructure`, and `cancelled`; keep
  `passed`, `failed`, and `setup` final.
- **CI-005 — Process-tree cleanup and sandbox isolation:** Run every stage in
  its own fresh checkout of the verified pack inside `bwrap`, mounting only the
  checkout, an empty home directory, and a single bound regular report file as
  writable while keeping worker files unmounted and reading the report with
  `O_NOFOLLOW`. Terminate the entire sandbox process tree on timeout or
  cancellation.
- **CI-006 — Explicit failure classification:** Distinguish `passed`, `failed`,
  `setup`, `timeout`, and `infrastructure`, and record optional failure causes
  only from structured JSON lines written to `$DISPATCH_CI_REPORT`.

## 2. Qualification evidence

Automated deterministic tests in `packages/ci/test/receipt.test.mjs` and
`packages/ci/test/worker.test.mjs` verify:

- Property-based canonical identity determinism and Ed25519 sign/verify round
  trips rejecting single-byte mutations to payload, key ID, signature, or
  worker trust mapping (`fast-check`).
- Separate receipts across commits of one repository and concurrent idempotent
  submission.
- Submitter `SIGKILL` mid-check with detached runner completion and `CliCiClient`
  reattachment by job ID.
- Runner `SIGKILL` mid-check recovery as attempt 2 once, and `maxAttempts=1`
  ending as `infrastructure`.
- Distinct `passed`, `failed` (with `$DISPATCH_CI_REPORT` cause and no log-text
  guessing), `setup` (missing and symlink check scripts), `timeout` (full
  process tree gone and retry gating), and `infrastructure` (corrupt pack and
  sandbox start failure) outcomes.
- Job cancellation with full process-tree termination.
- Real `bwrap` isolation verifying worker key, state directory, host home,
  `.git/config`, and host environment variables are inaccessible to repository
  code.

Remaining limitations: Linux `bwrap` is required for sandboxed execution;
non-Linux hosts can verify receipts (`@dispatch/ci/receipt`) but cannot run
sandboxed jobs. Nix-enabled package checks (`nix: true`) rely on a host Nix
daemon and were not exercised inside the synthetic test fixtures.
