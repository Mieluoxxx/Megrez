import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AgyService,
  Context,
  FederationService,
  HerdrBridgeService,
  LifelineService,
  MegrezControlPlane,
  OutboxService,
  TeamService,
} from "../dist/index.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 20, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await predicate();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ""}`,
  );
}

function createFakeMizarClient() {
  const listeners = new Map();
  let seq = 0;
  const pendingTurns = new Map();

  const emit = (event, payload) => {
    for (const cb of listeners.get(event) ?? []) {
      cb(payload);
    }
  };

  const client = {
    ready: { protocolVersion: "2.0", bridgeVersion: "mizar-test" },
    on(event, cb) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(cb);
      return () => set.delete(cb);
    },
    async createSession({ title }) {
      seq += 1;
      return { sessionId: `mizar-sess-${seq}`, title };
    },
    async setPromptSection() {},
    async removePromptSection() {},
    async setSessionToolPolicy() {},
    async setHandoffConfig() {},
    async appendNotice() {},
    async cancelTurn() {
      return { cancelled: true };
    },
    async getSessionHistory() {
      return { messages: [], lastSeq: 0 };
    },
    async getContextPressure() {
      return null;
    },
    async runTurnAndWait(params) {
      const d = deferred();
      const key = params.metadata?.lifelineKey ?? params.sessionId;
      pendingTurns.set(key, {
        sessionId: params.sessionId,
        params,
        resolve: d.resolve,
        reject: d.reject,
      });
      return d.promise;
    },
    emit,
    pendingTurns,
  };

  const mizar = {
    workspace: os.tmpdir(),
    defaultProvider: "test-provider",
    defaultModel: "test-model",
    codemodeOnly: false,
    client,
    async addPromptSection() {},
    async syncDynamicPromptSections() {},
    async registerTool() {},
    getSessionMeta() {
      return undefined;
    },
    setSessionMeta() {},
    clearSessionMeta() {},
    getActivatedTools() {
      return new Set();
    },
    isToolDeferred() {
      return false;
    },
    setAllowedDeferredTools() {},
    listToolsByCapability() {
      return [];
    },
  };

  return { mizar, client, emit, pendingTurns };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function createNdjsonRpcClient(host, port) {
  const socket = net.createConnection({ host, port });
  let buf = "";
  let nextId = 1;
  const pending = new Map();
  const notifications = [];

  socket.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || "RPC error"));
        else entry.resolve(msg.result);
      } else if (msg.method) {
        notifications.push(msg);
      }
    }
  });

  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const close = () => {
    socket.destroy();
  };

  return {
    ready: new Promise((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    }),
    call,
    notifications,
    close,
  };
}

