# Remote Session Fencing (TLA+)

`RemoteSessionFencing.tla` is a bounded formal model of Dispatch's PostgreSQL
remote session ownership, replay, uncertain-`COMMIT`, and retirement protocol in
[`../src/storage.ts`](../src/storage.ts):

- `claimRemoteSession(sessionId)`
- `remoteMutation({ attemptId, sessionId, sequence, method, batches })`
- `retireRemoteSession(sessionId, { openIntent })`

It checks:

- `TypeOK`
- `NoDoubleCommit` — no `(session, seq)` pair commits more than once
- `NoCommitAfterRetire` — retired sessions never commit new writes
- `NoCommitAfterClose` — closed sessions never commit new writes
- `SingleLiveOwner` — at most one active executor holds an unclosed, unretired DB session
- `ActiveNeverRetired` — active executors are never in `retired_sessions`
- `MonotonicPerSessionSeq` — committed sequence numbers strictly increase per session

## Model checking

Requires Java and [`tla2tools.jar`](https://github.com/tlaplus/tlaplus/releases):

```sh
java -XX:+UseParallelGC -cp /path/to/tla2tools.jar tlc2.TLC \
  -workers auto -metadir "$(mktemp -d)" \
  -config RemoteSessionFencing.cfg RemoteSessionFencing.tla
```

Two mutant flags verify the invariants actually detect broken guards:

- `AllowUnsafeOpenIntent = TRUE` — violates `SingleLiveOwner`
- `AllowBlindReplay = TRUE` — violates `NoDoubleCommit`

## Scope limits

The model checks the **storage ownership protocol**, not the TypeScript
implementation directly and not external-effect fencing (e.g., Slack/API calls).
`RetireSession` assumes the operator precondition that the named executor is
already confirmed stopped (`execState[e] = "stopped"`).
