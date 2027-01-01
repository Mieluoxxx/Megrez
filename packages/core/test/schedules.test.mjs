import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { Context, ScheduleService, computeNextRunAt, describeScheduleSpec } from "../dist/index.js";

const due = Date.parse("2026-12-27T02:30:00Z");
const timezone = "Asia/Shanghai";
const morning = { id: "morning", title: "早间巡检", cron: "30 10 * * *", bot: "chief", prompt: "Check health" };

async function harness(t, { dbFile = false, timer = false, run } = {}) {
  const ctx = new Context();
  const bots = [{ id: "chief", name: "Chief" }, { id: "saki", name: "Saki" }];
  const busy = new Set();
  const turns = [];
  const sent = [];
  let now = due - 53_000;
  ctx.root.megrezAgentPolicy = { owners: ["qq:10001"] };
  ctx.provide("team");
  ctx.team = {
    getBot: (id) => bots.find((bot) => bot.id === id),
    getDefaultBot: () => bots[0],
    listBots: () => bots,
    isMainBot: (id) => id === "chief",
  };
  ctx.provide("lifeline");
  ctx.lifeline = {
    registerSessionHook: () => () => {},
    isBusy: (key) => busy.has(key),
    getModelSelection: () => null,
    getReasoningEffort: () => null,
    async sendTurn(req) {
      turns.push(req);
      const text = run ? await run(req) : req.lifelineKey;
      return { lifelineKey: req.lifelineKey, partNumber: 1, sessionId: "s", text };
    },
  };
  for (const platform of ["qq", "telegram"]) {
    ctx.bots.push({ platform, isActive: true, async sendMessage(channelId, text) {
      sent.push({ platform, channelId, text });
    } });
  }
  ctx.plugin(ScheduleService, { defaultTimezone: timezone, now: () => now, timer, dbFile });
  await ctx.start();
  let stopped;
  const stop = () => stopped ??= ctx.stop();
  t.after(stop);
  const svc = ctx.schedules;
  async function tick(at) {
    now = at;
    const started = svc.tick();
    await setImmediate();
    return started;
  }
  return { ctx, svc, busy, turns, sent, stop, tick };
}

test("five-field cron fires past the second boundary only once in an isolated session", async (t) => {
  const { svc, tick, turns } = await harness(t);
  const job = svc.createJob(morning);
  assert.equal(job.when, morning.cron);
  assert.equal(job.nextRunAt, due);
  assert.deepEqual(await tick(due + 17_000), [job.id]);
  assert.deepEqual(await tick(due + 47_000), []);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].lifelineKey, "schedule:morning");
  assert.equal(turns[0].platform, "schedule");
  assert.equal(svc.getSummary(job.id).lastStatus, "ok");
  assert.equal(svc.getSummary(job.id).nextRunAt, due + 86_400_000);
});

test("private IM targets stay isolated and only explicit owners get owner permissions", async (t) => {
  const { svc, turns, sent } = await harness(t);
  for (const [id, channelId, owner] of [["guest", "private:99999", false], ["owner", "private:10001", true]]) {
    const job = svc.createJob({ ...morning, id, bot: "saki", delivery: "im", platform: "qq", channelId });
    assert.equal(job.isGroup, false);
    assert.equal((await svc.runNow(id)).ok, true);
    assert.equal(turns.at(-1).lifelineKey, `schedule:${id}`);
    assert.equal(turns.at(-1).isOwner, owner);
    assert.deepEqual(sent.at(-1), { platform: "qq", channelId, text: `schedule:${id}` });
  }
  assert.equal(sent.length, 2);
});

test("Telegram DMs and groups receive reports without sharing their conversation", async (t) => {
  const { svc, turns, sent } = await harness(t);
  for (const [id, channelId, isGroup] of [["tg-dm", "123456789", false], ["tg-group", "-100123456789", true]]) {
    const job = svc.createJob({ ...morning, id, delivery: "im", platform: "telegram", channelId });
    assert.equal(job.isGroup, isGroup);
    assert.equal((await svc.runNow(id)).ok, true);
    assert.equal(turns.at(-1).isGroup, isGroup);
    assert.equal(turns.at(-1).isOwner, false);
    assert.equal(turns.at(-1).lifelineKey, `schedule:${id}`);
    assert.equal(sent.at(-1).channelId, channelId);
  }
});

test("busy schedule defers one slot and runs once when idle", async (t) => {
  const { svc, tick, turns, busy } = await harness(t);
  svc.createJob(morning);
  busy.add("schedule:morning");
  assert.deepEqual(await tick(due + 5_000), []);
  assert.equal(turns.length, 0);
  assert.equal(svc.getSummary(morning.id).deferReason, "bot_busy");
  busy.clear();
  assert.deepEqual(await tick(due + 20_000), [morning.id]);
  assert.equal(turns.length, 1);
  assert.equal(svc.getSummary(morning.id).deferReason, null);
  assert.equal(svc.getSummary(morning.id).lastStatus, "ok");
});

