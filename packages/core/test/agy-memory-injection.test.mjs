import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { Context, LifelineService, MemoryService } from "../dist/index.js";

function createTestHarness() {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "megrez-agy-mem-test-"));
  const workspaceRoot = path.join(tmpRoot, "workspace");
  const memoryDir = path.join(tmpRoot, "memory");
  const indexDbFile = path.join(memoryDir, "memory-index.sqlite");
  const lifelineDbFile = path.join(tmpRoot, "lifeline.sqlite");
  const segmentNotesDir = path.join(tmpRoot, "segment-notes");

  const createCalls = [];
  const loadCalls = [];
  const turnCalls = [];
  let seq = 0;
  const loaded = new Set();
  const failNextLoad = new Set();
  const failNextTurn = new Set();
  let onBeforeCreateFinish = null;

  const fakeMizar = {
    isRunning: true,
    sessionMeta: new Map(),
    on() {
      return () => {};
    },
    setSessionMeta(sid, meta) {
      this.sessionMeta.set(sid, meta);
    },
    getSessionMeta(sid) {
      return this.sessionMeta.get(sid);
    },
    clearSessionMeta(sid) {
      this.sessionMeta.delete(sid);
    },
  };

  const fakeAgy = {
    isSessionLoaded(sid) {
      return Boolean(sid && loaded.has(sid));
    },
    async createSession({ cwd, systemPrompt }) {
      const sessionId = `agy-uuid-${++seq}`;
      if (onBeforeCreateFinish) {
        const hook = onBeforeCreateFinish;
        onBeforeCreateFinish = null;
        await hook(sessionId);
      }
      loaded.add(sessionId);
      createCalls.push({ sessionId, cwd, systemPrompt });
      return { sessionId };
    },
    async ensureSessionLoaded({ sessionId, cwd, systemPrompt }) {
      loadCalls.push({ sessionId, cwd, systemPrompt });
      if (failNextLoad.delete(sessionId)) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      loaded.add(sessionId);
    },
    async runTurn(opts) {
      turnCalls.push(opts);
      if (failNextTurn.delete(opts.sessionId)) {
        return { text: "", error: `Unknown session: ${opts.sessionId}` };
      }
      return { text: `ok:${opts.sessionId}`, error: undefined };
    },
    async getSessionHistory() {
      return { messages: [], lastSeq: 0 };
    },
    async cancelTurn() {
      return false;
    },
  };

  const ctx = new Context();
  ctx.provide("mizar");
  ctx.set("mizar", fakeMizar);
  ctx.provide("agy");
  ctx.set("agy", fakeAgy);
  ctx.provide("federation");
  ctx.set("federation", { hostId: "mbp", hasControlPlane: () => false });

  const mem = new MemoryService(ctx, {
    memoryDir,
    indexDbFile,
    autoRecall: true,
    autoReview: false,
  });
  ctx.provide("megrezMemory");
  ctx.set("megrezMemory", mem);

  const lifeline = new LifelineService(ctx, {
    dbFile: lifelineDbFile,
    segmentNotesDir,
    workspaceRoot,
    defaultProvider: "mock",
    defaultModel: "mock-model",
    steward: { enabled: false },
  });
  ctx.provide("lifeline");
  ctx.set("lifeline", lifeline);

  const neonBot = {
    id: "neon",
    name: "Neon 开发",
    engine: "agy",
    cwd: workspaceRoot,
  };

  function listCursorSessionIds() {
    const db = new DatabaseSync(indexDbFile, { readOnly: true });
    try {
      return db
        .prepare("SELECT session_id FROM memory_session_cursors ORDER BY session_id")
        .all()
        .map((r) => r.session_id);
    } finally {
      db.close();
    }
  }

  return {
    ctx,
    mem,
    lifeline,
    neonBot,
    createCalls,
    loadCalls,
    turnCalls,
    loaded,
    failNextLoad,
    failNextTurn,
    setOnBeforeCreateFinish(fn) {
      onBeforeCreateFinish = fn;
    },
    listCursorSessionIds,
    async cleanup() {
      await ctx.stop();
      rmSync(tmpRoot, { recursive: true, force: true });
    },
  };
}

