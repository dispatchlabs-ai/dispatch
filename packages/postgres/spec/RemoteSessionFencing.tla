------------------------ MODULE RemoteSessionFencing ------------------------
(*
 * Bounded formal model of Dispatch's PostgreSQL remote session fencing protocol
 * in packages/postgres/src/storage.ts:
 *   - claimRemoteSession(sessionId)
 *   - remoteMutation({ attemptId, sessionId, sequence, method, batches })
 *   - retireRemoteSession(sessionId, { openIntent })
 *
 * Precondition modeled directly from the contract:
 *   RetireSession(e, openIntent) is only invoked after the operator has proven
 *   executor e's process/container is stopped (execState[e] = "stopped").
 *
 * Delayed/replayed network packets from stopped or fenced executors remain in
 * `inFlight` and may arrive at any later time (even after retirement & takeover).
 *
 * Mutation flags (both FALSE in RemoteSessionFencing.cfg) let TLC verify that
 * the invariants actually catch real bugs when guards are weakened:
 *   - AllowUnsafeOpenIntent : omit the `~(dbOwner.session /= "NONE" /\ ~dbOwner.closed)` guard
 *   - AllowBlindReplay      : omit receipt `(sequence, hash)` deduplication
 *)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
    Executors,              \* Set of unique executor session IDs, e.g. {"e1", "e2", "e3"}
    Ops,                    \* Abstract mutation payload hashes, e.g. {"h1", "h2"}
    MaxSeq,                 \* Bound on per-session mutation sequence, e.g. 2
    AllowUnsafeOpenIntent,  \* Mutant switch: FALSE for real code
    AllowBlindReplay        \* Mutant switch: FALSE for real code

NONE == "NONE"

NoOwner == [session |-> NONE, closed |-> TRUE, seq |-> 0, hash |-> NONE, result |-> 0]
NoPending == [seq |-> 0, hash |-> NONE]

VARIABLES
    dbOwner,                \* dispatch_pi.storage_sessions row (NoOwner when absent)
    dbRetired,              \* Subset of Executors in dispatch_pi.retired_sessions
    dbCommitLog,            \* Seq of [session, seq, hash] representing committed writes
    execState,              \* [Executors -> {"idle", "opening", "active", "fenced", "stopped"}]
    execSeq,                \* [Executors -> 0..MaxSeq] last acknowledged sequence
    pending,                \* [Executors -> [seq, hash]] (NoPending when none unacked)
    inFlight,               \* Set of [session, seq, hash] packets possibly still in transit
    retiredCommitViolation, \* Ghost flag: TRUE if a retired session ever commits a new write
    closedCommitViolation   \* Ghost flag: TRUE if a closed session ever commits a new write

vars == <<dbOwner, dbRetired, dbCommitLog, execState, execSeq, pending, inFlight,
          retiredCommitViolation, closedCommitViolation>>

TypeOK ==
    /\ dbOwner \in [session: Executors \cup {NONE},
                    closed: BOOLEAN,
                    seq: 0..MaxSeq,
                    hash: Ops \cup {NONE},
                    result: 0..Len(dbCommitLog)]
    /\ dbRetired \subseteq Executors
    /\ execState \in [Executors -> {"idle", "opening", "active", "fenced", "stopped"}]
    /\ execSeq \in [Executors -> 0..MaxSeq]
    /\ pending \in [Executors -> [seq: 0..MaxSeq, hash: Ops \cup {NONE}]]
    /\ inFlight \subseteq [session: Executors, seq: 1..MaxSeq, hash: Ops]
    /\ retiredCommitViolation \in BOOLEAN
    /\ closedCommitViolation \in BOOLEAN

Init ==
    /\ dbOwner = NoOwner
    /\ dbRetired = {}
    /\ dbCommitLog = <<>>
    /\ execState = [e \in Executors |-> "idle"]
    /\ execSeq = [e \in Executors |-> 0]
    /\ pending = [e \in Executors |-> NoPending]
    /\ inFlight = {}
    /\ retiredCommitViolation = FALSE
    /\ closedCommitViolation = FALSE

\* Executor records open intent before invoking claimRemoteSession(e).
StartOpen(e) ==
    /\ execState[e] = "idle"
    /\ execState' = [execState EXCEPT ![e] = "opening"]
    /\ UNCHANGED <<dbOwner, dbRetired, dbCommitLog, execSeq, pending, inFlight,
                   retiredCommitViolation, closedCommitViolation>>

