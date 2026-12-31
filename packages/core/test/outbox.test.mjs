import assert from "node:assert/strict";
import test from "node:test";

import {
  combineSessionHooks,
  Context,
  OutboxService,
  redactSecrets,
} from "../dist/index.js";

test("redactSecrets scrubs Megrez keys, provider API keys, and bearer tokens", () => {
  const raw =
    "owner=sk_owner_abc123456789 machine=sk_machine_mbp_987654321 fish=sk-fish-abcdef123456 gh=ghp_1234567890abcdef12345678 auth=Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9";
  const cleaned = redactSecrets(raw);
  assert.ok(!cleaned.includes("sk_owner_abc123456789"));
  assert.ok(!cleaned.includes("sk_machine_mbp_987654321"));
  assert.ok(!cleaned.includes("sk-fish-abcdef123456"));
  assert.ok(!cleaned.includes("ghp_1234567890abcdef12345678"));
  assert.ok(!cleaned.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"));
  assert.ok(cleaned.includes("[redacted:sk_owner]"));
  assert.ok(cleaned.includes("[redacted:sk_machine]"));
  assert.ok(cleaned.includes("[redacted:bearer]"));
});

test("OutboxService supports cursor catch-up, L0/L1/L2 gating, ack, context-hook merge, and L2 error escalation", async () => {
  const registeredHooks = [];
  const emitted = [];
  const sentIm = [];
  let fakeNow = Date.parse("2026-12-28T09:00:00+08:00");

  const ctx = new Context();
  ctx.provide("lifeline");
  ctx.provide("mizar");
  ctx.provide("federation");
  ctx.federation = { hostId: "tuf" };
  ctx.mizar = { registerTool: async () => {} };
  ctx.lifeline = {
    registerSessionHook: (_scope, hook) => {
      registeredHooks.push(hook);
      return () => {};
    },
  };
  ctx.bots.push({
    platform: "qq",
    isActive: true,
    sendMessage: async (channelId, content) => {
      sentIm.push({ channelId, content });
    },
  });

  const outbox = new OutboxService(ctx, { dbFile: false, now: () => fakeNow });
  outbox.onEvent((event, payload) => emitted.push({ event, payload }));
  await ctx.start();

  // L0 silent event is persisted but excluded from default L1/L2 poll and live push.
  const l0 = await outbox.publish({
    botId: "chief",
    kind: "notice",
    level: "L0",
    title: "Silent housekeeping",
    body: "Cleaned temp cache",
    delivery: "silent",
  });
  assert.equal(l0.cursor, 1);
  assert.equal(emitted.length, 0);

  // L1 report with secret gets scrubbed and delivered to QQ IM.
  const l1 = await outbox.publish({
    botId: "chief",
    kind: "schedule_report",
    level: "L1",
    title: "Morning Brief",
    body: "All good; token sk_owner_secretvalue999",
    delivery: "im",
    platform: "qq",
    channelId: "private:2454472398",
  });
  assert.equal(l1.cursor, 2);
  assert.equal(l1.imStatus, "sent");
  assert.ok(!l1.body.includes("sk_owner_secretvalue999"));
  assert.equal(sentIm.length, 1);
  assert.ok(sentIm[0].content.includes("[redacted:sk_owner]"));
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].event, "outbox.event");

  // Cursor catch-up returns only events after cursor 1 (excluding L0 by default).
  const polled = outbox.poll({ botId: "chief", afterCursor: 1 });
  assert.equal(polled.items.length, 1);
  assert.equal(polled.items[0].id, l1.id);
  assert.equal(polled.latestCursor, 2);

  // outbox:context-hook merges pending L1 into next human turn ONCE, then stays silent.
  const combined = combineSessionHooks(registeredHooks);
  const humanCtx = {
    sessionId: "s-1",
    lifelineKey: "dm:chief",
    bot: { id: "chief", name: "Chief" },
    hostId: "tuf",
    isGroup: false,
    platform: "herdr",
    channelId: "dm:chief",
    input: "hello",
    triggerSource: "user",
  };
  const turn1 = await combined.beforeTurn(humanCtx);
  assert.equal(turn1.preTurnNotices.length, 1);
  assert.ok(turn1.preTurnNotices[0].text.includes("<pending_outbox"));
  assert.ok(turn1.preTurnNotices[0].text.includes("Morning Brief"));

  const turn2 = await combined.beforeTurn(humanCtx);
  assert.equal(turn2.preTurnNotices.length, 0);

  // outbox:telemetry-hook escalates 2 consecutive turn errors into an L2 alert.
  const errResult = {
    lifelineKey: "dm:chief",
    partNumber: 1,
    sessionId: "s-1",
    text: "",
    reason: "error",
    error: "Upstream 503",
  };
  await combined.afterTurn({ ...humanCtx, result: errResult, durationMs: 100 });
  assert.equal(outbox.poll({ botId: "chief", unackedOnly: true }).unackedL2Count, 0);
  await combined.afterTurn({ ...humanCtx, result: errResult, durationMs: 100 });
  const afterEsc = outbox.poll({ botId: "chief", unackedOnly: true });
  assert.equal(afterEsc.unackedL2Count, 1);
  assert.equal(afterEsc.items[afterEsc.items.length - 1].level, "L2");

  // Ack up to latestCursor clears unread count (including L0, L1, L2 = 3 rows) and emits outbox.acked.
  const ackRes = outbox.ack({ botId: "chief", upToCursor: afterEsc.latestCursor });
  assert.equal(ackRes.acked, 3);
  assert.equal(ackRes.unackedL2Count, 0);
  assert.ok(emitted.some((e) => e.event === "outbox.acked"));

  await ctx.stop();
});
