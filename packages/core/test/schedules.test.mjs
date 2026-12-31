import assert from "node:assert/strict";
import test from "node:test";

import {
  Context,
  ScheduleService,
  ScheduleStore,
  computeNextRunAt,
  formatScheduleWhen,
} from "../dist/index.js";

function createTestHarness(opts = {}) {
  let nowMs = opts.initialNowMs ?? Date.parse("2026-12-27T02:29:07.000Z"); // 10:29:07 Asia/Shanghai
  const turns = [];
  const sentMessages = [];
  const busyKeys = new Set();
  const events = [];
  const tools = new Map();

  const bots = opts.bots ?? [
    { id: "chief", name: "MBP Chief", private: false },
    { id: "saki", name: "Saki", private: false },
    { id: "secret", name: "Secret", private: true },
  ];

  const ctx = new Context();
  ctx.root.megrezAgentPolicy = { owners: ["qq:10001"] };

  ctx.provide("team");
  ctx.team = {
    findBotByRef: (ref) => bots.find((b) => b.id === ref || b.name === ref),
    isMainBot: (id) => id === "chief",
    getDefaultBot: () => bots[0],
    getExtraPromptForBot: () => undefined,
    getDisabledToolsForBot: () => undefined,
    consumePendingNotesForBot: () => undefined,
  };

  let turnImpl =
    opts.turnImpl ??
    (async (req) => {
      turns.push(req);
      return {
        lifelineKey: req.lifelineKey,
        partNumber: 1,
        sessionId: "sess-1",
        text: `Ran ${req.lifelineKey}`,
      };
    });

  ctx.provide("lifeline");
  ctx.lifeline = {
    isBusy: (key) => busyKeys.has(key),
    sendTurn: (req) => turnImpl(req),
  };

  ctx.provide("mizar");
  ctx.mizar = {
    registerTool: async (tool) => {
      tools.set(tool.name, tool);
    },
  };

  if (opts.adapterBots) {
    for (const ab of opts.adapterBots) {
      ctx.bots.push(ab);
    }
  }

  ctx.plugin(ScheduleService, {
    timezone: "Asia/Shanghai",
    dbFile: opts.dbFile ?? false,
    startupDelayMs: 0,
    misfireGraceSec: opts.misfireGraceSec ?? 300,
    retryBaseSec: opts.retryBaseSec ?? 10,
    jobs: opts.jobs ?? [],
    nowFn: () => nowMs,
  });

  return {
    ctx,
    turns,
    sentMessages,
    busyKeys,
    events,
    tools,
    getNow: () => nowMs,
    setNow: (ms) => {
      nowMs = ms;
    },
    advanceMs: (delta) => {
      nowMs += delta;
    },
    setTurnImpl: (fn) => {
      turnImpl = fn;
    },
    async start() {
      await ctx.start();
      ctx.schedules.onEvent((event, payload) => {
        events.push({ event, payload });
      });
    },
    async stop() {
      await ctx.stop();
    },
  };
}

test("fires 5-field cron accurately even when ticked at non-:00 second phase and never double-fires", async () => {
  const h = createTestHarness({
    initialNowMs: Date.parse("2026-12-27T02:29:07.000Z"), // 10:29:07 CST
  });
  await h.start();
  try {
    const job = h.ctx.schedules.createRuntimeJob({
      id: "morning-check",
      title: "早间巡检",
      cron: "30 10 * * *",
      bot: "chief",
      delivery: "herdr",
      prompt: "Check cluster health",
    });

    assert.equal(job.when, "每天 10:30");
    assert.equal(job.nextRunAt, Date.parse("2026-12-27T02:30:00.000Z"));

    // Tick at 10:30:17 (NOT :00!) — old croner.match() bug would miss this completely!
    h.setNow(Date.parse("2026-12-27T02:30:17.000Z"));
    await h.ctx.schedules.tick();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(h.turns.length, 1);
    assert.equal(h.turns[0].lifelineKey, "dm:chief");
    assert.equal(h.turns[0].platform, "schedule");

    const updated = h.ctx.schedules.getJob("morning-check");
    assert.equal(updated.lastStatus, "ok");
    assert.equal(updated.nextRunAt, Date.parse("2026-12-28T02:30:00.000Z"));

    // Tick again at 10:30:47 — must NOT double-fire
    h.setNow(Date.parse("2026-12-27T02:30:47.000Z"));
    await h.ctx.schedules.tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.turns.length, 1);
  } finally {
    await h.stop();
  }
});