test("new agy session binds cursor to real sessionId without dumping historical deltas and preserves mid-part deltas", async () => {
  const h = createTestHarness();
  try {
    const retired = "RETIRED_GLOBAL_ENTRY_SHOULD_NOT_APPEAR";
    const activeTeam = "ACTIVE_TEAM_MEMORY_FOR_DM";
    await h.mem.rememberEntry({ scope: "team", text: retired, source: "test", actor: "owner" });
    await h.mem.rememberEntry({ scope: "team", text: activeTeam, source: "test", actor: "owner" });
    await h.mem.rememberEntry({ scope: "team", text: "Infra topic", topic: "infra", source: "test", actor: "owner" });
    await h.mem.forgetEntry({ scope: "team", match: retired, actor: "owner" });
    await h.mem.rememberEntry({ scope: "bot", targetId: "neon", text: "BOT_NEON_MEMORY", source: "test", actor: "neon" });

    const r1 = await h.lifeline.sendTurn({
      lifelineKey: "task:neon:t1",
      bot: h.neonBot,
      platform: "herdr",
      channelId: "t1",
      userId: "owner",
      isOwner: true,
      isGroup: false,
      input: "first turn",
    });
    assert.equal(r1.error, undefined);
    assert.equal(r1.sessionId, "agy-uuid-1");
    assert.ok(h.createCalls[0].systemPrompt.includes("<memory>"));
    assert.ok(h.createCalls[0].systemPrompt.includes(activeTeam));
    assert.ok(h.createCalls[0].systemPrompt.includes("BOT_NEON_MEMORY"));
    assert.ok(h.createCalls[0].systemPrompt.includes("Topics (use recall(topic=...) to read): infra"));
    assert.ok(!h.createCalls[0].systemPrompt.includes(retired));
    assert.ok(!h.turnCalls[0].notices.includes("<memory_delta>"));
    assert.deepEqual(h.listCursorSessionIds(), ["agy-uuid-1"]);

    // Mid-part update must still be delivered on turn 2 without premature cursor advance
    const midPart = "MID_PART_DELTA_FACT";
    await h.mem.rememberEntry({ scope: "team", text: midPart, source: "test", actor: "owner" });
    const r2 = await h.lifeline.sendTurn({
      lifelineKey: "task:neon:t1",
      bot: h.neonBot,
      platform: "herdr",
      channelId: "t1",
      userId: "owner",
      isOwner: true,
      isGroup: false,
      input: "second turn",
    });
    assert.equal(r2.sessionId, "agy-uuid-1");
    assert.equal(h.loadCalls.length, 0);
    assert.ok(h.turnCalls[1].notices.includes("<memory_delta>"));
    assert.ok(h.turnCalls[1].notices.includes(midPart));
    assert.ok(!h.turnCalls[1].notices.includes(retired));

    // Concurrent write during async session/new is captured as delta on first turn without replaying history
    const raceFact = "CONCURRENT_CREATE_SESSION_FACT";
    h.setOnBeforeCreateFinish(async () => {
      await h.mem.rememberEntry({ scope: "team", text: raceFact, source: "test", actor: "owner" });
    });
    const rRace = await h.lifeline.sendTurn({
      lifelineKey: "task:neon:race",
      bot: h.neonBot,
      platform: "herdr",
      channelId: "race",
      userId: "owner",
      isOwner: true,
      isGroup: false,
      input: "race turn",
    });
    assert.equal(rRace.sessionId, "agy-uuid-2");
    assert.ok(!h.createCalls[1].systemPrompt.includes(raceFact));
    assert.ok(h.turnCalls[2].notices.includes("<memory_delta>"));
    assert.ok(h.turnCalls[2].notices.includes(raceFact));
    assert.ok(!h.turnCalls[2].notices.includes(retired));
  } finally {
    await h.cleanup();
  }
});

