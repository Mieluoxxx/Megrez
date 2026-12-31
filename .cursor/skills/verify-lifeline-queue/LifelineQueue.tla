---- MODULE LifelineQueue ----
EXTENDS Naturals, Sequences, TLC

\* Models a single lifeline in packages/core/src/lifeline.ts.
\* Covers: sendTurn, enqueueTurn, promoteQueuedToSteer (with cancelPromoting),
\* removeQueued, stopTurn({ clearQueue: true }), executeTurn (finally awaiting
\* observers.onTurnEnd before deleting activeLifelines), and drainPendingQueue.
\*
\* Intentionally abstracted away:
\* - Persistence/SQLite mirror (this.chatIndex.enqueuePending / removePending)
\* - Multiple independent lifelineKeys (keys do not share queue or promoting state)
\* - Engine internals beyond accepting or rejecting an in-flight steer prompt
\* - Multi-observer fanout details (collapsed into one async onTurnEnd window)

CONSTANTS Msgs, NONE

VARIABLES
  queue,                 \* Seq(Msgs): pendingQueues.get(key)
  active,                \* BOOLEAN: activeLifelines.has(key)
  onTurnEndPending,      \* BOOLEAN: inside executeTurn finally awaiting observers.onTurnEnd
  activeTurnMsg,         \* Msgs \cup {NONE}: message currently running in executeTurn
  promoting,             \* Msgs \cup {NONE}: promoting.get(key)
  cancelPromoting,       \* SUBSET Msgs: in-flight steer items marked by stopTurn({ clearQueue: true })
  steerPhase,            \* {"idle", "in_flight", "accepted", "rejected"}
  msgStatus,             \* [Msgs -> {"new", "queued", "running", "done", "steered", "cancelled"}]
  executedCount,         \* [Msgs -> Nat]: total engine executions (executeTurn + accepted steer)
  doubleSettled,         \* BOOLEAN: true if a message got both cancelled and accepted/steered
  observerOverlap        \* BOOLEAN: true if a turn started while previous onTurnEnd was pending

vars == <<
  queue, active, onTurnEndPending, activeTurnMsg, promoting, cancelPromoting,
  steerPhase, msgStatus, executedCount, doubleSettled, observerOverlap
>>

InSeq(x, s) == \E i \in 1..Len(s) : s[i] = x

