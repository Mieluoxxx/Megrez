import assert from "node:assert/strict";
import test from "node:test";

import {
  buildScheduledRunPrompt,
  combineSessionHooks,
  computeNextRunAt,
  Context,
  INTERRUPTED_RUN_ERROR,
  OutboxService,
  PRIVATE_HANDOFF_CLOSE,
  PRIVATE_HANDOFF_OPEN,
  ScheduleService,
  ScheduleStore,
  validateScheduleSpec,
} from "../dist/index.js";

test("combineSessionHooks composes order, transforms input, and isolates hook errors", async () => {
  const order = [];
  const errors = [];
  const combined = combineSessionHooks(
    [
      {
        id: "first",
        onSessionAttach() {
          order.push("attach:1");
        },
        beforeTurn() {
          order.push("before:1");
          return {
            promptSections: [{ id: "sec-1", order: 60, content: "A" }],
            preTurnNotices: [{ source: "n1", text: "notice-1" }],
            extraEnabledTools: ["tool_a"],
            transformInput: (s) => `[1:${s}]`,
          };
        },
        afterTurn() {
          order.push("after:1");
        },
      },
      {
        id: "broken",
        beforeTurn() {
          throw new Error("boom");
        },
      },
      {
        id: "second",
        onSessionAttach() {
          order.push("attach:2");
        },
        beforeTurn() {
          order.push("before:2");
          return {
            promptSections: [{ id: "sec-2", order: 70, content: "B" }],
            extraDisabledTools: ["tool_b"],
            transformInput: (s) => `[2:${s}]`,
          };
        },
        afterTurn() {
          order.push("after:2");
        },
      },
    ],
    (id, phase, err) => errors.push(`${id}:${phase}:${err.message}`),
  );

  const baseCtx = {
    sessionId: "s-1",
    lifelineKey: "dm:chief",
    bot: { id: "chief", name: "Chief" },
    hostId: "mbp",
    isGroup: false,
    platform: "herdr",
    channelId: "dm:chief",
    input: "hello",
    triggerSource: "user",
  };

  await combined.onSessionAttach(baseCtx);
  const res = await combined.beforeTurn(baseCtx);
  await combined.afterTurn({
    ...baseCtx,
    input: res.input,
    durationMs: 42,
    result: {
      lifelineKey: "dm:chief",
      partNumber: 1,
      sessionId: "s-1",
      text: "ok",
    },
  });

  assert.deepEqual(order, [
    "attach:1",
    "attach:2",
    "before:1",
    "before:2",
    "after:1",
    "after:2",
  ]);
  assert.equal(res.input, "[2:[1:hello]]");
  assert.equal(res.promptSections.length, 2);
  assert.deepEqual(res.extraEnabledTools, ["tool_a"]);
  assert.deepEqual(res.extraDisabledTools, ["tool_b"]);
  assert.deepEqual(errors, ["broken:beforeTurn:boom"]);
});

test("ScheduleStore persists jobs, recovers interrupted runs, and saves private handoffs", () => {
  const store = new ScheduleStore(":memory:");
  const now = Date.parse("2026-12-27T10:00:00+08:00");
  store.upsertJob({
    id: "morning-brief",
    title: "Morning Brief",
    source: "runtime",
    kind: "cron",
    cron: "30 9 * * *",
    intervalSec: null,
    runAt: null,
    timezone: "Asia/Shanghai",
    enabled: true,
    once: false,
    mode: "agent",
    bot: "chief",
    sessionMode: "isolated",
    delivery: "herdr",
    platform: null,
    channelId: null,
    isGroup: false,
    prompt: "Check cluster health",
    misfirePolicy: "fire_once",
    timeoutSec: 180,
    maxRetries: 1,
    nextRunAt: now + 60_000,
    deferReason: null,
    consecutiveFailures: 0,
    completedAt: null,
    lastRunAt: null,
    lastStatus: "running",
    lastError: null,
    lastOutput: null,
    handoffNotes: null,
    handoffAt: null,
    updatedAt: now,
  });

  const run = store.startRun({
    jobId: "morning-brief",
    slotKey: "slot:1",
    attempt: 1,
    triggerKind: "schedule",
    startedAt: now - 5_000,
  });
  assert.equal(run.status, "running");

  const recovered = store.recoverInterruptedRuns(now);
  assert.equal(recovered, 1);

  const settled = store.getRun(run.id);
  assert.equal(settled?.status, "error");
  assert.equal(settled?.error, INTERRUPTED_RUN_ERROR);

  store.saveHandoff("morning-brief", "Checked tuf disk: 62%", now + 100);
  const job = store.getJob("morning-brief");
  assert.equal(job?.handoffNotes, "Checked tuf disk: 62%");

  const prompt = buildScheduledRunPrompt({
    job,
    nowMs: now + 200,
    triggerKind: "schedule",
  });
  assert.ok(prompt.includes("<routine-run"));
  assert.ok(prompt.includes(PRIVATE_HANDOFF_OPEN));
  assert.ok(prompt.includes("Checked tuf disk: 62%"));
  assert.ok(prompt.includes(PRIVATE_HANDOFF_CLOSE));
  store.close();
});