\* claimRemoteSession(e) in storage.ts lines 418-431.
ClaimSession(e) ==
    /\ execState[e] \in {"opening", "active"}
    /\ e \notin dbRetired
    /\ \/ \* Idempotent retry while sequence = 0 and still open.
          /\ dbOwner.session = e
          /\ ~dbOwner.closed
          /\ dbOwner.seq = 0
          /\ execState' = [execState EXCEPT ![e] = "active"]
          /\ UNCHANGED <<dbOwner, dbRetired>>
       \/ \* Fresh claim when unowned or previous owner is closed.
          /\ (dbOwner.session = NONE \/ dbOwner.closed)
          /\ dbRetired' = (IF dbOwner.session /= NONE THEN dbRetired \cup {dbOwner.session} ELSE dbRetired)
          /\ dbOwner' = [session |-> e, closed |-> FALSE, seq |-> 0, hash |-> NONE, result |-> 0]
          /\ execState' = [execState EXCEPT ![e] = "active"]
    /\ UNCHANGED <<dbCommitLog, execSeq, pending, inFlight,
                   retiredCommitViolation, closedCommitViolation>>

\* Active executor submits its next mutation (at most one unacknowledged at a time).
SendMutation(e, h) ==
    /\ execState[e] = "active"
    /\ pending[e].seq = 0
    /\ execSeq[e] < MaxSeq
    /\ LET req == [session |-> e, seq |-> execSeq[e] + 1, hash |-> h]
       IN /\ pending' = [pending EXCEPT ![e] = [seq |-> req.seq, hash |-> req.hash]]
          /\ inFlight' = inFlight \cup {req}
    /\ UNCHANGED <<dbOwner, dbRetired, dbCommitLog, execSeq, execState,
                   retiredCommitViolation, closedCommitViolation>>

\* Network retry of an unacknowledged mutation (e.g., after transient drop).
RetryMutation(e) ==
    /\ execState[e] = "active"
    /\ pending[e].seq > 0
    /\ inFlight' = inFlight \cup {[session |-> e, seq |-> pending[e].seq, hash |-> pending[e].hash]}
    /\ UNCHANGED <<dbOwner, dbRetired, dbCommitLog, execSeq, execState, pending,
                   retiredCommitViolation, closedCommitViolation>>

\* remoteMutation(req) executing atomically in Postgres (storage.ts lines 454-477).
\* Packet m may arrive late even after e is fenced, stopped, or retired.
DeliverMutation(m) ==
    /\ m \in inFlight
    /\ dbOwner.session = m.session
    /\ \/ \* Exact receipt replay: returns cached receipt, writes nothing new.
          /\ ~AllowBlindReplay
          /\ dbOwner.seq = m.seq
          /\ dbOwner.hash = m.hash
          /\ IF execState[m.session] = "active" /\
                pending[m.session].seq = m.seq /\
                pending[m.session].hash = m.hash
             THEN /\ execSeq' = [execSeq EXCEPT ![m.session] = m.seq]
                  /\ pending' = [pending EXCEPT ![m.session] = NoPending]
             ELSE UNCHANGED <<execSeq, pending>>
          /\ UNCHANGED <<dbOwner, dbRetired, dbCommitLog, execState, inFlight,
                         retiredCommitViolation, closedCommitViolation>>
       \/ \* Fresh commit: must be open and next monotonic sequence (unless mutant omits guard).
          /\ ((~dbOwner.closed /\ m.seq = dbOwner.seq + 1) \/
              (AllowBlindReplay /\ ~dbOwner.closed /\ m.seq <= dbOwner.seq + 1))
          /\ LET newLog == Append(dbCommitLog, m)
             IN /\ dbCommitLog' = newLog
                /\ dbOwner' = [dbOwner EXCEPT !.seq = m.seq, !.hash = m.hash, !.result = Len(newLog)]
                /\ retiredCommitViolation' = (retiredCommitViolation \/ m.session \in dbRetired)
                /\ closedCommitViolation' = (closedCommitViolation \/ dbOwner.closed)
                /\ IF execState[m.session] = "active" /\
                      pending[m.session].seq = m.seq /\
                      pending[m.session].hash = m.hash
                   THEN /\ execSeq' = [execSeq EXCEPT ![m.session] = m.seq]
                        /\ pending' = [pending EXCEPT ![m.session] = NoPending]
                   ELSE UNCHANGED <<execSeq, pending>>
                /\ UNCHANGED <<dbRetired, execState, inFlight>>

