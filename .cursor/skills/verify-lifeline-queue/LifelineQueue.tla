---- MODULE LifelineQueue ----
EXTENDS Naturals, Sequences, TLC

CONSTANTS Msgs, NONE
VARIABLES journal, uncertain, queue, active, promoting, cancelPromoting, steerPhase, msgStatus,
          executedCount, doubleSettled, observerOverlap, native, engineReady, subscribed
vars == <<journal, uncertain, queue, active, promoting, cancelPromoting, steerPhase, msgStatus,
          executedCount, doubleSettled, observerOverlap, native, engineReady, subscribed>>

InSeq(x, s) == \E i \in 1..Len(s) : s[i] = x
Ending(status) == \E m \in Msgs : status[m] = "ending"
Running == \E m \in Msgs : msgStatus[m] = "running"

Init ==
  /\ journal = <<>>
  /\ uncertain = {}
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

LoseSteerAck ==
  /\ promoting # NONE /\ steerPhase \in {"accepted", "rejected"}
  /\ steerPhase' = "unknown"
  /\ UNCHANGED <<queue, active, promoting, cancelPromoting, msgStatus,
                 executedCount, doubleSettled, observerOverlap, native, engineReady, subscribed>>

FinishPromote ==
  /\ UNCHANGED <<engineReady, subscribed>>
  /\ promoting # NONE /\ steerPhase \in {"accepted", "rejected", "unknown"}
  /\ LET m == promoting
         accepted == steerPhase = "accepted"
         lost == steerPhase = "unknown"
         settle == InSeq(m, queue) /\ (accepted \/ lost \/ m \in cancelPromoting)
         q == IF settle THEN SelectSeq(queue, LAMBDA e : e # m) ELSE queue
         outcome == IF lost THEN "unknown" ELSE IF accepted THEN "steered" ELSE "cancelled"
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
  /\ \A m \in Msgs : msgStatus[m] \in {"done", "steered", "cancelled", "failed", "unknown", "interrupted"}
  /\ UNCHANGED vars

Live ==
  \/ \E m \in Msgs : SendTurn(m)
  \/ \E m \in Msgs : StartPromote(m)
  \/ EngineAcceptSteer \/ EngineRejectSteer \/ LoseSteerAck \/ FinishPromote
  \/ \E m \in Msgs : RemoveQueued(m)
  \/ StopTurnClearQueue
  \/ \E m \in Msgs : TurnFinishEnterFinally(m)
  \/ \E m \in Msgs : TurnFinishAfterObservers(m)
  \/ BindEngine \/ DeferNative \/ NativeWake \/ NativeReserve \/ NativeSleep \/ Quiescent

Outstanding(status) == status \in {"queued", "running", "ending"}

Persist ==
  LET incoming == {m \in Msgs : msgStatus[m] = "new" /\ msgStatus'[m] = "queued"}
      rows == IF incoming = {} THEN journal ELSE Append(journal, CHOOSE m \in incoming : TRUE)
      lost == IF steerPhase' = "unknown" THEN {promoting'} ELSE {}
  IN /\ journal' = SelectSeq(rows, LAMBDA m : Outstanding(msgStatus'[m]))
     /\ uncertain' = uncertain \cup lost

Recover(finished) ==
  /\ engineReady /\ (Busy \/ Len(journal) > 0)
  /\ LET claimed == {m \in Msgs : InSeq(m, journal) /\ m \notin finished /\ (m = promoting \/ msgStatus[m] # "queued")}
         pending == {m \in Msgs : InSeq(m, journal) /\ m \notin (claimed \cup finished)}
     IN \E denied \in SUBSET pending :
          LET recovered == SelectSeq(journal, LAMBDA m : m \in pending \ denied)
              status == [m \in Msgs |-> CASE m \in finished -> "done"
                                          [] m \in claimed -> "unknown"
                                          [] m \in denied -> "failed"
                                          [] m \in pending -> "queued"
                                          [] Outstanding(msgStatus[m]) -> "interrupted"
                                          [] OTHER -> msgStatus[m]]
          IN /\ journal' = recovered
             /\ uncertain' = uncertain \cup claimed
             /\ DrainNext(recovered, status, FALSE, FALSE, NONE)
  /\ native' = "none" /\ promoting' = NONE /\ steerPhase' = "idle"
  /\ cancelPromoting' = {}
  /\ UNCHANGED <<engineReady, subscribed, doubleSettled>>

Restart == Recover({})

GracefulRestart ==
  /\ Ending(msgStatus) /\ promoting = NONE /\ ~NativeHeld
  /\ Recover({m \in Msgs : msgStatus[m] = "ending"})

Next == (Live /\ Persist) \/ Restart \/ GracefulRestart

DurableOrder ==
  /\ queue = SelectSeq(journal, LAMBDA m : msgStatus[m] = "queued")
  /\ \A i \in 1..Len(journal) : msgStatus[journal[i]] \in {"running", "ending"} => i = 1
NoBlindRetry == \A m \in uncertain :
  msgStatus[m] = "unknown" \/ (m = promoting /\ steerPhase = "unknown")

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