test("LifelineService + TeamService aggregate dm/task/room concurrency, substates (mizar & agy), Needs You states, and dmDoneAt rules", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "megrez-status-agg-"));
  try {
    const { mizar, emit, pendingTurns } = createFakeMizarClient();
    const agyPending = new Map();
    const fakeAgy = {
      agentVersion: "agy-test",
      modelCatalog: { models: [], efforts: [], currentModel: "neon", currentThoughtLevel: "high" },
      onUsageUpdate: () => () => {},
      getContextPressure: () => null,
      isSessionActive: (sid) => agyPending.has(sid),
      async createSession() {
        const sid = `agy-sess-${agyPending.size + 1}`;
        return { sessionId: sid };
      },
      async getSessionHistory() {
        return { messages: [], lastSeq: 0 };
      },
      async runTurn(opts) {
        const d = deferred();
        agyPending.set(opts.sessionId, { opts, resolve: d.resolve });
        return d.promise;
      },
    };

    const ctx = new Context();
    ctx.provide("mizar");
    ctx.provide("agy");
    ctx.mizar = mizar;
    ctx.agy = fakeAgy;

    ctx.plugin(LifelineService, {
      dbFile: false,
      segmentNotesDir: path.join(tmpDir, "notes"),
      workspaceRoot: tmpDir,
      steward: { enabled: false },
    });
    ctx.plugin(OutboxService, { dbFile: false });
    const bots = [
      { id: "neon", name: "Neon", role: "Dev", engine: "mizar", cwd: tmpDir },
      { id: "astra", name: "Astra", role: "Agy Dev", engine: "agy", cwd: tmpDir },
    ];
    ctx.plugin(TeamService, {
      coordinationFile: false,
      workspaceRoot: tmpDir,
      bots,
      mainBotIds: ["neon"],
      defaultBotId: "neon",
    });

    await ctx.start();
    const lifeline = ctx.lifeline;
    const outbox = ctx.outbox;
    const team = ctx.team;

    const events = [];
    const offEvents = team.onBotStatusChange((ev) => events.push(ev));

    try {
      // Initial idle
      assert.equal(team.getBotLiveStatus("neon"), "idle");
      const initDetail = team.getBotLiveStatusDetail("neon");
      assert.equal(initDetail.primaryState, "idle");
      assert.equal(initDetail.activeCount, 0);
      assert.equal(initDetail.substate, null);
      assert.equal(initDetail.dmDoneAt, 0);

      // 1. Concurrent dm: + task: + room: turns on Mizar bot
      const dmTurn = lifeline.sendTurn({
        lifelineKey: "dm:neon",
        bot: bots[0],
        isMainBot: true,
        isGroup: false,
        platform: "herdr",
        channelId: "dm:neon",
        userId: "owner",
        isOwner: true,
        input: "hello dm",
      });
      await waitFor(() => pendingTurns.has("dm:neon"), { label: "dm:neon turn" });
      let detail = team.getBotLiveStatusDetail("neon");
      assert.equal(detail.status, "working");
      assert.equal(detail.primaryState, "working");
      assert.equal(detail.activeCount, 1);
      assert.equal(detail.substate, "think");

      // Queue a second turn behind dm:neon
      const queuedDmTurn = lifeline.sendTurn({
        lifelineKey: "dm:neon",
        bot: bots[0],
        isMainBot: true,
        isGroup: false,
        platform: "herdr",
        channelId: "dm:neon",
        userId: "owner",
        isOwner: true,
        input: "queued follow-up",
      });
      assert.equal(team.getBotLiveStatusDetail("neon").queuedCount, 1);

      // Start isolated task: and room: concurrently
      const taskTurn = lifeline.sendTurn({
        lifelineKey: "task:neon:38",
        bot: bots[0],
        isMainBot: true,
        isGroup: false,
        platform: "herdr",
        channelId: "task:neon:38",
        userId: "owner",
        isOwner: true,
        input: "work on task 38",
      });
      const roomTurn = lifeline.sendTurn({
        lifelineKey: "room:fed:r1:neon",
        bot: bots[0],
        isMainBot: true,
        isGroup: true,
        roomId: "r1",
        platform: "federation",
        channelId: "r1",
        userId: "owner",
        isOwner: true,
        input: "room ping",
      });
      await waitFor(
        () => pendingTurns.has("task:neon:38") && pendingTurns.has("room:fed:r1:neon"),
        { label: "task & room turns" },
      );

      detail = team.getBotLiveStatusDetail("neon");
      assert.equal(detail.activeCount, 3);
      assert.deepEqual(
        [...detail.activeSessions].sort(),
        ["dm:neon", "room:fed:r1:neon", "task:neon:38"],
      );

      // Substate transitions: think -> work (tool call) -> think (tool result) -> speak (text delta)
      const taskSid = pendingTurns.get("task:neon:38").sessionId;
      emit("agent.tool_call", { sessionId: taskSid, callId: "tc-1", name: "bash", arguments: "{}" });
      assert.equal(team.getBotLiveStatusDetail("neon").substate, "work");

      emit("agent.tool_result", {
        sessionId: taskSid,
        toolCallId: "tc-1",
        name: "bash",
        content: "ok",
        isError: false,
        blocked: false,
        details: {},
      });
      assert.equal(team.getBotLiveStatusDetail("neon").substate, "think");

      const dmSid = pendingTurns.get("dm:neon").sessionId;
      emit("agent.text_delta", { sessionId: dmSid, text: "Here is the answer" });
      assert.equal(team.getBotLiveStatusDetail("neon").substate, "speak");

      // Completing isolated task: and room: MUST NOT trigger dmDoneAt
      pendingTurns.get("task:neon:38").resolve({ reason: "completed", text: "Task 38 done", steps: 1 });
      pendingTurns.get("room:fed:r1:neon").resolve({ reason: "completed", text: "Room reply", steps: 1 });
      await Promise.all([taskTurn, roomTurn]);
      assert.equal(team.getBotLiveStatusDetail("neon").dmDoneAt, 0);

      // Completing dm: with substantive reply sets dmDoneAt, then queued turn starts immediately
      pendingTurns.get("dm:neon").resolve({ reason: "completed", text: "Substantive DM reply", steps: 1 });
      await dmTurn;
      const firstDoneAt = team.getBotLiveStatusDetail("neon").dmDoneAt;
      assert.ok(firstDoneAt > 0, "dm: substantive completion must set dmDoneAt");

      // Wait for queued turn to start and finish with [PASS] -> must NOT bump dmDoneAt
      await waitFor(
        () => pendingTurns.get("dm:neon")?.params?.input === "queued follow-up",
        { label: "queued dm turn start" },
      );
      pendingTurns.get("dm:neon").resolve({ reason: "completed", text: "[PASS]", steps: 1 });
      await queuedDmTurn;
      assert.equal(team.getBotLiveStatusDetail("neon").dmDoneAt, firstDoneAt);
      assert.equal(team.getBotLiveStatus("neon"), "idle");

      // Silent schedule_no_news must NOT bump dmDoneAt even if run on dm: or schedule:
      const schedTurn = lifeline.sendTurn({
        lifelineKey: "schedule:job-1",
        bot: bots[0],
        isMainBot: true,
        isGroup: false,
        platform: "schedule",
        channelId: "schedule:job-1",
        userId: "schedule",
        isOwner: true,
        triggerSource: "schedule",
        input: "routine check",
      });
      await waitFor(() => pendingTurns.has("schedule:job-1"), { label: "schedule turn" });
      const schedSid = pendingTurns.get("schedule:job-1").sessionId;
      emit("agent.tool_call", {
        sessionId: schedSid,
        callId: "tc-sched",
        name: "schedule_no_news",
        arguments: "{}",
      });
      pendingTurns.get("schedule:job-1").resolve({ reason: "completed", text: "No news", steps: 1 });
      await schedTurn;
      assert.equal(team.getBotLiveStatusDetail("neon").dmDoneAt, firstDoneAt);

      // Even if a dm: turn invokes schedule_no_news, it must NOT bump dmDoneAt
      const silentDmTurn = lifeline.sendTurn({
        lifelineKey: "dm:neon",
        bot: bots[0],
        isMainBot: true,
        isGroup: false,
        platform: "herdr",
        channelId: "dm:neon",
        userId: "owner",
        isOwner: true,
        input: "silent routine",
      });
      await waitFor(() => pendingTurns.has("dm:neon") && pendingTurns.get("dm:neon").params.input === "silent routine", {
        label: "silent dm turn",
      });
      const silentSid = pendingTurns.get("dm:neon").sessionId;
      emit("agent.tool_call", {
        sessionId: silentSid,
        callId: "tc-no-news",
        name: "schedule_no_news",
        arguments: "{}",
      });
      pendingTurns.get("dm:neon").resolve({ reason: "completed", text: "All quiet", steps: 1 });
      await silentDmTurn;
      assert.equal(team.getBotLiveStatusDetail("neon").dmDoneAt, firstDoneAt);

      // 2. Needs You states: waiting_approval (outbox), waiting_ask (coordination), blocked, error
      const approvalEv = await outbox.publish({
        botId: "neon",
        kind: "approval",
        level: "L2",
        title: "Approve production deploy",
        body: "Needs confirmation",
      });
      detail = team.getBotLiveStatusDetail("neon");
      assert.equal(detail.status, "waiting_approval");
      assert.equal(detail.primaryState, "needs_you");
      assert.equal(detail.severity, "warn");
      assert.equal(detail.reason, "Approve production deploy");

      outbox.ack({ id: approvalEv.id });
      assert.equal(team.getBotLiveStatus("neon"), "idle");

      const work = team.coordination.createWork({
        batchId: "b-1",
        callerBotId: "chief",
        calleeBotId: "neon",
        callerLifelineKey: "dm:chief",
        goal: "Check schema",
        deliverTo: "me",
      });
      const asked = team.coordination.markWaitingAsk(work.id, "Use v1 or v2?");
      assert.equal(asked.ok, true);
      detail = team.getBotLiveStatusDetail("neon");
      assert.equal(detail.status, "waiting_ask");
      assert.equal(detail.primaryState, "needs_you");
      assert.equal(detail.severity, "warn");
      assert.equal(detail.reason, "Use v1 or v2?");

      team.coordination.answerAsk(work.id, "Use v2");
      assert.equal(team.getBotLiveStatus("neon"), "idle");

      team.setBotBlocked("neon", "Waiting on external credential");
      detail = team.getBotLiveStatusDetail("neon");
      assert.equal(detail.status, "blocked");
      assert.equal(detail.primaryState, "needs_you");
      assert.equal(detail.severity, "warn");
      team.clearBotBlocked("neon");
      assert.equal(team.getBotLiveStatus("neon"), "idle");

      // Error state from failed turn, then cleared on next turn start
      const errTurn = lifeline.sendTurn({
        lifelineKey: "dm:neon",
        bot: bots[0],
        isMainBot: true,
        isGroup: false,
        platform: "herdr",
        channelId: "dm:neon",
        userId: "owner",
        isOwner: true,
        input: "trigger error",
      });
      await waitFor(() => pendingTurns.get("dm:neon")?.params?.input === "trigger error", {
        label: "error turn",
      });
      pendingTurns.get("dm:neon").resolve({
        reason: "error",
        text: "",
        errorDetail: { message: "Upstream 502" },
      });
      await errTurn;
      detail = team.getBotLiveStatusDetail("neon");
      assert.equal(detail.status, "error");
      assert.equal(detail.primaryState, "needs_you");
      assert.equal(detail.severity, "error");
      assert.equal(detail.reason, "Upstream 502");
      assert.equal(detail.dmDoneAt, firstDoneAt);

      // 3. Agy engine real-time substates + waiting_approval
      const agyTurn = lifeline.sendTurn({
        lifelineKey: "dm:astra",
        bot: bots[1],
        isMainBot: false,
        isGroup: false,
        platform: "herdr",
        channelId: "dm:astra",
        userId: "owner",
        isOwner: true,
        input: "run agy flow",
      });
      await waitFor(() => agyPending.size === 1, { label: "agy turn start" });
      const [agySid, agyEntry] = Array.from(agyPending.entries())[0];
      assert.equal(team.getBotLiveStatusDetail("astra").substate, "think");

      agyEntry.opts.sink.onToolCall({
        sessionId: agySid,
        callId: "agy-tc-1",
        name: "run_command",
        arguments: "{}",
      });
      assert.equal(team.getBotLiveStatusDetail("astra").substate, "work");

      agyEntry.opts.sink.onApprovalRequired({
        sessionId: agySid,
        requestId: "perm-1",
        reason: "Allow shell command?",
      });
      detail = team.getBotLiveStatusDetail("astra");
      assert.equal(detail.status, "waiting_approval");
      assert.equal(detail.primaryState, "needs_you");
      assert.equal(detail.severity, "warn");
      assert.equal(detail.reason, "Allow shell command?");

      agyEntry.opts.sink.onApprovalResolved({
        sessionId: agySid,
        requestId: "perm-1",
        approved: true,
      });
      assert.equal(team.getBotLiveStatus("astra"), "working");

      agyEntry.opts.sink.onToolResult({
        sessionId: agySid,
        toolCallId: "agy-tc-1",
        name: "run_command",
        content: "done",
        isError: false,
        blocked: false,
        details: {},
      });
      agyEntry.opts.sink.onTextDelta("Finished Agy reply");
      assert.equal(team.getBotLiveStatusDetail("astra").substate, "speak");

      agyEntry.resolve({ reason: "completed", text: "Finished Agy reply" });
      await agyTurn;
      detail = team.getBotLiveStatusDetail("astra");
      assert.equal(detail.status, "idle");
      assert.ok(detail.dmDoneAt > 0, "agy dm: completion sets dmDoneAt");
      assert.ok(events.length > 0, "status change events were emitted");
    } finally {
      offEvents();
      await ctx.stop();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Event-driven sync pushes status immediately to Control Plane /v1/fleet (without flattening to live) and broadcasts bot.status over TCP", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "megrez-status-cp-"));
  const cpHome = path.join(tmpDir, "cp");
  const hostHome = path.join(tmpDir, "host");

  const cpHttpPort = await getFreePort();
  const cpTcpPort = await getFreePort();
  const bridgeListenPort = await getFreePort();

  const cp = new MegrezControlPlane({
    homeDir: cpHome,
    dbFile: false,
    httpBind: "127.0.0.1",
    httpPort: cpHttpPort,
    tcpBind: "127.0.0.1",
    tcpPort: cpTcpPort,
    clusterToken: "test-cluster-token-123456",
    hostOnlineTtlMs: 5_000,
  });

  let cpClient = null;
  let bridgeClient = null;
  const ctx = new Context();

  try {
    const { httpAddr, tcpAddr } = await cp.start();
    const cpHttpUrl = `http://${httpAddr}`;
    const [cpTcpHost, cpTcpPortStr] = tcpAddr.split(":");
    const resolvedCpTcpPort = Number(cpTcpPortStr);

    const { mizar, emit, pendingTurns } = createFakeMizarClient();
    ctx.provide("mizar");
    ctx.mizar = mizar;

    ctx.plugin(LifelineService, {
      dbFile: false,
      segmentNotesDir: path.join(tmpDir, "notes"),
      workspaceRoot: tmpDir,
      steward: { enabled: false },
    });
    const bot = { id: "neon", name: "Neon", role: "Dev", engine: "mizar", cwd: tmpDir };
    ctx.plugin(TeamService, {
      coordinationFile: false,
      workspaceRoot: tmpDir,
      bots: [bot],
      mainBotIds: ["neon"],
      defaultBotId: "neon",
    });
    ctx.plugin(FederationService, {
      hostId: "mbp",
      port: bridgeListenPort,
      homeDir: hostHome,
      dbFile: false,
      enableHerdrCore: false,
      controlPlane: {
        url: cpHttpUrl,
        token: cp.ownerToken,
        // Intentionally huge keepalive interval to prove sync is event-driven, not 15s polling!
        intervalMs: 60_000,
      },
    });
    ctx.plugin(HerdrBridgeService, {
      bindHost: "127.0.0.1",
      port: bridgeListenPort,
      homeDir: hostHome,
    });

    await ctx.start();
    const lifeline = ctx.lifeline;
    const team = ctx.team;
    const bridge = ctx.herdrBridge;

    // Connect TCP clients to both Control Plane and local HerdrBridge
    cpClient = createNdjsonRpcClient(cpTcpHost, resolvedCpTcpPort);
    await cpClient.ready;
    await cpClient.call("auth.hello", { token: cp.ownerToken });

    bridgeClient = createNdjsonRpcClient("127.0.0.1", bridgeListenPort);
    await bridgeClient.ready;
    await bridgeClient.call("auth.hello", { token: bridge.apiToken });

    const fetchFleet = async () => {
      const res = await fetch(`${cpHttpUrl}/v1/fleet`, {
        headers: { authorization: `Bearer ${cp.ownerToken}` },
      });
      assert.equal(res.status, 200);
      return res.json();
    };
    // Wait for boot heartbeat
    await waitFor(
      async () => {
        const f = await fetchFleet();
        return f.bots?.some((b) => b.id === "neon" && b.status === "idle");
      },
      { label: "initial idle fleet registration" },
    );

    // Ensure Control Plane never flattens idle to "live"
    const initialFleet = await fetchFleet();
    assert.equal(initialFleet.bots[0].status, "idle");
    assert.equal(initialFleet.bots[0].primary_state, "idle");
    assert.equal(initialFleet.hosts[0].bots[0].status, "idle");

    // 1. Trigger task: turn -> immediately syncs working + substate + active_count without 15s wait
    const startedAt = Date.now();
    const taskTurn = lifeline.sendTurn({
      lifelineKey: "task:neon:99",
      bot,
      isMainBot: true,
      isGroup: false,
      platform: "herdr",
      channelId: "task:neon:99",
      userId: "owner",
      isOwner: true,
      input: "build feature",
    });
    await waitFor(() => pendingTurns.has("task:neon:99"), { label: "task turn start" });
    emit("agent.tool_call", {
      sessionId: pendingTurns.get("task:neon:99").sessionId,
      callId: "tc-99",
      name: "bash",
      arguments: "{}",
    });

    await waitFor(
      async () => {
        const f = await fetchFleet();
        const b = f.bots?.[0];
        return b?.status === "working" && b?.substate === "work" && b?.active_count === 1;
      },
      { timeoutMs: 2500, label: "working/work event sync to CP" },
    );
    assert.ok(Date.now() - startedAt < 5_000, "Event-driven sync must not wait for 15s heartbeat");

    // Both CP TCP client and local HerdrBridge client receive real-time `bot.status` pushes
    await waitFor(
      () =>
        bridgeClient.notifications.some(
          (n) => n.method === "bot.status" && n.params?.status === "working" && n.params?.substate === "work",
        ) &&
        cpClient.notifications.some(
          (n) => n.method === "bot.status" && n.params?.status === "working" && n.params?.substate === "work",
        ),
      { timeoutMs: 2500, label: "TCP bot.status notifications" },
    );

    // Finish task turn with error -> CP preserves `error` (not flattened to "live")
    pendingTurns.get("task:neon:99").resolve({
      reason: "error",
      text: "",
      errorDetail: { message: "Build failed" },
    });
    await taskTurn;

    await waitFor(
      async () => {
        const f = await fetchFleet();
        const b = f.bots?.[0];
        return (
          b?.status === "error" &&
          b?.primary_state === "needs_you" &&
          b?.severity === "error" &&
          b?.status_reason === "Build failed"
        );
      },
      { timeoutMs: 2500, label: "error state preserved in /v1/fleet" },
    );

    // waiting_ask also preserved in /v1/fleet without flattening
    lifeline.clearBotError("neon");
    const work = team.coordination.createWork({
      batchId: "b-cp",
      callerBotId: "chief",
      calleeBotId: "neon",
      callerLifelineKey: "dm:chief",
      goal: "Ask owner",
      deliverTo: "me",
    });
    team.coordination.markWaitingAsk(work.id, "Confirm rollout?");
    await waitFor(
      async () => {
        const f = await fetchFleet();
        const b = f.bots?.[0];
        return (
          b?.status === "waiting_ask" &&
          b?.primary_state === "needs_you" &&
          b?.severity === "warn" &&
          b?.status_reason === "Confirm rollout?"
        );
      },
      { timeoutMs: 2500, label: "waiting_ask preserved in /v1/fleet" },
    );
    team.coordination.answerAsk(work.id, "Go ahead");

    // dm: substantive completion immediately syncs dm_done_at to /v1/fleet
    const dmTurn = lifeline.sendTurn({
      lifelineKey: "dm:neon",
      bot,
      isMainBot: true,
      isGroup: false,
      platform: "herdr",
      channelId: "dm:neon",
      userId: "owner",
      isOwner: true,
      input: "status report",
    });
    await waitFor(() => pendingTurns.has("dm:neon"), { label: "dm turn start" });
    pendingTurns.get("dm:neon").resolve({ reason: "completed", text: "All green!", steps: 1 });
    await dmTurn;

    const doneFleet = await waitFor(
      async () => {
        const f = await fetchFleet();
        const b = f.bots?.[0];
        return b?.status === "idle" && Number(b?.dm_done_at) > 0 ? f : null;
      },
      { timeoutMs: 2500, label: "dm_done_at synced to /v1/fleet" },
    );
    assert.ok(doneFleet.hosts[0].bots[0].dmDoneAt > 0);
    assert.equal(doneFleet.bots[0].dm_done_at, doneFleet.hosts[0].bots[0].dmDoneAt);

    // Offline host normalization: simulate expired last_seen_at
    cp["db"].prepare("UPDATE cp_hosts SET last_seen_at = ? WHERE host_id = ?").run(Date.now() - 120_000, "mbp");
    const offlineFleet = await fetchFleet();
    assert.equal(offlineFleet.hosts[0].online, false);
    assert.equal(offlineFleet.bots[0].status, "offline");
    assert.equal(offlineFleet.bots[0].primary_state, "offline");
    assert.equal(offlineFleet.bots[0].substate, null);
    assert.equal(offlineFleet.bots[0].active_count, 0);
    assert.equal(offlineFleet.hosts[0].bots[0].status, "offline");
    assert.equal(offlineFleet.hosts[0].bots[0].primaryState, "offline");
  } finally {
    cpClient?.close();
    bridgeClient?.close();
    await ctx.stop().catch(() => undefined);
    await cp.stop().catch(() => undefined);
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AgyService permissionHandler triggers onApprovalRequired/onApprovalResolved and Control Plane SSE streams bot.status", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "megrez-status-perm-sse-"));
  const cpHome = path.join(tmpDir, "cp");
  const cpHttpPort = await getFreePort();
  const cp = new MegrezControlPlane({
    homeDir: cpHome,
    dbFile: false,
    httpBind: "127.0.0.1",
    httpPort: cpHttpPort,
    tcpPort: false,
    clusterToken: "test-sse-token-123456",
  });

  try {
    // 1. Verify AgyService permissionHandler emits approval lifecycle on active turn sink
    const permGate = deferred();
    const sentRaw = [];
    const sinkEvents = [];
    const ctx = new Context();
    const agy = new AgyService(ctx, {
      workspace: tmpDir,
      permissionHandler: async ({ options }) => {
        await permGate.promise;
        return { outcome: { outcome: "selected", optionId: options[0].optionId } };
      },
    });
    agy["sendRaw"] = (msg) => sentRaw.push(msg);
    const fakeTurn = {
      sessionId: "agy-perm-1",
      step: 1,
      idleTimer: null,
      onIdleTimeout: () => {},
      sink: {
        onApprovalRequired: (ev) => sinkEvents.push({ type: "required", ev }),
        onApprovalResolved: (ev) => sinkEvents.push({ type: "resolved", ev }),
      },
    };
    agy["activeTurns"].set("agy-perm-1", fakeTurn);

    const pendingPerm = agy["handleReverseRequest"](42, "session/request_permission", {
      sessionId: "agy-perm-1",
      title: "Run git push",
      options: [{ optionId: "opt-allow", kind: "allow_once" }],
    });
    assert.equal(sinkEvents.length, 1);
    assert.equal(sinkEvents[0].type, "required");
    assert.equal(sinkEvents[0].ev.reason, "Run git push");

    permGate.resolve();
    await pendingPerm;
    if (fakeTurn.idleTimer) clearTimeout(fakeTurn.idleTimer);
    agy["activeTurns"].delete("agy-perm-1");
    assert.equal(sinkEvents.length, 2);
    assert.equal(sinkEvents[1].type, "resolved");
    assert.equal(sinkEvents[1].ev.approved, true);
    assert.equal(sentRaw[0].id, 42);
    assert.equal(sentRaw[0].result.outcome.optionId, "opt-allow");

    // 2. Verify Control Plane SSE endpoint streams bot.status on heartbeat transition
    const { httpAddr } = await cp.start();
    const sseAbort = new AbortController();
    const sseRes = await fetch(`http://${httpAddr}/v1/fleet/events`, {
      headers: { authorization: `Bearer ${cp.ownerToken}` },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    const readPump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
        }
      } catch {
        // expected on abort
      }
    })();

    cp.recordHeartbeat({
      hostId: "mbp",
      hostname: "mbp.local",
      ips: ["10.0.0.2"],
      port: 7878,
      apiToken: "tok",
      bots: [
        {
          id: "neon",
          address: "neon@mbp",
          hostId: "mbp",
          name: "Neon",
          engine: "agy",
          role: "Dev",
          profile: "developer",
          isMain: false,
          private: false,
          status: "waiting_approval",
          primaryState: "needs_you",
          substate: null,
          activeCount: 1,
          queuedCount: 0,
          activeSessions: ["dm:neon"],
          severity: "warn",
          statusReason: "Run git push",
          dmDoneAt: 0,
          cwd: tmpDir,
          model: "agy",
        },
      ],
    });

    await waitFor(
      () => sseBuf.includes("event: bot.status") && sseBuf.includes('"waiting_approval"'),
      { timeoutMs: 2500, label: "SSE bot.status waiting_approval event" },
    );
    sseAbort.abort();
    await readPump;
  } finally {
    await cp.stop().catch(() => undefined);
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