test("skip policy records a late slot and advances without a storm", async (t) => {
  const { svc, tick, turns } = await harness(t);
  svc.createJob({ ...morning, misfirePolicy: "skip" });
  await tick(due + 25 * 60_000);
  await tick(due + 26 * 60_000);
  assert.equal(turns.length, 0);
  const job = svc.getSummary(morning.id);
  assert.equal(job.lastStatus, "skipped");
  assert.equal(job.nextRunAt, due + 86_400_000);
  const runs = svc.listRuns(morning.id);
  assert.equal(runs.length, 1);
  assert.match(runs[0].outputPreview, /misfired slot/);
});

test("retry retains slot identity, flags repeated failures and clears the alert after recovery", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const { svc, tick } = await harness(t, { timer: true, run() {
    if (++calls <= 2) throw new Error("transient network reset");
    return "Recovered OK";
  } });
  svc.createJob({ ...morning, maxRetries: 2 });
  await tick(due + 5_000);
  assert.equal(calls, 1);
  assert.equal(svc.getSummary(morning.id).lastStatus, "error");
  t.mock.timers.tick(15_000);
  await setImmediate();
  assert.equal(calls, 2);
  assert.equal(svc.getSummary(morning.id).lastStatus, "needs_attention");
  t.mock.timers.tick(30_000);
  await setImmediate();
  assert.equal(calls, 3);
  assert.equal(svc.getSummary(morning.id).lastStatus, "ok");
  assert.equal(svc.getSummary(morning.id).consecutiveFailures, 0);
  const runs = svc.listRuns(morning.id).sort((a, b) => a.attempt - b.attempt);
  assert.deepEqual(runs.map((r) => r.attempt), [1, 2, 3]);
  assert.deepEqual(runs.map((r) => r.triggerKind), ["schedule", "retry", "retry"]);
  assert.ok(runs.every((r) => r.slotKey === `slot:${due}`));
});

test("schedule_create cannot overwrite another bot's job or a configured job", async (t) => {
  const { ctx, svc } = await harness(t);
  svc.createJob(morning);
  svc.store.upsertJob({ ...svc.store.getJob(morning.id), id: "configured", source: "config" });
  for (const [botId, id] of [["saki", morning.id], ["chief", "configured"]]) {
    ctx.sessionContext.set("mizar", botId, { botId, isOwner: true, isMainBot: botId === "chief" });
    const result = await ctx.agentTools.invoke("mizar", {
      name: "schedule_create", callId: id, sessionId: botId,
      args: { ...morning, id, bot: botId, prompt: "Replacement" },
    }, async () => {});
    assert.equal(result.isError, true);
    assert.match(result.text, /already exists/);
    assert.equal(svc.getSummary(id).prompt, morning.prompt);
    assert.equal(svc.getSummary(id).bot, "chief");
  }
  assert.equal(svc.getSummary("configured").source, "config");
});

test("restart preserves disabled config jobs and recovers interrupted runs once", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "megrez-schedules-"));
  const dbFile = path.join(dir, "jobs.sqlite");
  const first = await harness(t, { dbFile });
  first.svc.createJob(morning);
  first.svc.store.upsertJob({ ...first.svc.store.getJob(morning.id), source: "config" });
  first.svc.updateJob(morning.id, { enabled: false });
  assert.equal(first.svc.getSummary(morning.id).enabled, false);
  const run = first.svc.store.startRun({ jobId: morning.id, slotKey: "interrupted", attempt: 1, triggerKind: "schedule" });
  assert.ok(run.id > 0);
  await first.stop();
  const second = await harness(t, { dbFile });
  assert.equal(second.svc.getSummary(morning.id).enabled, false);
  assert.equal(second.svc.getSummary(morning.id).source, "config");
  assert.equal(second.svc.store.getRun(run.id).status, "error");
  assert.equal(second.svc.store.recoverInterruptedRuns(), 0);
  await second.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("stop drains an in-flight run before closing SQLite", async (t) => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { svc, stop } = await harness(t, { run() {
    started.resolve();
    return finish.promise;
  } });
  svc.createJob(morning);
  const pending = svc.runNow(morning.id);
  await started.promise;
  const stopping = stop();
  await setImmediate();
  finish.resolve("Done");
  const [result] = await Promise.all([pending, stopping]);
  assert.equal(result.ok, true);
  assert.equal(result.status, "ok");
});

test("cron, interval and once summaries retain the configured timezone and cadence", () => {
  assert.equal(describeScheduleSpec({ kind: "cron", cron: "30 9 * * 1-5", timezone }), "30 9 * * 1-5");
  const interval = { kind: "interval", intervalSec: 1800, timezone, enabled: true };
  assert.equal(describeScheduleSpec(interval), "Every 30m");
  assert.equal(computeNextRunAt(interval, due), due + 1_800_000);
  assert.equal(describeScheduleSpec({ kind: "once", runAt: due, timezone }), "Once at 2026-12-27 10:30:00");
});