RemoveFromSeq(x, s) ==
  SelectSeq(s, LAMBDA e : e # x)

Init ==
  /\ queue = <<>>
  /\ active = FALSE
  /\ onTurnEndPending = FALSE
  /\ activeTurnMsg = NONE
  /\ promoting = NONE
  /\ cancelPromoting = {}
  /\ steerPhase = "idle"
  /\ msgStatus = [m \in Msgs |-> "new"]
  /\ executedCount = [m \in Msgs |-> 0]
  /\ doubleSettled = FALSE
  /\ observerOverlap = FALSE

\* lifeline.ts sendTurn(req)
SendTurn(m) ==
  /\ msgStatus[m] = "new"
  /\ IF active \/ Len(queue) > 0
     THEN \* enqueueTurn
          /\ queue' = Append(queue, m)
          /\ msgStatus' = [msgStatus EXCEPT ![m] = "queued"]
          /\ UNCHANGED <<active, onTurnEndPending, activeTurnMsg, promoting, cancelPromoting,
                         steerPhase, executedCount, doubleSettled, observerOverlap>>
     ELSE \* executeTurn
          /\ active' = TRUE
          /\ activeTurnMsg' = m
          /\ msgStatus' = [msgStatus EXCEPT ![m] = "running"]
          /\ executedCount' = [executedCount EXCEPT ![m] = @ + 1]
          /\ observerOverlap' = (observerOverlap \/ onTurnEndPending)
          /\ UNCHANGED <<queue, onTurnEndPending, promoting, cancelPromoting, steerPhase, doubleSettled>>

\* lifeline.ts promoteQueuedToSteer(key, id) — starts awaiting steer()
StartPromote(m) ==
  /\ promoting = NONE
  /\ steerPhase = "idle"
  /\ active
  /\ InSeq(m, queue)
  /\ promoting' = m
  /\ steerPhase' = "in_flight"
  /\ UNCHANGED <<queue, active, onTurnEndPending, activeTurnMsg, cancelPromoting,
                 msgStatus, executedCount, doubleSettled, observerOverlap>>

\* engine accepts the in-flight steer (e.g., AGY/Mizar runs the prompt)
EngineAcceptSteer ==
  /\ promoting # NONE
  /\ steerPhase = "in_flight"
  /\ active
  /\ steerPhase' = "accepted"
  /\ executedCount' = [executedCount EXCEPT ![promoting] = @ + 1]
  /\ UNCHANGED <<queue, active, onTurnEndPending, activeTurnMsg, promoting, cancelPromoting,
                 msgStatus, doubleSettled, observerOverlap>>

\* engine rejects or fails the in-flight steer
EngineRejectSteer ==
  /\ promoting # NONE
  /\ steerPhase = "in_flight"
  /\ steerPhase' = "rejected"
  /\ UNCHANGED <<queue, active, onTurnEndPending, activeTurnMsg, promoting, cancelPromoting,
                 msgStatus, executedCount, doubleSettled, observerOverlap>>

\* lifeline.ts promoteQueuedToSteer finally block
FinishPromote ==
  /\ promoting # NONE
  /\ steerPhase \in {"accepted", "rejected"}
  /\ LET m == promoting
         cancelOnReject == m \in cancelPromoting
     IN
     /\ cancelPromoting' = cancelPromoting \ {m}
     /\ IF steerPhase = "accepted"
        THEN IF InSeq(m, queue)
             THEN /\ queue' = RemoveFromSeq(m, queue)
                  /\ msgStatus' = [msgStatus EXCEPT ![m] = "steered"]
                  /\ UNCHANGED doubleSettled
             ELSE /\ UNCHANGED <<queue, msgStatus>>
                  /\ doubleSettled' = TRUE
        ELSE IF cancelOnReject
             THEN IF InSeq(m, queue)
                  THEN /\ queue' = RemoveFromSeq(m, queue)
                       /\ msgStatus' = [msgStatus EXCEPT ![m] = "cancelled"]
                       /\ UNCHANGED doubleSettled
                  ELSE UNCHANGED <<queue, msgStatus, doubleSettled>>
             ELSE UNCHANGED <<queue, msgStatus, doubleSettled>>
  /\ promoting' = NONE
  /\ steerPhase' = "idle"
  /\ UNCHANGED <<active, onTurnEndPending, activeTurnMsg, executedCount, observerOverlap>>

\* lifeline.ts removeQueued(key, id) — guards promoting === item
RemoveQueued(m) ==
  /\ InSeq(m, queue)
  /\ promoting # m
  /\ queue' = RemoveFromSeq(m, queue)
  /\ msgStatus' = [msgStatus EXCEPT ![m] = "cancelled"]
  /\ UNCHANGED <<active, onTurnEndPending, activeTurnMsg, promoting, cancelPromoting,
                 steerPhase, executedCount, doubleSettled, observerOverlap>>

\* lifeline.ts stopTurn(key, { clearQueue: true })
\* Retains promoting item in queue and marks it in cancelPromoting so it settles
\* as "steered" if the engine accepted it or "cancelled" if rejected.
StopTurnClearQueue ==
  /\ Len(queue) > 0
  /\ LET retained == SelectSeq(queue, LAMBDA e : e = promoting)
         cancelled(m) == InSeq(m, queue) /\ m # promoting
     IN
     /\ queue' = retained
     /\ msgStatus' = [m \in Msgs |->
          IF cancelled(m) THEN "cancelled" ELSE msgStatus[m]]
     /\ cancelPromoting' =
          IF promoting # NONE /\ InSeq(promoting, queue)
          THEN cancelPromoting \cup {promoting}
          ELSE cancelPromoting
  /\ UNCHANGED <<active, onTurnEndPending, activeTurnMsg, promoting,
                 steerPhase, executedCount, doubleSettled, observerOverlap>>

