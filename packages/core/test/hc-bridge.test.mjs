import assert from "node:assert/strict";
import test from "node:test";

import {
  buildHcSpawnArgs,
  composeTurnSinks,
  computeCanonicalTerminalKey,
  CoordinationStore,
  evaluateHcEventTransition,
  formatHcEventNotification,
  HcEventBridgeService,
  InboxService,
  InboxStore,
  Context as KoishiContextCtor,
  renderHcWorkerContextHook,
  sanitizeTerminalTail,
} from "../dist/index.js";

test("canonical terminal key aligns local and remote addresses for cross-host dedup", () => {
  assert.equal(computeCanonicalTerminalKey("t8q", "worker-1"), "worker-1/t8q");
  assert.equal(computeCanonicalTerminalKey("worker-1/t8q", "host-a"), "worker-1/t8q");
  assert.equal(computeCanonicalTerminalKey("t2j7", "host-a"), "host-a/t2j7");
});

test("buildHcSpawnArgs enforces --no-parent, owner_bot, work_id, and notify opt-out", () => {
  const args = buildHcSpawnArgs({
    ownerBot: "chief@host-a",
    workId: "W42",
    name: "build-check",
    cwd: "/repo",
    on: "worker-1",
    keep: true,
    command: ["agy", "--prompt", "run tests"],
  });
  assert.deepEqual(args, [
    "run",
    "--bg",
    "--no-parent",
    "--json",
    "--label",
    "owner_bot=chief@host-a",
    "--label",
    "work_id=W42",
    "--name",
    "build-check",
    "--cwd",
    "/repo",
    "--on",
    "worker-1",
    "--keep",
    "--",
    "agy",
    "--prompt",
    "run tests",
  ]);

  const silent = buildHcSpawnArgs({
    ownerBot: "chief@host-a",
    command: "echo hi",
    rm: true,
    notify: false,
  });
  assert.ok(silent.includes("megrez_notify=off"));
  assert.ok(silent.includes("--rm"));
});

test("evaluateHcEventTransition notifies on done/blocked/error/finished and suppresses duplicate clean exit", () => {
  const baseLive = {
    address: "t2j7",
    name: "nsherdr-ops",
    state: "live",
    cwd: "/repo",
    turn: 1,
    reported: false,
    labels: { owner_bot: "chief@host-a", work_id: "W1" },
    status: { state: "working", app: "mizar" },
  };

  // Working -> done triggers notification and settles work.
  const doneNext = {
    ...baseLive,
    reported: true,
    status: { state: "done", app: "mizar", msg: "All tests pass" },
  };
  const doneRes = evaluateHcEventTransition({
    eventType: "status",
    prev: baseLive,
    next: doneNext,
    localHostId: "host-a",
  });
  assert.equal(doneRes.notify?.kind, "done");
  assert.equal(doneRes.notify?.idempotencyKey, "hc-evt:host-a/t2j7:done:done:t1");
  assert.equal(doneRes.settleWork?.workId, "W1");
  assert.equal(doneRes.settleWork?.status, "completed");

  // Clean exit after already reporting `done` does not double-wake the bot.
  const cleanExitRes = evaluateHcEventTransition({
    eventType: "finished",
    prev: doneNext,
    next: { ...doneNext, state: "finished", exit_code: 0, reason: "exited" },
    localHostId: "host-a",
  });
  assert.equal(cleanExitRes.notify, null);
  assert.equal(cleanExitRes.settleWork?.status, "completed");

  // Non-zero exit DOES wake the bot and marks work failed.
  const crashRes = evaluateHcEventTransition({
    eventType: "finished",
    prev: baseLive,
    next: { ...baseLive, state: "finished", exit_code: 1, reason: "exited" },
    localHostId: "host-a",
  });
  assert.equal(crashRes.notify?.kind, "finished");
  assert.equal(crashRes.notify?.exitCode, 1);
  assert.equal(crashRes.settleWork?.status, "failed");

  // Unlabeled or opt-out terminals produce nothing.
  const optOut = evaluateHcEventTransition({
    eventType: "finished",
    prev: { ...baseLive, labels: { owner_bot: "chief@host-a", megrez_notify: "off" } },
    next: { ...baseLive, state: "finished", exit_code: 1, labels: { owner_bot: "chief@host-a", megrez_notify: "off" } },
    localHostId: "host-a",
  });
  assert.equal(optOut.notify, null);
});

