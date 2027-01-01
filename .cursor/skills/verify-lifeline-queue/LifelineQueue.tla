---- MODULE LifelineQueue ----
EXTENDS Naturals, Sequences, TLC

CONSTANTS Msgs, NONE
VARIABLES queue, active, promoting, cancelPromoting, steerPhase, msgStatus,
          executedCount, doubleSettled, observerOverlap, native, engineReady, subscribed
vars == <<queue, active, promoting, cancelPromoting, steerPhase, msgStatus,
          executedCount, doubleSettled, observerOverlap, native, engineReady, subscribed>>

InSeq(x, s) == \E i \in 1..Len(s) : s[i] = x
Ending(status) == \E m \in Msgs : status[m] = "ending"
Running == \E m \in Msgs : msgStatus[m] = "running"

Init ==
  /\ queue = <<>>
  /\ active = FALSE
  /\ promoting = NONE
  /\ cancelPromoting = {}
  /\ steerPhase = "idle"
  /\ msgStatus = [m \in Msgs |-> "new"]
  /\ executedCount = [m \in Msgs |-> 0]
  /\ doubleSettled = FALSE
  /\ observerOverlap = FALSE
  /\ native = "none"
  /\ engineReady \in BOOLEAN
  /\ subscribed = engineReady

BindEngine ==
  /\ ~engineReady
  /\ engineReady' = TRUE
  /\ subscribed' = TRUE
  /\ UNCHANGED <<queue, active, promoting, cancelPromoting, steerPhase, msgStatus,
                 executedCount, doubleSettled, observerOverlap, native>>

NativeHeld == subscribed /\ native \in {"awake", "reserved"}
Busy == active \/ NativeHeld

EnterTurn(m, status) ==
  /\ active' = TRUE
  /\ msgStatus' = [status EXCEPT ![m] = "running"]
  /\ executedCount' = [executedCount EXCEPT ![m] = @ + 1]
  /\ observerOverlap' = (observerOverlap \/ Ending(status))

DrainNext(q, status, foreground, background, held) ==
  IF ~foreground /\ ~background /\ held = NONE /\ Len(q) > 0
  THEN /\ queue' = Tail(q)
       /\ EnterTurn(Head(q), status)
  ELSE /\ active' = foreground
       /\ queue' = q
       /\ msgStatus' = status
       /\ UNCHANGED <<executedCount, observerOverlap>>

SendTurn(m) ==
  /\ UNCHANGED <<engineReady, subscribed>>
  /\ engineReady
  /\ msgStatus[m] = "new"
  /\ IF Busy \/ Len(queue) > 0
     THEN /\ queue' = Append(queue, m)
          /\ msgStatus' = [msgStatus EXCEPT ![m] = "queued"]
          /\ UNCHANGED <<active, executedCount, observerOverlap>>
     ELSE /\ queue' = queue
          /\ EnterTurn(m, msgStatus)
  /\ UNCHANGED <<promoting, cancelPromoting, steerPhase, doubleSettled, native>>

StartPromote(m) ==
  /\ UNCHANGED <<engineReady, subscribed>>
  /\ promoting = NONE /\ steerPhase = "idle" /\ Busy /\ InSeq(m, queue)
  /\ promoting' = m /\ steerPhase' = "in_flight"
  /\ UNCHANGED <<queue, active, cancelPromoting, msgStatus, executedCount,
                 doubleSettled, observerOverlap, native>>

EngineAcceptSteer ==
  /\ UNCHANGED <<engineReady, subscribed>>
  /\ promoting # NONE /\ steerPhase = "in_flight" /\ Busy
  /\ steerPhase' = "accepted"
  /\ executedCount' = [executedCount EXCEPT ![promoting] = @ + 1]
  /\ UNCHANGED <<queue, active, promoting, cancelPromoting, msgStatus,
                 doubleSettled, observerOverlap, native>>

EngineRejectSteer ==
  /\ UNCHANGED <<engineReady, subscribed>>
  /\ promoting # NONE /\ steerPhase = "in_flight"
  /\ steerPhase' = "rejected"
  /\ UNCHANGED <<queue, active, promoting, cancelPromoting, msgStatus,
                 executedCount, doubleSettled, observerOverlap, native>>