\* lifeline.ts executeTurn finally enters observers.onTurnEnd while STILL holding activeLifelines
TurnFinishEnterFinally ==
  /\ active
  /\ ~onTurnEndPending
  /\ activeTurnMsg # NONE
  /\ onTurnEndPending' = TRUE
  /\ msgStatus' = [msgStatus EXCEPT ![activeTurnMsg] = "done"]
  /\ activeTurnMsg' = NONE
  /\ UNCHANGED <<queue, active, promoting, cancelPromoting, steerPhase,
                 executedCount, doubleSettled, observerOverlap>>

\* lifeline.ts executeTurn finally releases activeLifelines AFTER observers.onTurnEnd finishes
TurnFinishAfterObservers ==
  /\ onTurnEndPending
  /\ onTurnEndPending' = FALSE
  /\ active' = FALSE
  /\ UNCHANGED <<queue, activeTurnMsg, promoting, cancelPromoting, steerPhase,
                 msgStatus, executedCount, doubleSettled, observerOverlap>>

\* lifeline.ts drainPendingQueue shifts head and synchronously enters executeTurn
DrainNext ==
  /\ ~active
  /\ ~onTurnEndPending
  /\ promoting = NONE
  /\ Len(queue) > 0
  /\ LET m == Head(queue) IN
     /\ queue' = Tail(queue)
     /\ active' = TRUE
     /\ activeTurnMsg' = m
     /\ msgStatus' = [msgStatus EXCEPT ![m] = "running"]
     /\ executedCount' = [executedCount EXCEPT ![m] = @ + 1]
  /\ UNCHANGED <<onTurnEndPending, promoting, cancelPromoting, steerPhase, doubleSettled, observerOverlap>>

\* Normal completion: every message settled and no background work remains.
\* Keeping TLC deadlock checking enabled ensures any stuck queue or promote loop is caught.
Quiescent ==
  /\ ~active
  /\ ~onTurnEndPending
  /\ promoting = NONE
  /\ cancelPromoting = {}
  /\ steerPhase = "idle"
  /\ Len(queue) = 0
  /\ \A m \in Msgs : msgStatus[m] \in {"done", "steered", "cancelled"}
  /\ UNCHANGED vars

Next ==
  \/ \E m \in Msgs : SendTurn(m)
  \/ \E m \in Msgs : StartPromote(m)
  \/ EngineAcceptSteer
  \/ EngineRejectSteer
  \/ FinishPromote
  \/ \E m \in Msgs : RemoveQueued(m)
  \/ StopTurnClearQueue
  \/ TurnFinishEnterFinally
  \/ TurnFinishAfterObservers
  \/ DrainNext
  \/ Quiescent

Spec == Init /\ [][Next]_vars

\* ---- Safety Invariants ----

\* Every message settled as "queued" must actually remain in queue; no message vanishes silently.
NoSilentDrop ==
  \A m \in Msgs :
    (msgStatus[m] = "queued") <=> InSeq(m, queue)

\* No message is executed more than once by the engine.
AtMostOnceExecution ==
  \A m \in Msgs : executedCount[m] <= 1

\* A message reported as cancelled to the caller must never have been executed by the engine.
NoExecuteAfterCancel ==
  \A m \in Msgs : msgStatus[m] = "cancelled" => executedCount[m] = 0

\* A single queued item must never receive conflicting cancelled and accepted/steered outcomes.
AtMostOneOutcome ==
  ~doubleSettled

\* A new turn must not start while the previous turn's onTurnEnd observers are still running.
NoTurnOverlap ==
  ~observerOverlap

====