test("HcEventBridgeService streams snapshot + events into Inbox with idempotency and settles CoordinationStore works", async () => {
  const inboxStore = new InboxStore(":memory:");
  const coord = new CoordinationStore(":memory:");
  const work = coord.createWork({
    callerBotId: "chief",
    calleeBotId: "hc:test-worker",
    callerLifelineKey: "dm:chief",
    goal: "Run unit checks",
    deliverTo: "me",
  });

  const enqueued = [];
  const fakeCtx = new KoishiContextCtor();
  fakeCtx.inbox = {
    enqueue(input) {
      const res = inboxStore.enqueue({ ...input, delayMs: 0 }, Date.now());
      enqueued.push({ input, deduplicated: res.deduplicated });
      return res;
    },
  };
  fakeCtx.team = {
    coordination: coord,
    findBotByRef(ref) {
      return ref === "chief" ? { id: "chief", name: "MBP Chief", cwd: "/repo" } : undefined;
    },
  };

  const bridge = new HcEventBridgeService(fakeCtx, {
    hostId: "host-a",
    autoConnect: false,
    readTail: async () => "Prompt: Trust this folder?",
  });

  // 1. Initial snapshot with already-done terminal MUST NOT enqueue any notification.
  bridge.handleStreamLine(
    JSON.stringify({
      channel: null,
      seq: 10,
      terminals: [
        {
          address: "t-old",
          name: "old-job",
          state: "live",
          turn: 2,
          reported: true,
          labels: { owner_bot: "chief@host-a" },
          status: { state: "done", msg: "Old done" },
        },
      ],
    }),
  );
  assert.equal(enqueued.length, 0);

  // 2. Created + blocked event enqueues exactly once.
  bridge.handleStreamLine(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: {
        seq: 11,
        type: "created",
        terminal: "t-new",
        data: {
          address: "t-new",
          name: "test-worker",
          state: "live",
          cwd: "/repo",
          turn: 0,
          reported: false,
          labels: { owner_bot: "chief@host-a", work_id: work.id },
          status: { state: "working" },
        },
      },
    }),
  );
  bridge.handleStreamLine(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: {
        seq: 12,
        type: "status",
        terminal: "t-new",
        data: {
          reported: true,
          status: { state: "blocked", kind: "permission", msg: "Trust this folder?" },
        },
      },
    }),
  );

  // Wait a microtask tick for async dispatchNotification (and tail read fallback).
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].deduplicated, false);
  assert.equal(enqueued[0].input.botId, "chief");
  assert.match(enqueued[0].input.payload.input, /Trust this folder\?/);

  // 3. Replaying the same notification via dispatchNotification deduplicates via InboxStore UNIQUE key.
  const replay = await bridge.dispatchNotification({
    kind: "blocked",
    address: "t-new",
    canonicalTerminal: "host-a/t-new",
    ownerBot: "chief@host-a",
    workId: work.id,
    name: "test-worker",
    cwd: "/repo",
    turn: 0,
    statusState: "blocked",
    statusMsg: "Trust this folder?",
    statusTitle: null,
    statusKind: "permission",
    exitCode: null,
    reason: null,
    keep: false,
    idempotencyKey: "hc-evt:host-a/t-new:blocked:blocked:t0",
  });
  assert.equal(replay.delivered, true);
  assert.equal(replay.deduplicated, true);

  // 4. Finished event settles work in CoordinationStore.
  bridge.handleStreamLine(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: {
        seq: 13,
        type: "finished",
        terminal: "t-new",
        data: { exit_code: 0, reason: "exited" },
      },
    }),
  );
  assert.equal(coord.getWork(work.id)?.status, "completed");
  await new Promise((r) => setTimeout(r, 20));
  const uniqueEnqueued = enqueued.filter((e) => !e.deduplicated);
  assert.equal(uniqueEnqueued.length, 2);
  assert.equal(uniqueEnqueued[1].input.payload.eventKind, "finished");

  // 5. Remote terminal owned by another remote host is never double-forwarded by this daemon.
  const remoteSkip = await bridge.dispatchNotification({
    kind: "finished",
    address: "worker-1/t9",
    canonicalTerminal: "worker-1/t9",
    ownerBot: "tuf-ops@tuf",
    workId: null,
    name: "remote-task",
    cwd: "/root",
    turn: 0,
    statusState: "finished",
    statusMsg: null,
    statusTitle: null,
    statusKind: null,
    exitCode: 0,
    reason: "exited",
    keep: false,
    idempotencyKey: "hc-evt:worker-1/t9:finished:0:exited",
  });
  assert.equal(remoteSkip.delivered, false);

  inboxStore.close();
  coord.close();
});