FinishPromote ==
  /\ UNCHANGED <<engineReady, subscribed>>
  /\ promoting # NONE /\ steerPhase \in {"accepted", "rejected"}
  /\ LET m == promoting
         accepted == steerPhase = "accepted"
         settle == InSeq(m, queue) /\ (accepted \/ m \in cancelPromoting)
         q == IF settle THEN SelectSeq(queue, LAMBDA e : e # m) ELSE queue
         outcome == IF accepted THEN "steered" ELSE "cancelled"
         status == IF settle THEN [msgStatus EXCEPT ![m] = outcome] ELSE msgStatus
     IN /\ cancelPromoting' = cancelPromoting \ {m}
        /\ doubleSettled' = (doubleSettled \/ (accepted /\ ~InSeq(m, queue)))
        /\ DrainNext(q, status, active, NativeHeld, NONE)
  /\ promoting' = NONE /\ steerPhase' = "idle"
  /\ UNCHANGED native

RemoveQueued(m) ==
  /\ UNCHANGED <<engineReady, subscribed>>
  /\ InSeq(m, queue) /\ promoting # m
  /\ queue' = SelectSeq(queue, LAMBDA e : e # m)
  /\ msgStatus' = [msgStatus EXCEPT ![m] = "cancelled"]
  /\ UNCHANGED <<active, promoting, cancelPromoting, steerPhase,
                 executedCount, doubleSettled, observerOverlap, native>>

StopTurnClearQueue ==
  /\ UNCHANGED <<engineReady, subscribed>>
  /\ Len(queue) > 0
  /\ LET retained == SelectSeq(queue, LAMBDA e : e = promoting)
         cancelled(m) == InSeq(m, queue) /\ m # promoting
     IN /\ queue' = retained
        /\ msgStatus' = [m \in Msgs |-> IF cancelled(m) THEN "cancelled" ELSE msgStatus[m]]
        /\ cancelPromoting' = IF promoting # NONE /\ InSeq(promoting, queue)
                              THEN cancelPromoting \cup {promoting} ELSE cancelPromoting
  /\ UNCHANGED <<active, promoting, steerPhase, executedCount, doubleSettled,
                 observerOverlap, native>>

TurnFinishEnterFinally(m) ==
  /\ UNCHANGED <<engineReady, subscribed>>
  /\ msgStatus[m] = "running"
  /\ msgStatus' = [msgStatus EXCEPT ![m] = "ending"]
  /\ UNCHANGED <<queue, active, promoting, cancelPromoting, steerPhase,
                 executedCount, doubleSettled, observerOverlap, native>>

TurnFinishAfterObservers(m) ==
  /\ UNCHANGED <<engineReady, subscribed>>
  /\ msgStatus[m] = "ending"
  /\ DrainNext(queue, [msgStatus EXCEPT ![m] = "done"], FALSE, NativeHeld, promoting)
  /\ UNCHANGED <<promoting, cancelPromoting, steerPhase, doubleSettled, native>>

DeferNative ==
  /\ UNCHANGED <<engineReady, subscribed>>
  /\ native = "none" /\ Running
  /\ native' = "deferred"
  /\ UNCHANGED <<queue, active, promoting, cancelPromoting, steerPhase, msgStatus,
                 executedCount, doubleSettled, observerOverlap>>

NativeWake ==
  /\ UNCHANGED <<engineReady, subscribed>>
  /\ native \in {"deferred", "reserved"} /\ ~Running
  /\ native' = "awake"
  /\ UNCHANGED <<queue, active, promoting, cancelPromoting, steerPhase, msgStatus,
                 executedCount, doubleSettled, observerOverlap>>

NativeReserve ==
  /\ UNCHANGED <<engineReady, subscribed>>
  /\ native \in {"deferred", "awake"} /\ ~Running
  /\ native' = "reserved"
  /\ UNCHANGED <<queue, active, promoting, cancelPromoting, steerPhase, msgStatus,
                 executedCount, doubleSettled, observerOverlap>>

NativeSleep ==
  /\ UNCHANGED <<engineReady, subscribed>>
  /\ native \in {"awake", "reserved"}
  /\ native' = "slept"
  /\ IF NativeHeld
     THEN DrainNext(queue, msgStatus, active, FALSE, promoting)
     ELSE UNCHANGED <<queue, active, msgStatus, executedCount, observerOverlap>>
  /\ UNCHANGED <<promoting, cancelPromoting, steerPhase, doubleSettled>>

Quiescent ==
  /\ ~active /\ ~Ending(msgStatus) /\ native \in {"none", "slept"}
  /\ promoting = NONE /\ cancelPromoting = {} /\ steerPhase = "idle"
  /\ Len(queue) = 0
  /\ \A m \in Msgs : msgStatus[m] \in {"done", "steered", "cancelled"}
  /\ UNCHANGED vars

Next ==
  \/ \E m \in Msgs : SendTurn(m)
  \/ \E m \in Msgs : StartPromote(m)
  \/ EngineAcceptSteer \/ EngineRejectSteer \/ FinishPromote
  \/ \E m \in Msgs : RemoveQueued(m)
  \/ StopTurnClearQueue
  \/ \E m \in Msgs : TurnFinishEnterFinally(m)
  \/ \E m \in Msgs : TurnFinishAfterObservers(m)
  \/ BindEngine \/ DeferNative \/ NativeWake \/ NativeReserve \/ NativeSleep \/ Quiescent

Spec == Init /\ [][Next]_vars
NoSilentDrop == \A m \in Msgs : (msgStatus[m] = "queued") <=> InSeq(m, queue)
AtMostOnceExecution == \A m \in Msgs : executedCount[m] <= 1
NoExecuteAfterCancel == \A m \in Msgs : msgStatus[m] = "cancelled" => executedCount[m] = 0
AtMostOneOutcome == ~doubleSettled
NoTurnOverlap == ~observerOverlap
NoStartWhileNativeBusy == ~(Running /\ native = "awake")
SubscriptionReady == engineReady => subscribed
NoStartWhileReserved == ~(Running /\ native = "reserved")
QueueHasOwner == Len(queue) > 0 => (Busy \/ promoting # NONE)
====