\* Dropped reply / uncertain COMMIT: executor fences itself and keeps pending unacked.
DropReplyAndFence(e) ==
    /\ execState[e] = "active"
    /\ pending[e].seq > 0
    /\ execState' = [execState EXCEPT ![e] = "fenced"]
    /\ UNCHANGED <<dbOwner, dbRetired, dbCommitLog, execSeq, pending, inFlight,
                   retiredCommitViolation, closedCommitViolation>>

\* Clean close with no unacknowledged mutation: closes DB session and stops executor.
CleanClose(e) ==
    /\ execState[e] = "active"
    /\ pending[e].seq = 0
    /\ dbOwner.session = e
    /\ ~dbOwner.closed
    /\ dbOwner' = [dbOwner EXCEPT !.closed = TRUE]
    /\ execState' = [execState EXCEPT ![e] = "stopped"]
    /\ UNCHANGED <<dbRetired, dbCommitLog, execSeq, pending, inFlight,
                   retiredCommitViolation, closedCommitViolation>>

\* Process dies or operator confirms container stopped.
StopExecutor(e) ==
    /\ execState[e] \in {"opening", "active", "fenced"}
    /\ execState' = [execState EXCEPT ![e] = "stopped"]
    /\ UNCHANGED <<dbOwner, dbRetired, dbCommitLog, execSeq, pending, inFlight,
                   retiredCommitViolation, closedCommitViolation>>

\* retireRemoteSession(e, { openIntent }) in storage.ts lines 434-444.
\* Operator precondition: execState[e] = "stopped".
RetireSession(e, openIntent) ==
    /\ execState[e] = "stopped"
    /\ \/ dbOwner.session = e
       \/ (openIntent /\ (AllowUnsafeOpenIntent \/ dbOwner.session = NONE \/ dbOwner.closed))
    /\ dbRetired' = dbRetired \cup {e}
    /\ dbOwner' = (IF dbOwner.session = e \/ AllowUnsafeOpenIntent
                   THEN [dbOwner EXCEPT !.closed = TRUE]
                   ELSE dbOwner)
    /\ UNCHANGED <<dbCommitLog, execSeq, execState, pending, inFlight,
                   retiredCommitViolation, closedCommitViolation>>

Next ==
    \/ \E e \in Executors : StartOpen(e)
    \/ \E e \in Executors : ClaimSession(e)
    \/ \E e \in Executors, h \in Ops : SendMutation(e, h)
    \/ \E e \in Executors : RetryMutation(e)
    \/ \E m \in inFlight : DeliverMutation(m)
    \/ \E e \in Executors : DropReplyAndFence(e)
    \/ \E e \in Executors : CleanClose(e)
    \/ \E e \in Executors : StopExecutor(e)
    \/ \E e \in Executors, oi \in BOOLEAN : RetireSession(e, oi)

Spec == Init /\ [][Next]_vars

\* --- Safety invariants ---

\* No (session, seq) pair is ever committed more than once.
NoDoubleCommit ==
    \A i, j \in 1..Len(dbCommitLog) :
        (i /= j) => (dbCommitLog[i].session /= dbCommitLog[j].session \/
                     dbCommitLog[i].seq /= dbCommitLog[j].seq)

\* No executor may ever commit after being retired.
NoCommitAfterRetire == ~retiredCommitViolation

\* No executor may ever commit into a closed session.
NoCommitAfterClose == ~closedCommitViolation

\* At most one active executor can hold an unclosed DB session, and it must not be retired.
SingleLiveOwner ==
    (dbOwner.session /= NONE /\ ~dbOwner.closed) =>
        /\ dbOwner.session \notin dbRetired
        /\ \A e \in Executors : (e /= dbOwner.session) => execState[e] /= "active"

\* Active executors are never in dbRetired.
ActiveNeverRetired ==
    \A e \in Executors : execState[e] = "active" => e \notin dbRetired

\* Per-session committed sequence numbers are strictly increasing.
MonotonicPerSessionSeq ==
    \A i, j \in 1..Len(dbCommitLog) :
        (i < j /\ dbCommitLog[i].session = dbCommitLog[j].session) =>
            dbCommitLog[i].seq < dbCommitLog[j].seq

Safety ==
    /\ TypeOK
    /\ NoDoubleCommit
    /\ NoCommitAfterRetire
    /\ NoCommitAfterClose
    /\ SingleLiveOwner
    /\ ActiveNeverRetired
    /\ MonotonicPerSessionSeq

=============================================================================