test("agy rollover and auto-recreate paths preserve Layer A <memory> snapshot and real cursor", async () => {
  const h = createTestHarness();
  try {
    const teamFact = "PERSISTENT_TEAM_MEMORY";
    await h.mem.rememberEntry({ scope: "team", text: teamFact, source: "test", actor: "owner" });
    await h.mem.rememberEntry({ scope: "team", text: "Topic detail", topic: "infra", source: "test", actor: "owner" });

    await h.lifeline.sendTurn({
      lifelineKey: "dm:neon",
      bot: h.neonBot,
      platform: "cli",
      channelId: "cli",
      userId: "owner",
      isOwner: true,
      isGroup: false,
      input: "part 1",
    });
    assert.deepEqual(h.listCursorSessionIds(), ["agy-uuid-1"]);

    // 1. Rollover via startNewPart
    const p2 = await h.lifeline.startNewPart("dm:neon", {
      bot: h.neonBot,
      withHandoff: false,
      reason: "manual",
    });
    assert.equal(p2.sessionId, "agy-uuid-2");
    assert.equal(p2.partNumber, 2);
    assert.ok(h.createCalls[1].systemPrompt.includes("<memory>"));
    assert.ok(h.createCalls[1].systemPrompt.includes(teamFact));
    assert.ok(h.createCalls[1].systemPrompt.includes("Topics (use recall(topic=...) to read): infra"));
    assert.deepEqual(h.listCursorSessionIds(), ["agy-uuid-2"]);

    // 2. Runtime runTurn session-not-found auto-recreate
    h.failNextTurn.add("agy-uuid-2");
    const rRecreate = await h.lifeline.sendTurn({
      lifelineKey: "dm:neon",
      bot: h.neonBot,
      platform: "cli",
      channelId: "cli",
      userId: "owner",
      isOwner: true,
      isGroup: false,
      input: "trigger runtime recreate",
    });
    assert.equal(rRecreate.error, undefined);
    assert.equal(rRecreate.sessionId, "agy-uuid-3");
    assert.ok(h.createCalls[2].systemPrompt.includes("<memory>"));
    assert.ok(h.createCalls[2].systemPrompt.includes(teamFact));
    assert.ok(!h.turnCalls.at(-1).notices.includes("<memory_delta>"));
    assert.deepEqual(h.listCursorSessionIds(), ["agy-uuid-3"]);

    // 3. Load-time ensureSessionLoaded session-not-found auto-recreate
    h.loaded.delete("agy-uuid-3");
    h.failNextLoad.add("agy-uuid-3");
    const rLoadRecreate = await h.lifeline.sendTurn({
      lifelineKey: "dm:neon",
      bot: h.neonBot,
      platform: "cli",
      channelId: "cli",
      userId: "owner",
      isOwner: true,
      isGroup: false,
      input: "trigger load recreate",
    });
    assert.equal(rLoadRecreate.error, undefined);
    assert.equal(rLoadRecreate.sessionId, "agy-uuid-4");
    assert.ok(h.createCalls[3].systemPrompt.includes("<memory>"));
    assert.ok(h.createCalls[3].systemPrompt.includes(teamFact));
    assert.ok(!h.turnCalls.at(-1).notices.includes("<memory_delta>"));
    assert.deepEqual(h.listCursorSessionIds(), ["agy-uuid-4"]);
  } finally {
    await h.cleanup();
  }
});

