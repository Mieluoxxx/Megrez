import assert from "node:assert/strict";
import test from "node:test";

import {
  buildDelegationPrompt,
  buildVerifierPrompt,
  combineSessionHooks,
  Context,
  DELEGATION_DISPATCH_TOOLS,
  InboxService,
  parseVerifierVerdict,
  registerDelegationGuardHook,
  VERIFIER_MUTATING_TOOLS,
  WorkingStateService,
} from "../dist/index.js";

test("InboxService deduplicates, coalesces bursty non-human events, recovers leases, and backs off on 429", async () => {
  let fakeNow = Date.parse("2026-12-28T00:00:00+08:00");
  const batches = [];
  let shouldRateLimit = false;

  const ctx = new Context();
  ctx.provide("lifeline");
  ctx.lifeline = { isBusy: () => false };

  const inbox = new InboxService(ctx, {
    dbFile: false,
    coalesceWindowMs: 1_000,
    leaseMs: 30_000,
    now: () => fakeNow,
  });
  inbox.setHandler(async (batch) => {
    batches.push(batch.map((b) => b.payload.input));
    if (shouldRateLimit) return { ok: false, error: "HTTP 429 rate limit exceeded" };
    return { ok: true };
  });
  await ctx.start();

  // Enqueue 3 peer events within coalesce window (+ 1 duplicate idempotency key).
  const first = inbox.enqueue({
    idempotencyKey: "peer-1",
    sessionKey: "dm:chief",
    origin: "peer",
    botId: "chief",
    payload: { input: "Report A", userName: "tuf-ops@tuf" },
  });
  const dup = inbox.enqueue({
    idempotencyKey: "peer-1",
    sessionKey: "dm:chief",
    origin: "peer",
    botId: "chief",
    payload: { input: "Report A duplicate", userName: "tuf-ops@tuf" },
  });
  assert.equal(first.deduplicated, false);
  assert.equal(dup.deduplicated, true);

  inbox.enqueue({
    sessionKey: "dm:chief",
    origin: "peer",
    botId: "chief",
    payload: { input: "Report B", userName: "mini-ops@mini" },
  });
  inbox.enqueue({
    sessionKey: "dm:chief",
    origin: "peer",
    botId: "chief",
    payload: { input: "Report C", userName: "worker-1" },
  });

  // Before coalesce window expires, nothing dispatches.
  assert.equal(await inbox.pump(), 0);

  // After coalesce window expires, all 3 peer events coalesce into 1 single batch!
  fakeNow += 1_500;
  const count = await inbox.pump();
  assert.equal(count, 3);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0], ["Report A", "Report B", "Report C"]);

  // Rate limit triggers cooldown backoff and requeues pending item.
  shouldRateLimit = true;
  inbox.enqueue({
    sessionKey: "dm:chief",
    origin: "user",
    botId: "chief",
    payload: { input: "Human message" },
  });
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(inbox.getCooldownRemainingMs("dm:chief") > 0);
  assert.equal(inbox.store.list({ status: "pending" }).length, 1);

  await ctx.stop();
});