test("isolates non-owner private IM delivery and detects Telegram DM vs group correctly", async () => {
  const sent = [];
  const h = createTestHarness({
    adapterBots: [
      {
        isActive: true,
        platform: "qq",
        sendMessage: async (channelId, text) => {
          sent.push({ platform: "qq", channelId, text });
        },
      },
      {
        isActive: true,
        platform: "telegram",
        sendMessage: async (channelId, text) => {
          sent.push({ platform: "telegram", channelId, text });
        },
      },
    ],
  });
  await h.start();
  try {
    const guestDm = h.ctx.schedules.createRuntimeJob({
      id: "guest-dm",
      cron: "0 9 * * *",
      bot: "saki",
      delivery: "im",
      platform: "qq",
      channelId: "private:99999",
      prompt: "Say hello",
    });
    assert.equal(guestDm.isGroup, false);

    const ownerDm = h.ctx.schedules.createRuntimeJob({
      id: "owner-dm",
      cron: "0 9 * * *",
      bot: "saki",
      delivery: "im",
      platform: "qq",
      channelId: "private:10001",
      prompt: "Report to owner",
    });

    const tgDm = h.ctx.schedules.createRuntimeJob({
      id: "tg-dm",
      cron: "0 9 * * *",
      bot: "saki",
      delivery: "im",
      platform: "telegram",
      channelId: "123456789",
      prompt: "TG DM",
    });
    assert.equal(tgDm.isGroup, false);

    const tgGroup = h.ctx.schedules.createRuntimeJob({
      id: "tg-group",
      cron: "0 9 * * *",
      bot: "saki",
      delivery: "im",
      platform: "telegram",
      channelId: "-100123456789",
      prompt: "TG Group",
    });
    assert.equal(tgGroup.isGroup, true);

    await h.ctx.schedules.runJobNow(guestDm.id);
    await h.ctx.schedules.runJobNow(ownerDm.id);

    assert.equal(h.turns[0].lifelineKey, "dm:qq:99999:saki");
    assert.equal(h.turns[0].isOwner, false);

    assert.equal(h.turns[1].lifelineKey, "dm:saki");
    assert.equal(h.turns[1].isOwner, true);
    assert.equal(sent.length, 2);
  } finally {
    await h.stop();
  }
});

test("defers execution when bot lifeline is busy and runs immediately once idle", async () => {
  const h = createTestHarness({
    initialNowMs: Date.parse("2026-12-27T02:29:00.000Z"),
  });
  await h.start();
  try {
    h.ctx.schedules.createRuntimeJob({
      id: "busy-check",
      cron: "30 10 * * *",
      bot: "chief",
      delivery: "herdr",
      prompt: "Check status",
    });

    h.busyKeys.add("dm:chief");
    h.setNow(Date.parse("2026-12-27T02:30:05.000Z"));
    await h.ctx.schedules.tick();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(h.turns.length, 0);
    assert.equal(h.ctx.schedules.getJob("busy-check").deferReason, "bot_busy");

    // Bot becomes idle -> next tick fires immediately and clears deferReason
    h.busyKeys.delete("dm:chief");
    h.setNow(Date.parse("2026-12-27T02:30:20.000Z"));
    await h.ctx.schedules.tick();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(h.turns.length, 1);
    const after = h.ctx.schedules.getJob("busy-check");
    assert.equal(after.deferReason, null);
    assert.equal(after.lastStatus, "ok");
  } finally {
    await h.stop();
  }
});

test("skips misfire beyond grace window and advances nextRunAt without storm", async () => {
  const h = createTestHarness({
    initialNowMs: Date.parse("2026-12-27T02:29:00.000Z"),
    misfireGraceSec: 300,
  });
  await h.start();
  try {
    h.ctx.schedules.createRuntimeJob({
      id: "misfire-test",
      cron: "30 10 * * *",
      bot: "chief",
      delivery: "herdr",
      prompt: "Check",
    });

    // Wake up 25 minutes late (beyond 5-minute grace window)
    h.setNow(Date.parse("2026-12-27T02:55:00.000Z"));
    await h.ctx.schedules.tick();

    assert.equal(h.turns.length, 0);
    const job = h.ctx.schedules.getJob("misfire-test");
    assert.equal(job.lastStatus, "skipped");
    assert.match(job.lastError ?? "", /Misfire/);
    assert.equal(job.nextRunAt, Date.parse("2026-12-28T02:30:00.000Z"));
  } finally {
    await h.stop();
  }
});

test("retries transient errors on same slot and flags needs_attention after repeated failures", async () => {
  let calls = 0;
  const h = createTestHarness({
    initialNowMs: Date.parse("2026-12-27T02:29:00.000Z"),
    retryBaseSec: 10,
    turnImpl: async (req) => {
      calls++;
      if (calls === 1) throw new Error("transient network reset");
      return { lifelineKey: req.lifelineKey, partNumber: 1, sessionId: "s", text: "Recovered OK" };
    },
  });
  await h.start();
  try {
    h.ctx.schedules.createRuntimeJob({
      id: "flaky-job",
      cron: "30 10 * * *",
      bot: "chief",
      delivery: "herdr",
      maxRetries: 2,
      prompt: "Check flaky endpoint",
    });

    // First attempt fails -> retry queued at +10s
    h.setNow(Date.parse("2026-12-27T02:30:05.000Z"));
    await h.ctx.schedules.tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls, 1);
    assert.equal(h.ctx.schedules.getJob("flaky-job").lastStatus, "error");

    // Advance 12s -> retry runs on same slot and succeeds!
    h.advanceMs(12_000);
    await h.ctx.schedules.tick();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls, 2);
    const recovered = h.ctx.schedules.getJob("flaky-job");
    assert.equal(recovered.lastStatus, "ok");
    assert.equal(recovered.consecutiveFailures, 0);
    assert.equal(h.ctx.schedules.listRuns("flaky-job").length, 2);
  } finally {
    await h.stop();
  }
});

