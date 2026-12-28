# Workflow Durable Protocol (TLA+)

`WorkflowDurable.tla` is a bounded formal model of the Pi Durable saved-run layer
in [`../src/durable.ts`](../src/durable.ts), [`../src/durable-step.ts`](../src/durable-step.ts),
and [`../src/durable-tools.ts`](../src/durable-tools.ts).

It models the concurrent overlaps and crash recovery boundaries:

- **Message against `finish_step`**: `SendMessage`, `AgentReadsMessage`, `FinishStep`, `YieldWithoutResult`
- **Stop during `prepareAgent` / `readyAgent`**: `AdmitBrief`, `RequestStop`
- **Stop and dead action task recovery**: `StartAction`, `ActionLandsExternally`, `ActionTaskDied`, `RecoverDeadActionTask`, `CancelAndSettleStop` (including stop arriving after Pi Durable ended the action task without a result)
- **Stale cancel & release retries across restarts**: `StaleCancelAfterStop`, `EndOwnedWork`, `FailRelease`, `CompleteRelease`
- **Post rollback on failure**: `FailTerminalPost`, `CommitTerminalPost`
- **`wakeWait` during `wait.check()`**: `BeginWaitCheck`, `WakeWait`, `FinishWaitCheckPending`, `FinishWaitCheckDone`
- **Plan change against late results & crash at any point**: `ProposePlan`, `SettleCurrentTurn`, `DropStaleResult`, `Crash`, `Recover`

It checks:

- `TypeOK`
- `NoLostAckedMessage` — an acknowledged message for a step is never lost when `finish_step` accepts
- `NoOrphanedRun` — `finish_step` never ends a turn while an unread steer waits in `InboxDoc`
- `NoBriefAfterStop` — a stop queued while `prepareAgent`/`readyAgent` runs prevents the brief from going out
- `NoLostWaitWake` — a `wakeWait` arriving while `wait.check()` runs is preserved and never lost
- `NoStaleCancelLoop` — a cancel effect whose turn already settled is dropped so failing release never loops on cancel
- `PostAppearsAtMostOnce` — a failed `host.post` rolls back its transaction so retries never duplicate partial writes
- `StopEndsWorkBeforePosting` — `"stopped"` is never posted until owned conversations/background tasks ended and `release` succeeded
- `StopRecordsRealOutcome` — an action that landed externally before or during stop (even if Pi Durable ended the action task without a result) is recorded as `"done"`, never `"lost"`
- `DeadActionPreservesLandedWork` — if Pi Durable ends the action task itself, recovery calls `confirm()` and preserves landed work
- `NoDoubleActionRun` — crash recovery never invokes an action's `run` more than once per turn
- `NoStaleSettlement` — a late result from an earlier turn never settles a newer turn
- `NoDanglingPendingPlan` — stopping or terminal runs never retain a pending plan

## Model checking

Requires Java and [`tla2tools.jar`](https://github.com/tlaplus/tlaplus/releases):

```sh
java -XX:+UseParallelGC -cp /path/to/tla2tools.jar tlc2.TLC \
  -workers 2 -deadlock -metadir "$(mktemp -d)" \
  -config WorkflowDurable.cfg WorkflowDurable.tla
```

Eight mutant flags verify the invariants actually catch broken guards:

- `AllowFinishWithUnread = TRUE` — violates `NoLostAckedMessage` and `NoOrphanedRun`
- `AllowLostOnStop = TRUE` — violates `StopRecordsRealOutcome` and `DeadActionPreservesLandedWork`
- `AllowCancelIgnoreDeadAction = TRUE` — violates `StopRecordsRealOutcome`
- `AllowStaleCancelLoop = TRUE` — violates `NoStaleCancelLoop`
- `AllowPartialPostCommit = TRUE` — violates `PostAppearsAtMostOnce`
- `AllowLostAtYield = TRUE` — violates `NoOrphanedRun`
- `AllowBriefAfterStop = TRUE` — violates `NoBriefAfterStop`
- `AllowLostWaitWake = TRUE` — violates `NoLostWaitWake`

## Scope limits

The model checks safety, not progress. That a run always ends or pauses, and that an agent is never refused for ever, is
checked by the randomized test in [`../test/durable-fuzz.test.mjs`](../test/durable-fuzz.test.mjs).

The model abstracts Pi Durable's Session transaction serialization into atomic
TLA+ actions and bounds turns (`MaxTurn = 2`) and plans (`MaxPlan = 2`). It
checks the coordination protocol, not the TypeScript runtime or SQLite directly.