test("agy group and federated room sessions isolate global team memory and load room memory across create, rollover, and recreate", async () => {
  const h = createTestHarness();
  try {
    const teamSecret = "PRIVATE_GLOBAL_TEAM_SECRET";
    await h.mem.rememberEntry({ scope: "team", text: teamSecret, source: "test", actor: "owner" });
    await h.mem.rememberEntry({ scope: "bot", targetId: "neon", text: "NEON_BOT_FACT", source: "test", actor: "neon" });
    await h.mem.rememberEntry({ scope: "room", targetId: "qq:100000001", text: "QQ_GROUP_SHARED_FACT", source: "test", actor: "owner" });
    await h.mem.rememberEntry({ scope: "room", targetId: "fed:dev-room", text: "FED_ROOM_SHARED_FACT", source: "test", actor: "owner" });

    // Group initial create
    await h.lifeline.sendTurn({
      lifelineKey: "group:qq:100000001:neon",
      bot: h.neonBot,
      platform: "qq",
      channelId: "100000001",
      roomId: "qq:100000001",
      userId: "u1",
      isOwner: false,
      isGroup: true,
      input: "hello group",
    });
    assert.ok(h.createCalls[0].systemPrompt.includes("Context: group team (qq:100000001)"));
    assert.ok(h.createCalls[0].systemPrompt.includes("QQ_GROUP_SHARED_FACT"));
    assert.ok(h.createCalls[0].systemPrompt.includes("NEON_BOT_FACT"));
    assert.ok(!h.createCalls[0].systemPrompt.includes(teamSecret));
    assert.ok(!h.createCalls[0].systemPrompt.includes("[Team Memory]"));
    assert.ok(!h.turnCalls[0].notices.includes("<memory_delta>"));

    // Group rollover without explicit isGroup/roomId (inferred from lifelineKey)
    await h.lifeline.startNewPart("group:qq:100000001:neon", {
      bot: h.neonBot,
      withHandoff: false,
      reason: "manual",
    });
    assert.ok(h.createCalls[1].systemPrompt.includes("Context: group team (qq:100000001)"));
    assert.ok(h.createCalls[1].systemPrompt.includes("QQ_GROUP_SHARED_FACT"));
    assert.ok(!h.createCalls[1].systemPrompt.includes(teamSecret));

    // Group runtime recreate
    h.failNextTurn.add("agy-uuid-2");
    await h.lifeline.sendTurn({
      lifelineKey: "group:qq:100000001:neon",
      bot: h.neonBot,
      platform: "qq",
      channelId: "100000001",
      roomId: "qq:100000001",
      userId: "u1",
      isOwner: false,
      isGroup: true,
      input: "group recreate",
    });
    assert.ok(h.createCalls[2].systemPrompt.includes("QQ_GROUP_SHARED_FACT"));
    assert.ok(!h.createCalls[2].systemPrompt.includes(teamSecret));

    // Federated room initial create + rollover
    await h.lifeline.sendTurn({
      lifelineKey: "room:fed:dev-room:neon",
      bot: h.neonBot,
      platform: "federation",
      channelId: "dev-room",
      roomId: "fed:dev-room",
      userId: "owner",
      isOwner: true,
      isGroup: true,
      input: "hello fed room",
    });
    assert.ok(h.createCalls[3].systemPrompt.includes("Context: group team (fed:dev-room)"));
    assert.ok(h.createCalls[3].systemPrompt.includes("FED_ROOM_SHARED_FACT"));
    assert.ok(!h.createCalls[3].systemPrompt.includes(teamSecret));

    await h.lifeline.startNewPart("room:fed:dev-room:neon", {
      bot: h.neonBot,
      withHandoff: false,
      reason: "manual",
    });
    assert.ok(h.createCalls[4].systemPrompt.includes("Context: group team (fed:dev-room)"));
    assert.ok(h.createCalls[4].systemPrompt.includes("FED_ROOM_SHARED_FACT"));
    assert.ok(!h.createCalls[4].systemPrompt.includes(teamSecret));

    // Verify Mizar renderFrozenSnapshot + consumeDeltaNotice path remains unchanged
    const mizarSnap = h.mem.renderFrozenSnapshot({
      sessionId: "mizar-uuid-1",
      botId: "chief",
      isGroup: false,
    });
    assert.ok(mizarSnap.includes(teamSecret));
    assert.equal(
      h.mem.consumeDeltaNotice({ sessionId: "mizar-uuid-1", botId: "chief", isGroup: false }),
      null,
    );
    await h.mem.rememberEntry({ scope: "team", text: "MIZAR_MID_PART_FACT", source: "test", actor: "owner" });
    const mizarDelta = h.mem.consumeDeltaNotice({ sessionId: "mizar-uuid-1", botId: "chief", isGroup: false });
    assert.ok(mizarDelta?.includes("MIZAR_MID_PART_FACT"));
  } finally {
    await h.cleanup();
  }
});
