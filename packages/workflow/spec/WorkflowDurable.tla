--------------------------- MODULE WorkflowDurable ---------------------------
(*
 * Bounded formal model of the Pi Durable workflow saved-run layer in
 * packages/workflow/src/durable.ts, durable-step.ts, and durable-tools.ts.
 *
 * Models concurrent overlaps and crash recovery boundaries:
 *   1. Message against finish_step (InboxDoc serialization & too-late refusal)
 *   2. Stop queued while prepareAgent / readyAgent runs (inbox checked in the
 *      same commit before admitting a brief)
 *   3. Stop against finish / external action landing, including Pi Durable
 *      ending the action task itself (restartLimit/orphan) WITHOUT a result
 *      and a stop arriving in that state
 *   4. Stale cancel effect after its turn settled, combined with failing
 *      host.release retries across restarts
 *   5. host.post rollback on throw so a retry never duplicates partial writes
 *   6. wakeWait arriving while wait.check() is in-flight
 *   7. Plan change against late results & crash at any point
 *   8. Message against an agent that ends its turn without finish_step: the
 *      message starts another run, and the step is open until that has ended
 *
 * Mutation flags (all FALSE in WorkflowDurable.cfg) verify that TLC catches
 * each broken guard:
 *   - AllowFinishWithUnread       : omit InboxDoc unread check in finish_step
 *   - AllowLostOnStop             : ignore confirm() when cancelling a live action
 *   - AllowCancelIgnoreDeadAction : ignore confirm() when cancelling an action task
 *                                   that Pi Durable already ended without a result
 *   - AllowStaleCancelLoop        : keep a stale cancel effect queued after stop/settle
 *                                   when release fails
 *   - AllowPartialPostCommit      : catch host.post failure inside tx so partial writes
 *                                   commit and duplicate on retry
 *   - AllowLostAtYield            : call the step lost although a message to it is unread
 *   - AllowBriefAfterStop         : admit brief without re-checking inbox/status
 *   - AllowLostWaitWake           : sleep after pending wait.check() ignoring wakeSeq
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS
    MaxTurn,
    MaxPlan,
    AllowFinishWithUnread,
    AllowLostOnStop,
    AllowCancelIgnoreDeadAction,
    AllowStaleCancelLoop,
    AllowPartialPostCommit,
    AllowBriefAfterStop,
    AllowLostAtYield,
    AllowLostWaitWake

Turns == 1..MaxTurn
Plans == 1..MaxPlan

VARIABLES
    status,                 \* "running" | "stopping" | "stopped" | "finished"
    turn,                   \* Current turn in 1..MaxTurn
    plan,                   \* Active plan revision in 1..MaxPlan
    pendingPlan,            \* 0 or queued replacement plan
    stepKind,               \* "agent" | "action" | "wait"
    agentStage,             \* "preparing" | "admitted"
    reportedTurn,           \* 0 or turn accepted by finish_step
    inboxUnread,            \* TRUE while a steer waits in step's InboxDoc
    msgAckedTurn,           \* 0 or turn for which message_workflow returned "Sent"
    msgDeliveredTurn,       \* 0 or turn whose agent read the steer
    actionStarted,          \* Durable started flag in WorkflowDoc
    actionTaskState,        \* "idle" | "running" | "died" | "terminal"
    actionRuns,             \* [Turns -> 0..2] external action.run count
    externalLanded,         \* TRUE if external action side effect landed
    waitCheckActive,        \* TRUE while wait.check() runs off-line
    waitWakeSeq,            \* Durable wait wake counter
    waitSeenWake,           \* waitWakeSeq captured before wait.check()
    cancelQueued,           \* TRUE while a cancel effect sits in pendingEffects
    recordedOutcome,        \* [Turns -> {"NONE", "done", "lost"}]
    bgAlive,                \* TRUE while owned conversations/tasks live
    released,               \* TRUE once host.release succeeded and committed
    stoppedPosted,          \* TRUE once "stopped" post committed
    postWrites,             \* Number of committed entries for the terminal post (0..2)
    workerLive,             \* FALSE after a crash until recovered
    inFlightResults,        \* Set of [turn: Turns, kind: {"done"}]
    orphanedRun,            \* Ghost: finish_step accepted with unread InboxDoc item
    briefAfterStop,         \* Ghost: brief admitted after stop was queued
    lostWaitWake,           \* Ghost: wait slept despite wakeWait during check()
    staleCancelLoop         \* Ghost: stale cancel re-processed when run already stopped

vars == <<status, turn, plan, pendingPlan, stepKind, agentStage, reportedTurn,
          inboxUnread, msgAckedTurn, msgDeliveredTurn, actionStarted,
          actionTaskState, actionRuns, externalLanded, waitCheckActive,
          waitWakeSeq, waitSeenWake, cancelQueued, recordedOutcome, bgAlive,
          released, stoppedPosted, postWrites, workerLive, inFlightResults,
          orphanedRun, briefAfterStop, lostWaitWake, staleCancelLoop>>

TypeOK ==
    /\ status \in {"running", "stopping", "stopped", "finished"}
    /\ turn \in Turns
    /\ plan \in Plans
    /\ pendingPlan \in 0..MaxPlan
    /\ stepKind \in {"agent", "action", "wait"}
    /\ agentStage \in {"preparing", "admitted"}
    /\ reportedTurn \in 0..MaxTurn
    /\ inboxUnread \in BOOLEAN
    /\ msgAckedTurn \in 0..MaxTurn
    /\ msgDeliveredTurn \in 0..MaxTurn
    /\ actionStarted \in BOOLEAN
    /\ actionTaskState \in {"idle", "running", "died", "terminal"}
    /\ actionRuns \in [Turns -> 0..2]
    /\ externalLanded \in BOOLEAN
    /\ waitCheckActive \in BOOLEAN
    /\ waitWakeSeq \in 0..2
    /\ waitSeenWake \in 0..2
    /\ cancelQueued \in BOOLEAN
    /\ recordedOutcome \in [Turns -> {"NONE", "done", "lost"}]
    /\ bgAlive \in BOOLEAN
    /\ released \in BOOLEAN
    /\ stoppedPosted \in BOOLEAN
    /\ postWrites \in 0..2
    /\ workerLive \in BOOLEAN
    /\ inFlightResults \subseteq [turn: Turns, kind: {"done"}]
    /\ orphanedRun \in BOOLEAN
    /\ briefAfterStop \in BOOLEAN
    /\ lostWaitWake \in BOOLEAN
    /\ staleCancelLoop \in BOOLEAN

Init ==
    /\ status = "running"
    /\ turn = 1
    /\ plan = 1
    /\ pendingPlan = 0
    /\ stepKind \in {"agent", "action", "wait"}
    /\ agentStage = "preparing"
    /\ reportedTurn = 0
    /\ inboxUnread = FALSE
    /\ msgAckedTurn = 0
    /\ msgDeliveredTurn = 0
    /\ actionStarted = FALSE
    /\ actionTaskState = "idle"
    /\ actionRuns = [t \in Turns |-> 0]
    /\ externalLanded = FALSE
    /\ waitCheckActive = FALSE
    /\ waitWakeSeq = 0
    /\ waitSeenWake = 0
    /\ cancelQueued = FALSE
    /\ recordedOutcome = [t \in Turns |-> "NONE"]
    /\ bgAlive = TRUE
    /\ released = FALSE
    /\ stoppedPosted = FALSE
    /\ postWrites = 0
    /\ workerLive = TRUE
    /\ inFlightResults = {}
    /\ orphanedRun = FALSE
    /\ briefAfterStop = FALSE
    /\ lostWaitWake = FALSE
    /\ staleCancelLoop = FALSE

\* --- Agent preparation, messaging, and finish_step ---

AdmitBrief ==
    /\ workerLive
    /\ stepKind = "agent"
    /\ agentStage = "preparing"
    /\ (status = "running" \/ (AllowBriefAfterStop /\ status = "stopping"))
    /\ agentStage' = "admitted"
    /\ briefAfterStop' = (briefAfterStop \/ status /= "running")
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, reportedTurn,
                   inboxUnread, msgAckedTurn, msgDeliveredTurn, actionStarted,
                   actionTaskState, actionRuns, externalLanded, waitCheckActive,
                   waitWakeSeq, waitSeenWake, cancelQueued, recordedOutcome,
                   bgAlive, released, stoppedPosted, postWrites, workerLive,
                   inFlightResults, orphanedRun, lostWaitWake, staleCancelLoop>>

SendMessage ==
    /\ workerLive
    /\ status = "running"
    /\ stepKind = "agent"
    /\ agentStage = "admitted"
    /\ reportedTurn /= turn
    /\ ~inboxUnread
    /\ msgAckedTurn /= turn
    /\ inboxUnread' = TRUE
    /\ msgAckedTurn' = turn
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, msgDeliveredTurn, actionStarted, actionTaskState,
                   actionRuns, externalLanded, waitCheckActive, waitWakeSeq,
                   waitSeenWake, cancelQueued, recordedOutcome, bgAlive, released,
                   stoppedPosted, postWrites, workerLive, inFlightResults,
                   orphanedRun, briefAfterStop, lostWaitWake, staleCancelLoop>>

AgentReadsMessage ==
    /\ workerLive
    /\ status \in {"running", "stopping"}
    /\ stepKind = "agent"
    /\ agentStage = "admitted"
    /\ inboxUnread
    /\ reportedTurn /= turn
    /\ inboxUnread' = FALSE
    /\ msgDeliveredTurn' = turn
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, msgAckedTurn, actionStarted, actionTaskState,
                   actionRuns, externalLanded, waitCheckActive, waitWakeSeq,
                   waitSeenWake, cancelQueued, recordedOutcome, bgAlive, released,
                   stoppedPosted, postWrites, workerLive, inFlightResults,
                   orphanedRun, briefAfterStop, lostWaitWake, staleCancelLoop>>

FinishStep ==
    /\ workerLive
    /\ status \in {"running", "stopping"}
    /\ stepKind = "agent"
    /\ agentStage = "admitted"
    /\ reportedTurn /= turn
    /\ (~inboxUnread \/ AllowFinishWithUnread)
    /\ reportedTurn' = turn
    /\ inFlightResults' = inFlightResults \cup {[turn |-> turn, kind |-> "done"]}
    /\ orphanedRun' = (orphanedRun \/ inboxUnread)
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   inboxUnread, msgAckedTurn, msgDeliveredTurn, actionStarted,
                   actionTaskState, actionRuns, externalLanded, waitCheckActive,
                   waitWakeSeq, waitSeenWake, cancelQueued, recordedOutcome,
                   bgAlive, released, stoppedPosted, postWrites, workerLive,
                   briefAfterStop, lostWaitWake, staleCancelLoop>>

\* The agent ends its turn without finish_step and the step is lost. With a message unread the
\* conversation goes on with it (AgentReadsMessage) and the step stays open.
\* The pause that follows is not modelled; nothing more happens for this turn, as for an ended run.
YieldWithoutResult ==
    /\ workerLive
    /\ status = "running"
    /\ stepKind = "agent"
    /\ agentStage = "admitted"
    /\ reportedTurn /= turn
    /\ (~inboxUnread \/ AllowLostAtYield)
    /\ orphanedRun' = (orphanedRun \/ inboxUnread)
    /\ recordedOutcome' = [recordedOutcome EXCEPT ![turn] = "lost"]
    /\ status' = "finished"
    /\ pendingPlan' = 0
    /\ cancelQueued' = FALSE
    /\ UNCHANGED <<turn, plan, stepKind, agentStage, reportedTurn, inboxUnread,
                   msgAckedTurn, msgDeliveredTurn, actionStarted, actionTaskState,
                   actionRuns, externalLanded, waitCheckActive, waitWakeSeq,
                   waitSeenWake, bgAlive, released, stoppedPosted, postWrites,
                   workerLive, inFlightResults, briefAfterStop, lostWaitWake,
                   staleCancelLoop>>

\* --- Action execution, external landing, and Pi Durable ending action task without a result ---

StartAction ==
    /\ workerLive
    /\ status = "running"
    /\ stepKind = "action"
    /\ actionTaskState = "idle"
    /\ ~actionStarted
    /\ actionRuns[turn] < 2
    /\ actionStarted' = TRUE
    /\ actionTaskState' = "running"
    /\ actionRuns' = [actionRuns EXCEPT ![turn] = @ + 1]
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, inboxUnread, msgAckedTurn, msgDeliveredTurn,
                   externalLanded, waitCheckActive, waitWakeSeq, waitSeenWake,
                   cancelQueued, recordedOutcome, bgAlive, released,
                   stoppedPosted, postWrites, workerLive, inFlightResults,
                   orphanedRun, briefAfterStop, lostWaitWake, staleCancelLoop>>

ActionLandsExternally ==
    /\ status \in {"running", "stopping"}
    /\ stepKind = "action"
    /\ actionTaskState = "running"
    /\ actionStarted
    /\ ~externalLanded
    /\ externalLanded' = TRUE
    /\ inFlightResults' = inFlightResults \cup {[turn |-> turn, kind |-> "done"]}
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, inboxUnread, msgAckedTurn, msgDeliveredTurn,
                   actionStarted, actionTaskState, actionRuns, waitCheckActive,
                   waitWakeSeq, waitSeenWake, cancelQueued, recordedOutcome,
                   bgAlive, released, stoppedPosted, postWrites, workerLive,
                   orphanedRun, briefAfterStop, lostWaitWake, staleCancelLoop>>

\* Pi Durable terminates WorkflowActionTask itself (restartLimit / fault / orphan) without a result.
ActionTaskDied ==
    /\ status \in {"running", "stopping"}
    /\ stepKind = "action"
    /\ actionTaskState = "running"
    /\ actionTaskState' = "died"
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, inboxUnread, msgAckedTurn, msgDeliveredTurn,
                   actionStarted, actionRuns, externalLanded, waitCheckActive,
                   waitWakeSeq, waitSeenWake, cancelQueued, recordedOutcome,
                   bgAlive, released, stoppedPosted, postWrites, workerLive,
                   inFlightResults, orphanedRun, briefAfterStop, lostWaitWake,
                   staleCancelLoop>>

\* Normal path: WorkflowRunTask wakes on died action task and resolves via resolveEndedAction (confirm()).
RecoverDeadActionTask ==
    /\ workerLive
    /\ status = "running"
    /\ stepKind = "action"
    /\ actionTaskState = "died"
    /\ LET outcome == IF actionStarted /\ externalLanded /\ ~AllowLostOnStop THEN "done" ELSE "lost"
       IN recordedOutcome' = [recordedOutcome EXCEPT ![turn] = outcome]
    /\ actionTaskState' = "terminal"
    /\ IF turn < MaxTurn THEN
           /\ turn' = turn + 1
           /\ plan' = IF pendingPlan /= 0 THEN pendingPlan ELSE plan
           /\ pendingPlan' = 0
           /\ stepKind' \in {"agent", "action", "wait"}
           /\ agentStage' = "preparing"
           /\ reportedTurn' = 0
           /\ inboxUnread' = FALSE
           /\ actionStarted' = FALSE
           /\ externalLanded' = FALSE
           /\ waitCheckActive' = FALSE
           /\ UNCHANGED status
       ELSE
           /\ status' = "finished"
           /\ pendingPlan' = 0
           /\ UNCHANGED <<turn, plan, stepKind, agentStage, reportedTurn,
                          inboxUnread, actionStarted, externalLanded, waitCheckActive>>
    /\ UNCHANGED <<msgAckedTurn, msgDeliveredTurn, actionRuns, waitWakeSeq,
                   waitSeenWake, cancelQueued, bgAlive, released, stoppedPosted,
                   postWrites, workerLive, inFlightResults, orphanedRun,
                   briefAfterStop, lostWaitWake, staleCancelLoop>>

\* --- Wait condition and concurrent wakeWait ---

BeginWaitCheck ==
    /\ workerLive
    /\ status = "running"
    /\ stepKind = "wait"
    /\ ~waitCheckActive
    /\ waitCheckActive' = TRUE
    /\ waitSeenWake' = waitWakeSeq
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, inboxUnread, msgAckedTurn, msgDeliveredTurn,
                   actionStarted, actionTaskState, actionRuns, externalLanded,
                   waitWakeSeq, cancelQueued, recordedOutcome, bgAlive, released,
                   stoppedPosted, postWrites, workerLive, inFlightResults,
                   orphanedRun, briefAfterStop, lostWaitWake, staleCancelLoop>>

WakeWait ==
    /\ workerLive
    /\ status = "running"
    /\ stepKind = "wait"
    /\ waitWakeSeq < 2
    /\ waitWakeSeq' = waitWakeSeq + 1
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, inboxUnread, msgAckedTurn, msgDeliveredTurn,
                   actionStarted, actionTaskState, actionRuns, externalLanded,
                   waitCheckActive, waitSeenWake, cancelQueued, recordedOutcome,
                   bgAlive, released, stoppedPosted, postWrites, workerLive,
                   inFlightResults, orphanedRun, briefAfterStop, lostWaitWake,
                   staleCancelLoop>>

FinishWaitCheckPending ==
    /\ workerLive
    /\ status = "running"
    /\ stepKind = "wait"
    /\ waitCheckActive
    /\ waitCheckActive' = FALSE
    /\ lostWaitWake' = (lostWaitWake \/ (AllowLostWaitWake /\ waitWakeSeq > waitSeenWake))
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, inboxUnread, msgAckedTurn, msgDeliveredTurn,
                   actionStarted, actionTaskState, actionRuns, externalLanded,
                   waitWakeSeq, waitSeenWake, cancelQueued, recordedOutcome,
                   bgAlive, released, stoppedPosted, postWrites, workerLive,
                   inFlightResults, orphanedRun, briefAfterStop, staleCancelLoop>>

FinishWaitCheckDone ==
    /\ workerLive
    /\ status = "running"
    /\ stepKind = "wait"
    /\ waitCheckActive
    /\ waitCheckActive' = FALSE
    /\ inFlightResults' = inFlightResults \cup {[turn |-> turn, kind |-> "done"]}
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, inboxUnread, msgAckedTurn, msgDeliveredTurn,
                   actionStarted, actionTaskState, actionRuns, externalLanded,
                   waitWakeSeq, waitSeenWake, cancelQueued, recordedOutcome,
                   bgAlive, released, stoppedPosted, postWrites, workerLive,
                   orphanedRun, briefAfterStop, lostWaitWake, staleCancelLoop>>

\* --- Stop, Replan, Settle, Cancel, Release, Post rollback, Crash ---

RequestStop ==
    /\ workerLive
    /\ status = "running"
    /\ status' = "stopping"
    /\ pendingPlan' = 0
    /\ cancelQueued' = TRUE
    /\ UNCHANGED <<turn, plan, stepKind, agentStage, reportedTurn, inboxUnread,
                   msgAckedTurn, msgDeliveredTurn, actionStarted, actionTaskState,
                   actionRuns, externalLanded, waitCheckActive, waitWakeSeq,
                   waitSeenWake, recordedOutcome, bgAlive, released,
                   stoppedPosted, postWrites, workerLive, inFlightResults,
                   orphanedRun, briefAfterStop, lostWaitWake, staleCancelLoop>>

ProposePlan ==
    /\ workerLive
    /\ status = "running"
    /\ pendingPlan = 0
    /\ plan < MaxPlan
    /\ pendingPlan' = plan + 1
    /\ UNCHANGED <<status, turn, plan, stepKind, agentStage, reportedTurn,
                   inboxUnread, msgAckedTurn, msgDeliveredTurn, actionStarted,
                   actionTaskState, actionRuns, externalLanded, waitCheckActive,
                   waitWakeSeq, waitSeenWake, cancelQueued, recordedOutcome,
                   bgAlive, released, stoppedPosted, postWrites, workerLive,
                   inFlightResults, orphanedRun, briefAfterStop, lostWaitWake,
                   staleCancelLoop>>

SettleCurrentTurn(res) ==
    /\ workerLive
    /\ res \in inFlightResults
    /\ res.turn = turn
    /\ status = "running"
    /\ recordedOutcome' = [recordedOutcome EXCEPT ![turn] = res.kind]
    /\ cancelQueued' = FALSE
    /\ IF turn < MaxTurn THEN
           /\ turn' = turn + 1
           /\ plan' = IF pendingPlan /= 0 THEN pendingPlan ELSE plan
           /\ pendingPlan' = 0
           /\ stepKind' \in {"agent", "action", "wait"}
           /\ agentStage' = "preparing"
           /\ reportedTurn' = 0
           /\ inboxUnread' = FALSE
           /\ actionStarted' = FALSE
           /\ actionTaskState' = "idle"
           /\ externalLanded' = FALSE
           /\ waitCheckActive' = FALSE
           /\ UNCHANGED status
       ELSE
           /\ status' = "finished"
           /\ pendingPlan' = 0
           /\ actionTaskState' = IF stepKind = "action" THEN "terminal" ELSE actionTaskState
           /\ UNCHANGED <<turn, plan, stepKind, agentStage, reportedTurn,
                          inboxUnread, actionStarted, externalLanded, waitCheckActive>>
    /\ UNCHANGED <<msgAckedTurn, msgDeliveredTurn, actionRuns, waitWakeSeq,
                   waitSeenWake, bgAlive, released, stoppedPosted, postWrites,
                   workerLive, inFlightResults, orphanedRun, briefAfterStop,
                   lostWaitWake, staleCancelLoop>>

DropStaleResult(res) ==
    /\ workerLive
    /\ res \in inFlightResults
    /\ res.turn /= turn
    /\ inFlightResults' = inFlightResults \ {res}
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, inboxUnread, msgAckedTurn, msgDeliveredTurn,
                   actionStarted, actionTaskState, actionRuns, externalLanded,
                   waitCheckActive, waitWakeSeq, waitSeenWake, cancelQueued,
                   recordedOutcome, bgAlive, released, stoppedPosted, postWrites,
                   workerLive, orphanedRun, briefAfterStop, lostWaitWake,
                   staleCancelLoop>>

\* Stop path: uses the SAME resolveEndedAction logic as normal path, even when
\* actionTaskState = "died" (ended by Pi Durable without a result).
\* Mutant AllowCancelIgnoreDeadAction models the old bug where died -> "lost" without confirm.
\* Mutant AllowStaleCancelLoop models leaving cancelQueued = TRUE after stopping.
CancelAndSettleStop ==
    /\ workerLive
    /\ status = "stopping"
    /\ cancelQueued
    /\ LET actionResolved ==
           IF actionTaskState = "died" THEN
               IF actionStarted /\ externalLanded /\ ~AllowCancelIgnoreDeadAction /\ ~AllowLostOnStop THEN "done" ELSE "lost"
           ELSE
               IF externalLanded /\ ~AllowLostOnStop THEN "done" ELSE "lost"
           realOutcome ==
           IF stepKind = "agent" /\ reportedTurn = turn THEN "done"
           ELSE IF stepKind = "action" THEN actionResolved
           ELSE "lost"
       IN recordedOutcome' = [recordedOutcome EXCEPT ![turn] = realOutcome]
    /\ status' = "stopped"
    /\ pendingPlan' = 0
    /\ cancelQueued' = AllowStaleCancelLoop
    /\ actionTaskState' = IF stepKind = "action" THEN "terminal" ELSE actionTaskState
    /\ UNCHANGED <<turn, plan, stepKind, agentStage, reportedTurn, inboxUnread,
                   msgAckedTurn, msgDeliveredTurn, actionStarted, actionRuns,
                   externalLanded, waitCheckActive, waitWakeSeq, waitSeenWake,
                   bgAlive, released, stoppedPosted, postWrites, workerLive,
                   inFlightResults, orphanedRun, briefAfterStop, lostWaitWake,
                   staleCancelLoop>>

\* If a stale cancel effect survived after status became stopped (and release failed),
\* the step loop takes cancel before release forever!
StaleCancelAfterStop ==
    /\ workerLive
    /\ status = "stopped"
    /\ cancelQueued
    /\ ~released
    /\ staleCancelLoop' = TRUE
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, inboxUnread, msgAckedTurn, msgDeliveredTurn,
                   actionStarted, actionTaskState, actionRuns, externalLanded,
                   waitCheckActive, waitWakeSeq, waitSeenWake, cancelQueued,
                   recordedOutcome, bgAlive, released, stoppedPosted, postWrites,
                   workerLive, inFlightResults, orphanedRun, briefAfterStop,
                   lostWaitWake>>

EndOwnedWork ==
    /\ workerLive
    /\ status \in {"stopped", "finished"}
    /\ bgAlive
    /\ bgAlive' = FALSE
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, inboxUnread, msgAckedTurn, msgDeliveredTurn,
                   actionStarted, actionTaskState, actionRuns, externalLanded,
                   waitCheckActive, waitWakeSeq, waitSeenWake, cancelQueued,
                   recordedOutcome, released, stoppedPosted, postWrites,
                   workerLive, inFlightResults, orphanedRun, briefAfterStop,
                   lostWaitWake, staleCancelLoop>>

\* Failed host.release retries later without marking released or posting stopped.
FailRelease ==
    /\ workerLive
    /\ status \in {"stopped", "finished"}
    /\ ~bgAlive
    /\ ~released
    /\ UNCHANGED vars

\* Failed host.post rolls back its transaction (0 writes committed unless AllowPartialPostCommit = TRUE).
FailTerminalPost ==
    /\ workerLive
    /\ status = "stopped"
    /\ ~bgAlive
    /\ released
    /\ ~stoppedPosted
    /\ postWrites < 1
    /\ postWrites' = IF AllowPartialPostCommit THEN postWrites + 1 ELSE postWrites
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, inboxUnread, msgAckedTurn, msgDeliveredTurn,
                   actionStarted, actionTaskState, actionRuns, externalLanded,
                   waitCheckActive, waitWakeSeq, waitSeenWake, cancelQueued,
                   recordedOutcome, bgAlive, released, stoppedPosted, workerLive,
                   inFlightResults, orphanedRun, briefAfterStop, lostWaitWake,
                   staleCancelLoop>>

\* The cleanup has ended: it succeeded, or it was given up after its last try and the report says so.
CompleteRelease ==
    /\ workerLive
    /\ status \in {"stopped", "finished"}
    /\ ~bgAlive
    /\ ~released
    /\ ~cancelQueued
    /\ released' = TRUE
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, inboxUnread, msgAckedTurn, msgDeliveredTurn,
                   actionStarted, actionTaskState, actionRuns, externalLanded,
                   waitCheckActive, waitWakeSeq, waitSeenWake, cancelQueued,
                   recordedOutcome, bgAlive, stoppedPosted, postWrites,
                   workerLive, inFlightResults, orphanedRun, briefAfterStop,
                   lostWaitWake, staleCancelLoop>>

CommitTerminalPost ==
    /\ workerLive
    /\ status = "stopped"
    /\ released
    /\ ~stoppedPosted
    /\ postWrites < 2
    /\ stoppedPosted' = TRUE
    /\ postWrites' = postWrites + 1
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, inboxUnread, msgAckedTurn, msgDeliveredTurn,
                   actionStarted, actionTaskState, actionRuns, externalLanded,
                   waitCheckActive, waitWakeSeq, waitSeenWake, cancelQueued,
                   recordedOutcome, bgAlive, released, workerLive,
                   inFlightResults, orphanedRun, briefAfterStop, lostWaitWake,
                   staleCancelLoop>>

Crash ==
    /\ workerLive
    /\ workerLive' = FALSE
    /\ waitCheckActive' = FALSE
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, inboxUnread, msgAckedTurn, msgDeliveredTurn,
                   actionStarted, actionTaskState, actionRuns, externalLanded,
                   waitWakeSeq, waitSeenWake, cancelQueued, recordedOutcome,
                   bgAlive, released, stoppedPosted, postWrites, inFlightResults,
                   orphanedRun, briefAfterStop, lostWaitWake, staleCancelLoop>>

Recover ==
    /\ ~workerLive
    /\ workerLive' = TRUE
    /\ UNCHANGED <<status, turn, plan, pendingPlan, stepKind, agentStage,
                   reportedTurn, inboxUnread, msgAckedTurn, msgDeliveredTurn,
                   actionStarted, actionTaskState, actionRuns, externalLanded,
                   waitCheckActive, waitWakeSeq, waitSeenWake, cancelQueued,
                   recordedOutcome, bgAlive, released, stoppedPosted, postWrites,
                   inFlightResults, orphanedRun, briefAfterStop, lostWaitWake,
                   staleCancelLoop>>

Next ==
    \/ AdmitBrief
    \/ SendMessage
    \/ AgentReadsMessage
    \/ FinishStep
    \/ YieldWithoutResult
    \/ StartAction
    \/ ActionLandsExternally
    \/ ActionTaskDied
    \/ RecoverDeadActionTask
    \/ BeginWaitCheck
    \/ WakeWait
    \/ FinishWaitCheckPending
    \/ FinishWaitCheckDone
    \/ RequestStop
    \/ ProposePlan
    \/ \E res \in inFlightResults : SettleCurrentTurn(res)
    \/ \E res \in inFlightResults : DropStaleResult(res)
    \/ CancelAndSettleStop
    \/ StaleCancelAfterStop
    \/ EndOwnedWork
    \/ FailRelease
    \/ FailTerminalPost
    \/ CompleteRelease
    \/ CommitTerminalPost
    \/ Crash
    \/ Recover

Spec == Init /\ [][Next]_vars

\* --- Safety Invariants ---

NoLostAckedMessage == (reportedTurn = turn /\ msgAckedTurn = turn) => (msgDeliveredTurn = turn)
NoOrphanedRun == ~orphanedRun
NoBriefAfterStop == ~briefAfterStop
NoLostWaitWake == ~lostWaitWake
NoStaleCancelLoop == ~staleCancelLoop
PostAppearsAtMostOnce == postWrites <= 1
StopEndsWorkBeforePosting == stoppedPosted => (~bgAlive /\ released)
StopRecordsRealOutcome == (status = "stopped" /\ stepKind = "action" /\ externalLanded) => (recordedOutcome[turn] = "done")
DeadActionPreservesLandedWork == (actionTaskState = "terminal" /\ stepKind = "action" /\ externalLanded) => (recordedOutcome[turn] = "done")
NoDoubleActionRun == \A t \in Turns : actionRuns[t] <= 1
NoStaleSettlement == \A t \in Turns : (t > turn) => (recordedOutcome[t] = "NONE")
NoDanglingPendingPlan == (status \in {"stopping", "stopped", "finished"}) => (pendingPlan = 0)

=============================================================================