test("WorkingStateService injects delta-only on turns and full ledger into beforeHandoff", async () => {
  const registeredHooks = [];
  const ctx = new Context();
  ctx.provide("lifeline");
  ctx.provide("mizar");
  ctx.mizar = { registerTool: async () => {} };
  ctx.lifeline = {
    registerSessionHook: (_scope, hook) => {
      registeredHooks.push(hook);
      return () => {};
    },
  };

  const ws = new WorkingStateService(ctx, { dbFile: false });
  await ctx.start();
  const combined = combineSessionHooks(registeredHooks);

  const turnCtx = {
    sessionId: "sess-1",
    lifelineKey: "dm:chief",
    bot: { id: "chief", name: "Chief" },
    hostId: "mbp",
    isGroup: false,
    platform: "herdr",
    channelId: "dm:chief",
    input: "hi",
    triggerSource: "user",
  };

  // Empty ledger -> zero notices (KV-cache friendly).
  const emptyOut = await combined.beforeTurn(turnCtx);
  assert.equal(emptyOut.preTurnNotices.length, 0);

  // Add constraint -> injected once on next turn, then silent on unchanged turn.
  ws.store.upsert({
    botId: "chief",
    lifelineKey: "dm:chief",
    category: "constraint",
    content: "Never use backward-compatibility shims",
  });
  const firstOut = await combined.beforeTurn(turnCtx);
  assert.equal(firstOut.preTurnNotices.length, 1);
  assert.ok(firstOut.preTurnNotices[0].text.includes("<working_state"));
  assert.ok(firstOut.preTurnNotices[0].text.includes("Never use backward-compatibility shims"));

  const secondOut = await combined.beforeTurn(turnCtx);
  assert.equal(secondOut.preTurnNotices.length, 0);

  // Add correction -> only delta injected.
  ws.store.upsert({
    botId: "chief",
    lifelineKey: "dm:chief",
    category: "correction",
    content: "Send juya-daily to QQ group, not private DM",
  });
  const deltaOut = await combined.beforeTurn(turnCtx);
  assert.equal(deltaOut.preTurnNotices.length, 1);
  assert.ok(deltaOut.preTurnNotices[0].text.includes("<working_state_delta"));
  assert.ok(deltaOut.preTurnNotices[0].text.includes("QQ group"));
  assert.ok(!deltaOut.preTurnNotices[0].text.includes("backward-compatibility"));

  // Part handoff receives FULL active ledger (both constraint and correction).
  const handoffBlocks = await combined.beforeHandoff({
    lifelineKey: "dm:chief",
    bot: { id: "chief", name: "Chief" },
    hostId: "mbp",
    fromPart: 1,
    toPart: 2,
    reason: "steward",
  });
  assert.equal(handoffBlocks.length, 1);
  assert.ok(handoffBlocks[0].includes("Never use backward-compatibility shims"));
  assert.ok(handoffBlocks[0].includes("QQ group"));

  await ctx.stop();
});

test("delegation guard enforces single-hop dispatch, read-only Verifier, and verbatim owner quotes", async () => {
  const registeredHooks = [];
  const ctx = new Context();
  registerDelegationGuardHook(ctx, (_scope, hook) => {
    registeredHooks.push(hook);
    return () => {};
  });
  const combined = combineSessionHooks(registeredHooks);

  const base = {
    sessionId: "s-w",
    lifelineKey: "dm:worker",
    bot: { id: "worker", name: "Worker" },
    hostId: "tuf",
    isGroup: false,
    platform: "federation",
    channelId: "dm:worker",
    input: "do task",
    triggerSource: "peer",
  };

  // Depth 1 disables delegation dispatch tools.
  const workerOut = await combined.beforeTurn({ ...base, delegationDepth: 1 });
  for (const t of DELEGATION_DISPATCH_TOOLS) {
    assert.ok(workerOut.extraDisabledTools.includes(t));
  }

  // Verify mode disables all mutating + dispatch tools.
  const verifyOut = await combined.beforeTurn({
    ...base,
    triggerSource: "verify",
    verifyMode: true,
  });
  for (const t of VERIFIER_MUTATING_TOOLS) {
    assert.ok(verifyOut.extraDisabledTools.includes(t));
  }

  const prompt = buildDelegationPrompt({
    from: "chief@host-a",
    goal: "Deploy nginx config",
    ownerQuote: "Keep port 443 only",
    acceptanceCriteria: ["nginx -t passes"],
    constraints: ["No downtime"],
  });
  assert.ok(prompt.includes("<owner_original_request>\nKeep port 443 only"));
  assert.ok(prompt.includes("1. nginx -t passes"));

  const vPrompt = buildVerifierPrompt({
    goal: "Deploy nginx config",
    ownerQuote: "Keep port 443 only",
    acceptanceCriteria: ["nginx -t passes"],
    workerAddress: "tuf-ops@tuf",
    workerOutput: "Done",
  });
  assert.ok(vPrompt.includes("<readonly_verifier>"));
  assert.deepEqual(parseVerifierVerdict("PASS: Verified nginx -t output"), {
    passed: true,
    summary: "Verified nginx -t output",
  });
  assert.deepEqual(parseVerifierVerdict("FAIL: Missing nginx -t proof"), {
    passed: false,
    summary: "Missing nginx -t proof",
  });
});