test("renderHcWorkerContextHook & formatHcEventNotification produce clean structured payloads", () => {
  const hook = renderHcWorkerContextHook({
    ownerBot: "chief@host-a",
    terminalId: "t2j7",
    workId: "W7",
  });
  assert.match(hook, /owner_bot="chief@host-a"/);
  assert.match(hook, /megrez bot send chief@host-a/);

  const body = formatHcEventNotification(
    {
      kind: "done",
      address: "worker-1/t8q",
      canonicalTerminal: "worker-1/t8q",
      ownerBot: "chief@host-a",
      workId: "W9",
      name: "sync-repos",
      cwd: "/home/user/project",
      turn: 1,
      statusState: "done",
      statusMsg: "Synced cleanly",
      statusTitle: "Sync repos",
      statusKind: null,
      exitCode: null,
      reason: null,
      keep: false,
      idempotencyKey: "hc-evt:worker-1/t8q:done:done:t1",
    },
    "tail line",
  );
  assert.match(body, /sync-repos \(worker-1\/t8q\)/);
  assert.match(body, /work=W9/);
  assert.match(body, /Synced cleanly/);
  assert.match(body, /<terminal_tail>/);
});

test("ctx.inject(['inbox', 'team']) waits for both services before pumping pending events", async () => {
  const ctx = new KoishiContextCtor();
  const delivered = [];

  // Simulate LifelineService registering its inbox handler before InboxService & TeamService mount.
  ctx.inject(["inbox", "team"], (readyCtx) => {
    readyCtx.inbox.setHandler(async (batch) => {
      const bot = readyCtx.team.getBot(batch[0].botId);
      if (!bot) return { ok: false, error: `Bot "${batch[0].botId}" not found` };
      delivered.push({ bot: bot.id, inputs: batch.map((b) => b.payload.input) });
      return { ok: true };
    });
  });

  // Provide stub lifeline first, mount InboxService BEFORE TeamService mounts.
  ctx.provide("lifeline");
  ctx.lifeline = { isBusy: () => false };
  ctx.plugin(InboxService, { dbFile: false, coalesceWindowMs: 0 });
  await ctx.start();

  ctx.inbox.enqueue({
    idempotencyKey: "hc-evt:host-a/t99:finished:0:exited",
    sessionKey: "dm:chief",
    origin: "system",
    botId: "chief",
    delayMs: 0,
    payload: { input: "[hc child event] terminal=demo (t99) · event=finished" },
  });

  // Before team is registered, event stays pending (not failed with "Bot not found").
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(delivered.length, 0);
  assert.equal(ctx.inbox.store.list({ status: "pending" })[0]?.attempts, 0);

  // Once team becomes ready, inject callback binds handler and drains pending event cleanly.
  ctx.provide("team");
  ctx.team = { getBot: (id) => (id === "chief" ? { id: "chief" } : undefined) };

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].bot, "chief");
  assert.match(String(delivered[0].inputs[0]), /terminal=demo \(t99\)/);
  assert.equal(ctx.inbox.store.list({ status: "pending" }).length, 0);
  await ctx.stop();
});

test("composeTurnSinks fans out deltas and isolates observer errors", async () => {
  const seen = [];
  const broken = {
    onTextDelta() {
      throw new Error("boom");
    },
    finish() {
      throw new Error("finish boom");
    },
  };
  const bridge = {
    onTextDelta(d) {
      seen.push(`bridge:${d}`);
    },
    finish(t) {
      seen.push(`bridge-finish:${t}`);
      return true;
    },
  };
  const caller = {
    onTextDelta(d) {
      seen.push(`caller:${d}`);
    },
  };

  const composed = composeTurnSinks([broken, bridge, null, caller]);
  assert.ok(composed);
  composed.onTextDelta("hi");
  const delivered = await composed.finish("hi");
  assert.equal(delivered, true);
  assert.deepEqual(seen, ["bridge:hi", "caller:hi", "bridge-finish:hi"]);
});

test("sanitizeTerminalTail strips full-screen TUI blank rows and chrome borders", () => {
  const tuiScreen = [
    "  ◆ Mizar · theme: mist-dark",
    "────────────────────────────────────",
    "❯ ping",
    "pong！ฅ'ω'ฅ",
    "",
    "   ",
    "",
    "",
    "┌ ● 就绪 ──────────────────────────────┐",
    "│输入消息、/ 命令或 @ 文件引用…",
    "└──────────────────────────────────────┘",
    "Ctrl+O 思考 · Ctrl+B 侧栏",
  ].join("\n");

  const cleaned = sanitizeTerminalTail(tuiScreen);
  assert.ok(cleaned);
  assert.match(cleaned, /pong！/);
  assert.equal(cleaned.includes("就绪"), false);
  assert.equal(cleaned.includes("输入消息"), false);
  assert.equal(cleaned.includes("\n\n"), false);
});