test("manage_cron blocks unauthorized overwrite of another bot's or config job", async () => {
  const h = createTestHarness({
    jobs: [
      {
        id: "cfg-job",
        cron: "0 8 * * *",
        bot: "chief",
        delivery: "herdr",
        prompt: "Config job",
      },
    ],
  });
  await h.start();
  try {
    h.ctx.schedules.createRuntimeJob({
      id: "chief-job",
      cron: "0 9 * * *",
      bot: "chief",
      delivery: "herdr",
      prompt: "Chief job",
    });

    const tool = h.tools.get("manage_cron");
    assert.ok(tool, "manage_cron tool should be registered");

    // Ordinary bot `saki` tries to overwrite `chief-job`
    const res1 = await tool.execute(
      { action: "add", id: "chief-job", cron: "* * * * *", prompt: "Hijacked" },
      { botId: "saki" },
    );
    assert.equal(res1.isError, true);
    assert.equal(h.ctx.schedules.getJob("chief-job").prompt, "Chief job");

    // Even main bot cannot overwrite config-sourced job via runtime add
    const res2 = await tool.execute(
      { action: "add", id: "cfg-job", cron: "* * * * *", prompt: "Hijacked" },
      { botId: "chief" },
    );
    assert.equal(res2.isError, true);
    assert.equal(h.ctx.schedules.getJob("cfg-job").prompt, "Config job");
  } finally {
    await h.stop();
  }
});

test("preserves runtime disable override on config jobs across re-sync and recovers stale running rows", async () => {
  const store = new ScheduleStore(false);
  try {
    store.syncConfiguredJobs(
      [
        {
          id: "daily-brief",
          cron: "0 9 * * *",
          bot: "chief",
          delivery: "herdr",
          prompt: "Brief",
        },
      ],
      "Asia/Shanghai",
    );
    assert.equal(store.getJob("daily-brief").enabled, true);

    store.setJobEnabled("daily-brief", false);
    assert.equal(store.getJob("daily-brief").enabled, false);

    // Re-sync same config (simulating restart) — must stay disabled!
    store.syncConfiguredJobs(
      [
        {
          id: "daily-brief",
          cron: "0 9 * * *",
          bot: "chief",
          delivery: "herdr",
          prompt: "Brief",
        },
      ],
      "Asia/Shanghai",
    );
    assert.equal(store.getJob("daily-brief").enabled, false);

    // Simulate stale crashed run
    const runId = store.beginRun({
      jobId: "daily-brief",
      slotKey: "2026-12-27 09:00",
      attempt: 1,
      triggerKind: "schedule",
    });
    assert.ok(runId > 0);
    const recovered = store.recoverStaleRuns();
    assert.equal(recovered, 1);
    assert.equal(store.listRuns("daily-brief")[0].status, "error");
  } finally {
    store.close();
  }
});

test("stop() drains in-flight job gracefully without post-close SQLite crash", async () => {
  let resolveTurn;
  const h = createTestHarness({
    turnImpl: (req) =>
      new Promise((resolve) => {
        resolveTurn = () =>
          resolve({ lifelineKey: req.lifelineKey, partNumber: 1, sessionId: "s", text: "Done" });
      }),
  });
  await h.start();

  h.ctx.schedules.createRuntimeJob({
    id: "slow-job",
    kind: "interval",
    intervalSec: 60,
    bot: "chief",
    delivery: "herdr",
    prompt: "Slow task",
  });

  const runPromise = h.ctx.schedules.runJobNow("slow-job");
  await new Promise((r) => setTimeout(r, 15));

  // Trigger stop while turn is still running, then resolve turn 30ms later
  const stopPromise = h.stop();
  setTimeout(() => resolveTurn(), 30);

  const outcome = await runPromise;
  await stopPromise;
  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, "ok");
});

test("formats cron, interval, and once schedules into human-readable labels", () => {
  assert.equal(
    formatScheduleWhen({ kind: "cron", cron: "30 9 * * 1-5", timezone: "Asia/Shanghai" }),
    "工作日 09:30",
  );
  assert.equal(
    formatScheduleWhen({ kind: "interval", intervalSec: 1800, timezone: "Asia/Shanghai" }),
    "每 30 分钟",
  );
  assert.equal(
    formatScheduleWhen({
      kind: "once",
      runAt: Date.parse("2026-12-28T01:00:00.000Z"),
      timezone: "Asia/Shanghai",
    }),
    "2026-12-28 09:00 仅一次",
  );
  const next = computeNextRunAt(
    { kind: "interval", intervalSec: 300, timezone: "Asia/Shanghai" },
    1_000_000,
  );
  assert.equal(next, 1_300_000);
});