test("croner schedule validation and nextRunAt arithmetic", () => {
  const base = Date.parse("2026-12-27T08:00:00+08:00");
  validateScheduleSpec(
    {
      kind: "cron",
      cron: "30 9 * * *",
      intervalSec: null,
      runAt: null,
      timezone: "Asia/Shanghai",
    },
    base,
  );

  const next = computeNextRunAt(
    {
      kind: "cron",
      cron: "30 9 * * *",
      intervalSec: null,
      runAt: null,
      timezone: "Asia/Shanghai",
      enabled: true,
      once: false,
      completedAt: null,
    },
    base,
  );
  assert.equal(next, Date.parse("2026-12-27T09:30:00+08:00"));

  assert.throws(() =>
    validateScheduleSpec(
      {
        kind: "cron",
        cron: "30 9 * * *",
        intervalSec: null,
        runAt: null,
        timezone: "Mars/Olympus",
      },
      base,
    ),
  );
});

test("ScheduleService executes due jobs, injects SessionHooks, and handles misfire skip + once completion", async () => {
  let fakeNow = Date.parse("2026-12-27T10:00:00+08:00");
  const registeredHooks = [];
  const registeredTools = new Map();
  const sentTurns = [];
  const emittedEvents = [];

  const mockCtx = new Context();
  mockCtx.provide("federation");
  mockCtx.provide("team");
  mockCtx.provide("mizar");
  mockCtx.provide("lifeline");
  mockCtx.federation = {
    hostId: "mbp",
    sendControlPlaneHeartbeat: async () => true,
  };
  mockCtx.team = {
    getBot: (id) => (id === "chief" ? { id: "chief", name: "MBP Chief" } : undefined),
    getDefaultBot: () => ({ id: "chief", name: "MBP Chief" }),
    listBots: () => [{ id: "chief", name: "MBP Chief" }],
    isMainBot: (id) => id === "chief",
  };
  mockCtx.mizar = {
    registerTool: async (tool) => {
      registeredTools.set(tool.name, tool);
    },
  };
  mockCtx.lifeline = {
    isBusy: () => false,
    getModelSelection: () => null,
    getReasoningEffort: () => null,
    stopTurn: async () => ({ cancelled: true, clearedQueue: false }),
    registerSessionHook: (_scope, hook) => {
      registeredHooks.push(hook);
      return () => {};
    },
    sendTurn: async (req) => {
      const combined = combineSessionHooks(registeredHooks);
      const hookOut = await combined.beforeTurn({
        sessionId: "sess-sched",
        lifelineKey: req.lifelineKey,
        bot: req.bot,
        hostId: "mbp",
        isGroup: false,
        platform: req.platform,
        channelId: req.channelId,
        input: req.input,
        triggerSource: req.triggerSource ?? "user",
        scheduleId: req.scheduleId,
        scheduleRunId: req.scheduleRunId,
      });
      sentTurns.push({ req, hookOut });
      // Simulate bot calling schedule_report + schedule_handoff during scheduled run.
      const reportTool = registeredTools.get("schedule_report");
      const noNewsTool = registeredTools.get("schedule_no_news");
      const handoffTool = registeredTools.get("schedule_handoff");
      if (reportTool && req.scheduleRunId) {
        await reportTool.execute(
          { title: "Routine OK", body: "Cluster healthy" },
          { scheduleId: req.scheduleId, scheduleRunId: req.scheduleRunId },
        );
        // Calling schedule_no_news after schedule_report must be rejected (Eta mutual exclusion).
        const dup = await noNewsTool.execute(
          { reason: "dup" },
          { scheduleId: req.scheduleId, scheduleRunId: req.scheduleRunId },
        );
        assert.equal(dup?.isError, true);
      }
      if (handoffTool && req.scheduleId) {
        await handoffTool.execute(
          { notes: "Next time verify backups" },
          { scheduleId: req.scheduleId, scheduleRunId: req.scheduleRunId },
        );
      }
      return {
        lifelineKey: req.lifelineKey,
        partNumber: 1,
        sessionId: "sess-sched",
        text: "Internal scratchpad text that should not override report.body",
      };
    },
  };

  const outbox = new OutboxService(mockCtx, {
    dbFile: false,
    now: () => fakeNow,
  });
  outbox.onEvent((event, payload) => emittedEvents.push({ event, payload }));

  const svc = new ScheduleService(mockCtx, {
    dbFile: false,
    timer: false,
    defaultTimezone: "Asia/Shanghai",
    now: () => fakeNow,
  });
  svc.onEvent((event, payload) => emittedEvents.push({ event, payload }));
  await mockCtx.start();

  assert.equal(registeredHooks.length, 3);
  assert.ok(registeredTools.has("schedule_list"));
  assert.ok(registeredTools.has("schedule_handoff"));
  assert.ok(registeredTools.has("schedule_no_news"));

  // Create a one-shot job due in 30s and a skip-on-misfire interval job.
  const onceJob = svc.createJob({
    title: "One-shot check",
    prompt: "Verify release checksum",
    kind: "once",
    runAt: fakeNow + 30_000,
    bot: "chief",
    sessionMode: "isolated",
  });
  const skipJob = svc.createJob({
    title: "Skip late job",
    prompt: "Ping node",
    kind: "interval",
    intervalSec: 60,
    misfirePolicy: "skip",
    bot: "chief",
  });

  // Normal user turn should receive <automations_status> prompt section via SessionHook.
  const combined = combineSessionHooks(registeredHooks);
  const humanHookOut = await combined.beforeTurn({
    sessionId: "sess-human",
    lifelineKey: "dm:chief",
    bot: { id: "chief", name: "MBP Chief" },
    hostId: "mbp",
    isGroup: false,
    platform: "herdr",
    channelId: "dm:chief",
    input: "hi",
    triggerSource: "user",
  });
  assert.equal(humanHookOut.promptSections.length, 1);
  assert.ok(humanHookOut.promptSections[0].content.includes("<automations_status"));
  assert.ok(humanHookOut.extraDisabledTools.includes("schedule_handoff"));

  // Advance 40s: onceJob fires!
  fakeNow += 40_000;
  const fired = svc.tick();
  assert.deepEqual(fired, [onceJob.id]);
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(sentTurns.length, 1);
  assert.equal(sentTurns[0].req.lifelineKey, `schedule:${onceJob.id}`);
  assert.ok(sentTurns[0].hookOut.input.includes("<routine-run"));
  assert.ok(sentTurns[0].hookOut.extraEnabledTools.includes("schedule_report"));
  assert.ok(sentTurns[0].hookOut.extraEnabledTools.includes("schedule_handoff"));
  assert.ok(
    emittedEvents.some(
      (e) =>
        e.event === "outbox.event" &&
        e.payload.event?.title === "Routine OK" &&
        e.payload.event?.level === "L1",
    ),
  );

  const updatedOnce = svc.getSummary(onceJob.id);
  assert.equal(updatedOnce?.lastStatus, "ok");
  assert.ok(updatedOnce?.completedAt !== null);
  assert.equal(updatedOnce?.nextRunAt, null);
  assert.equal(svc.store.getJob(onceJob.id)?.handoffNotes, "Next time verify backups");

  // Jump 10 minutes ahead: skipJob is >5m late so misfirePolicy='skip' marks it skipped without firing.
  fakeNow += 10 * 60_000;
  const firedLate = svc.tick();
  assert.deepEqual(firedLate, []);
  assert.equal(svc.getSummary(skipJob.id)?.lastStatus, "skipped");
  assert.ok(emittedEvents.some((e) => e.event === "schedules.run.updated"));

  // Delivery mode 'im' dispatches assistant reply through matching active Koishi adapter bot.
  const deliveredIm = [];
  mockCtx.bots.push({
    platform: "qq",
    isActive: true,
    sendMessage: async (channelId, content) => {
      deliveredIm.push({ channelId, content });
    },
  });
  const imJob = svc.createJob({
    title: "Morning IM greeting",
    prompt: "Say good morning",
    kind: "cron",
    cron: "30 8 * * *",
    bot: "chief",
    delivery: "im",
    platform: "qq",
    channelId: "private:2454472398",
  });
  const imRes = await svc.runNow(imJob.id);
  assert.equal(imRes.ok, true);
  assert.deepEqual(deliveredIm, [
    { channelId: "private:2454472398", content: "Cluster healthy" },
  ]);

  // Long text output (>600 chars) keeps compact 600-char preview AND preserves full `output`.
  const longText = `${"Long report line. ".repeat(50)}TAIL_MARKER_FULL_OUTPUT`;
  assert.ok(longText.length > 800);
  const longJob = svc.createJob({
    title: "Long text output",
    prompt: longText,
    mode: "text",
    kind: "interval",
    intervalSec: 90,
    delivery: "silent",
  });
  const longRes = await svc.runNow(longJob.id);
  assert.equal(longRes.ok, true);
  const longRuns = svc.listRuns(longJob.id, 5);
  assert.equal(longRuns.length, 1);
  assert.equal(longRuns[0].outputPreview.length, 600);
  assert.equal(longRuns[0].output, longText);

  // Title-only edit on an interval job (even if patch includes runAt: null) must NOT shift nextRunAt.
  const origNextRunAt = svc.getSummary(longJob.id)?.nextRunAt;
  fakeNow += 10_172;
  const renamedInterval = svc.updateJob(longJob.id, {
    title: "Long text output renamed",
    kind: "interval",
    cron: "",
    intervalSec: 90,
    runAt: null,
    once: false,
  });
  assert.equal(renamedInterval.nextRunAt, origNextRunAt);

  // Title-only edit on a one-shot cron job preserves `once: true` even when `patch.once` is omitted.
  const oneShotCron = svc.createJob({
    title: "One-shot cron",
    prompt: "Run once on cron",
    kind: "cron",
    cron: "30 9 * * *",
    once: true,
    delivery: "silent",
  });
  assert.equal(oneShotCron.once, true);
  const renamedOneShotCron = svc.updateJob(oneShotCron.id, {
    title: "One-shot cron renamed",
  });
  assert.equal(renamedOneShotCron.once, true);

  await mockCtx.stop();
});
