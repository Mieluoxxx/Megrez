---
name: verify-lifeline-queue
description: Formally verify Megrez Lifeline queue, steer promotion, stop/cancel, and turn-lifecycle concurrency invariants in packages/core/src/lifeline.ts using TLA+/TLC. Use whenever changing sendTurn, enqueueTurn, promoteQueuedToSteer, removeQueued, stopTurn, executeTurn, drainPendingQueue, or steer/turn lifecycle ordering.
---

# Verify Lifeline Queue (Formal Verification)

This skill checks every interleaving of a single Lifeline's queue, steer promotion, cancellation, turn finish, observer teardown, and drain loop against `packages/core/src/lifeline.ts`.

Read every TLC result (pass or counterexample) with the pstack `/statechart` skill: on failure it renders the shortest counterexample in plain language; on pass it draws the system statechart.

## Coverage and sync commit

- **Sync commit:** `d359263` (main)
- **Covered code:**
  - `packages/core/src/lifeline.ts`:
    - `sendTurn`
    - `enqueueTurn`
    - `queueSummary`
    - `settleQueued`
    - `removeQueued`
    - `promoteQueuedToSteer` (including `cancelPromoting`)
    - `stopTurn` (retaining in-flight `promoting` item with `cancelPromoting`)
    - `executeTurn` (`finally` awaits `observers.onTurnEnd` before releasing `activeLifelines`)
    - `drainPendingQueue`
- **Advance the sync commit only after** you confirm `LifelineQueue.tla` still matches the covered functions at the new commit and rerun the checks.

## Check if your change touches covered code

```bash
git diff --stat d359263..HEAD -- packages/core/src/lifeline.ts
```

If any of the covered functions changed (or if `steer`, `activeLifelines`, `pendingQueues`, `promoting`, or `drainingLifelines` moved to another file), re-read those functions, update `LifelineQueue.tla` if the control flow changed, and rerun.

## Tool and why

- **Tool:** TLA+ / TLC (`tla2tools-v1.7.4.jar`, TLC 2.19) running on Homebrew OpenJDK 21 (`openjdk@21`).
- **Why:** Recent Megrez bugs (`ae303c3`, `0feeb99`, `c6d991d`, `54292a8`, `1e77c27`) are interleaving bugs across async boundaries. A small TLA+ model exhaustively checks every step order across two concurrent messages in under a second with zero test code added to the repo.

## Properties and harm

| Invariant | Plain-sentence promise | Harm if broken |
| --- | --- | --- |
| `NoSilentDrop` | Every message marked queued is actually in the queue until started, steered, or cancelled. | User messages disappear silently while the caller thinks they are waiting. |
| `AtMostOnceExecution` | Each submitted message is executed by the engine at most once. | Duplicate replies, duplicate tool calls, or wasted tokens. |
| `NoExecuteAfterCancel` | A message reported as cancelled to the caller is never executed by the engine. | User cancels a queued prompt, gets confirmation, and the bot still runs it. |
| `AtMostOneOutcome` | One queued message never receives conflicting `cancelled` and `accepted/steered` outcomes. | UI/caller state diverges from engine history after clearing the queue during steer. |
| `NoTurnOverlap` | A new turn never starts while the previous turn's `onTurnEnd` observers are still awaiting completion. | Status/observer cleanup from turn 1 collides with turn 2 execution. |

## Baseline status (at `d359263`)

All five invariants pass (TLC 2.19, `Msgs = {m1, m2}`, 155 states generated, 65 distinct states, 0s):

- **`NoSilentDrop`:** PASS
- **`AtMostOnceExecution`:** PASS
- **`NoExecuteAfterCancel`:** PASS (fixed: `stopTurn({ clearQueue: true })` now retains the in-flight `promoting` item and adds it to `cancelPromoting`)
- **`AtMostOneOutcome`:** PASS (fixed: same root cause; accepted steer settles as `steered`, rejected steer settles as `cancelled` via `cancelPromoting`)
- **`NoTurnOverlap`:** PASS (fixed: `executeTurn` `finally` now keeps `activeLifelines` held until all `observers.onTurnEnd` finish)

Previously at `c57ebf4` (before these fixes), `NoExecuteAfterCancel`, `AtMostOneOutcome`, and `NoTurnOverlap` all failed in TLC.

## Run the check

```bash
# Run all invariants (stops at the first failing finding)
.cursor/skills/verify-lifeline-queue/check.sh

# Run one invariant at a time
.cursor/skills/verify-lifeline-queue/check.sh --inv NoSilentDrop
.cursor/skills/verify-lifeline-queue/check.sh --inv AtMostOnceExecution
.cursor/skills/verify-lifeline-queue/check.sh --inv NoExecuteAfterCancel
.cursor/skills/verify-lifeline-queue/check.sh --inv AtMostOneOutcome
.cursor/skills/verify-lifeline-queue/check.sh --inv NoTurnOverlap
```

Override defaults with `JAVA_BIN` or `TLA_JAR` if needed.

## Scope, bounds, and assumptions

- **Bounds:** Single `lifelineKey`, `Msgs = {m1, m2}`, each message submitted once.
- **Included:** `sendTurn`, `enqueueTurn`, `promoteQueuedToSteer` (start/accept/reject/finish), `removeQueued`, `stopTurn({ clearQueue: true })`, `executeTurn` `finally` split around `await obs.onTurnEnd`, and `drainPendingQueue`.
- **Left out (not proven by this model):**
  - Multi-`lifelineKey` interactions (e.g., `HerdrBridge` session switching in `#44/#46`, `activeTurns` isolation across `sessionId` in `agy.ts`).
  - `chatIndex` SQLite persistence mirror (`enqueuePending` / `removePending`).
  - `compact()` and `resumeTurn()` racing with `onTurnEnd` or `drainPendingQueue`.
  - Protocol/schema bugs (Cordis `injects`, ACP `usage_update` fields, token hydration, Herdr history block formatting) — verify those with `verify-megrez` and `pnpm -r typecheck`.
  - Observer stream-delivery ownership (e.g., `0feeb99` QQ reply suppressed by Herdr observer).

## Telling a real bug from a modeling error

1. Open every line referenced by each step in the TLC trace (`LifelineQueue.tla` comments map each action to `packages/core/src/lifeline.ts`).
2. Check whether JavaScript's single-threaded event loop actually allows that interleaving across `await` boundaries (every separate TLC action represents a point separated by an `await` or external call).
3. If the code actually has a guard blocking that step (for example, an `if (this.promoting.has(...))` check that the model missed), fix the model and rerun.
4. If the code has no guard blocking that step, it is a real bug: report the counterexample in code terms and do not weaken the invariant.

## When a code change is intentional

If a change fixes one of the baseline findings (for example, guarding `promoting` inside `stopTurn` or keeping `activeLifelines` held until `onTurnEnd` finishes):

1. Update only the matching action(s) in `LifelineQueue.tla` to reflect the new code.
2. Re-run all five invariants with `check.sh --inv <Name>`.
3. Confirm the fixed invariant now passes, AND briefly mutate that action back (scratch edit, never committed) to confirm the check still fails without the fix.
4. Update the sync commit and baseline status in this file.

For drift checks after commits that skipped this skill, run `/maintain-formal-verification-skill`.
