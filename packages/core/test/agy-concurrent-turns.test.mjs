import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AgyService } from "../dist/agy.js";
import { Context } from "../dist/runtime.js";

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createRecordingSink() {
  return {
    stepStarts: [],
    stepEnds: [],
    reasoning: [],
    text: [],
    toolCalls: [],
    toolResults: [],
    onStepStart(evt) {
      this.stepStarts.push(evt);
    },
    onStepEnd(evt) {
      this.stepEnds.push(evt);
    },
    onReasoningDelta(delta) {
      this.reasoning.push(delta);
    },
    onTextDelta(delta) {
      this.text.push(delta);
    },
    onToolCall(evt) {
      this.toolCalls.push(evt);
    },
    onToolResult(evt) {
      this.toolResults.push(evt);
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createFakeAgyBinary(tmpDir) {
  const scriptPath = path.join(tmpDir, "fake-agy");
  const script = `#!${process.execPath}
import readline from "node:readline";

let nextSession = 1;
const activePrompts = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { agentInfo: { version: "fake-1.0" } } });
    return;
  }

  if (msg.method === "session/new") {
    const sessionId = "fake-sess-" + nextSession++;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }

  if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/cancel") {
    const sid = msg.params?.sessionId;
    const pending = activePrompts.get(sid);
    if (pending) {
      clearTimeout(pending.timer);
      activePrompts.delete(sid);
      send({ jsonrpc: "2.0", id: pending.id, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    const text = msg.params?.prompt?.[0]?.text ?? "";
    const matchDelay = text.match(/DELAY:(\\d+)/);
    const delayMs = matchDelay ? Number(matchDelay[1]) : 20;
    const shouldCrash = text.includes("CRASH");

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: { sessionUpdate: "agent_message_chunk", content: "start:" + sid + "|" },
      },
    });

    if (shouldCrash) {
      setTimeout(() => {
        process.stderr.write("simulated crash\\n");
        process.exit(1);
      }, delayMs);
      return;
    }

    const timer = setTimeout(() => {
      activePrompts.delete(sid);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: "done:" + sid },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } },
      });
    }, delayMs);
    activePrompts.set(sid, { id: msg.id, timer });
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test("concurrent sessions isolate tool steps, streams, usage, and final replies without overwriting each other", async () => {
  const cwd = process.cwd();
  const agy = new AgyService(new Context(), { workspace: cwd, idleTimeoutMs: 0 });
  agy.ensureStarted = async () => {};
  agy.ensureSessionRecord("sess-a").loaded = true;
  agy.ensureSessionRecord("sess-b").loaded = true;

  const prompts = new Map();
  agy.acpRequest = async (method, params) => {
    if (method === "session/prompt") {
      const d = createDeferred();
      prompts.set(params.sessionId, d);
      return d.promise;
    }
    return {};
  };

  const sinkA = createRecordingSink();
  const sinkB = createRecordingSink();

  const turnA = agy.runTurn({ sessionId: "sess-a", cwd, input: "review task #26", sink: sinkA });
  await sleep(5);
  assert.equal(agy.isSessionActive("sess-a"), true);
  assert.equal(agy.isSessionActive("sess-b"), false);

  // Session A begins before Session B starts
  agy.handleNotification("session/update", {
    sessionId: "sess-a",
    update: { sessionUpdate: "agent_thought_chunk", content: "A-think-1;" },
  });
  agy.handleNotification("session/update", {
    sessionId: "sess-a",
    update: { sessionUpdate: "tool_call", toolCallId: "tc-a-1", name: "read_file", rawInput: { path: "a1.ts" } },
  });
  agy.handleNotification("session/update", {
    sessionId: "sess-a",
    update: { sessionUpdate: "tool_call_update", toolCallId: "tc-a-1", status: "completed", rawOutput: "ok-a1" },
  });

  // Session B starts concurrently (previously overwrote this.activeTurn)
  const turnB = agy.runTurn({ sessionId: "sess-b", cwd, input: "review task #27", sink: sinkB });
  await sleep(5);
  assert.equal(agy.isSessionActive("sess-a"), true);
  assert.equal(agy.isSessionActive("sess-b"), true);

  // Interleaved updates for both sessions + an ambiguous update without sessionId
  agy.handleNotification("session/update", {
    update: { sessionUpdate: "agent_message_chunk", content: "SHOULD-NOT-ROUTE" },
  });
  agy.handleNotification("session/update", {
    sessionId: "sess-b",
    update: { sessionUpdate: "agent_thought_chunk", content: "B-think-1;" },
  });
  agy.handleNotification("session/update", {
    sessionId: "sess-b",
    update: { sessionUpdate: "tool_call", toolCallId: "tc-b-1", name: "run_command", rawInput: { cmd: "ls" } },
  });
  agy.handleNotification("session/update", {
    sessionId: "sess-a",
    update: { sessionUpdate: "tool_call", toolCallId: "tc-a-2", name: "grep", rawInput: { q: "activeTurn" } },
  });
  agy.handleNotification("session/update", {
    sessionId: "sess-b",
    update: { sessionUpdate: "tool_call_update", toolCallId: "tc-b-1", status: "completed", rawOutput: "ok-b1" },
  });
  agy.handleNotification("session/update", {
    sessionId: "sess-b",
    update: { sessionUpdate: "agent_message_chunk", content: "Final reply B" },
  });
  agy.handleNotification("session/update", {
    sessionId: "sess-b",
    update: { sessionUpdate: "usage_update", used: 5000, size: 200000 },
  });

  // Finish Session B while Session A continues streaming
  prompts.get("sess-b").resolve({ stopReason: "end_turn" });
  const resB = await turnB;
  assert.equal(resB.reason, "completed");
  assert.equal(resB.text, "Final reply B");
  assert.equal(agy.isSessionActive("sess-b"), false);
  assert.equal(agy.isSessionActive("sess-a"), true);

  // Session A continues emitting tool results and final report after Session B finished
  agy.handleNotification("session/update", {
    sessionId: "sess-a",
    update: { sessionUpdate: "tool_call_update", toolCallId: "tc-a-2", status: "completed", rawOutput: "ok-a2" },
  });
  agy.handleNotification("session/update", {
    sessionId: "sess-a",
    update: { sessionUpdate: "agent_message_chunk", content: "Final " },
  });
  agy.handleNotification("session/update", {
    sessionId: "sess-a",
    update: { sessionUpdate: "agent_message_chunk", content: "report A" },
  });
  agy.handleNotification("session/update", {
    sessionId: "sess-a",
    update: { sessionUpdate: "usage_update", used: 12000, size: 200000 },
  });

  prompts.get("sess-a").resolve({ stopReason: "end_turn" });
  const resA = await turnA;

  assert.equal(resA.reason, "completed");
  assert.equal(resA.text, "Final report A");
  assert.equal(agy.isSessionActive("sess-a"), false);

  assert.deepEqual(sinkA.reasoning, ["A-think-1;"]);
  assert.deepEqual(sinkA.text, ["Final ", "report A"]);
  assert.deepEqual(sinkA.toolCalls.map((t) => t.callId), ["tc-a-1", "tc-a-2"]);
  assert.deepEqual(sinkA.toolResults.map((t) => t.toolCallId), ["tc-a-1", "tc-a-2"]);
  assert.deepEqual(sinkA.stepEnds.map((s) => s.step), [1, 2]);

  assert.deepEqual(sinkB.reasoning, ["B-think-1;"]);
  assert.deepEqual(sinkB.text, ["Final reply B"]);
  assert.deepEqual(sinkB.toolCalls.map((t) => t.callId), ["tc-b-1"]);
  assert.deepEqual(sinkB.toolResults.map((t) => t.toolCallId), ["tc-b-1"]);
  assert.deepEqual(sinkB.stepEnds.map((s) => s.step), [1]);

  assert.equal(agy.getContextPressure("sess-a").estimatedTokens, 12000);
  assert.equal(agy.getContextPressure("sess-b").estimatedTokens, 5000);
});

test("single-session idle timeout cancels only the stalled session while active peer keeps running", async () => {
  const cwd = process.cwd();
  const agy = new AgyService(new Context(), {
    workspace: cwd,
    idleTimeoutMs: 0,
    turnIdleTimeoutMs: 70,
  });
  agy.ensureStarted = async () => {};
  agy.ensureSessionRecord("sess-a").loaded = true;
  agy.ensureSessionRecord("sess-b").loaded = true;
  agy.sendRaw = () => {};

  const prompts = new Map();
  const cancelled = [];
  agy.acpRequest = async (method, params) => {
    if (method === "session/prompt") {
      const d = createDeferred();
      prompts.set(params.sessionId, d);
      return d.promise;
    }
    return {};
  };
  agy.cancelTurn = async (sessionId) => {
    cancelled.push(sessionId);
    prompts.get(sessionId)?.resolve({ stopReason: "cancelled" });
    return true;
  };

  const sinkA = createRecordingSink();
  const sinkB = createRecordingSink();
  const turnA = agy.runTurn({ sessionId: "sess-a", cwd, input: "keep alive", sink: sinkA });
  const turnB = agy.runTurn({ sessionId: "sess-b", cwd, input: "stall", sink: sinkB });

  // Keep Session A alive via both session/update and session/request_permission while Session B stalls
  let tick = 0;
  const heartbeat = setInterval(() => {
    tick += 1;
    if (tick % 2 === 1) {
      agy.handleNotification("session/update", {
        sessionId: "sess-a",
        update: { sessionUpdate: "agent_thought_chunk", content: "." },
      });
    } else {
      void agy.handleReverseRequest(tick, "session/request_permission", {
        sessionId: "sess-a",
        options: [{ optionId: "opt-1", kind: "allow_once" }],
      });
    }
  }, 25);

  try {
    const resB = await turnB;
    assert.equal(resB.reason, "cancelled");
    assert.deepEqual(cancelled, ["sess-b"]);
    assert.equal(agy.isSessionActive("sess-b"), false);
    assert.equal(agy.isSessionActive("sess-a"), true);

    agy.handleNotification("session/update", {
      sessionId: "sess-a",
      update: { sessionUpdate: "agent_message_chunk", content: "A survived" },
    });
    prompts.get("sess-a").resolve({ stopReason: "end_turn" });
    const resA = await turnA;
    assert.equal(resA.reason, "completed");
    assert.equal(resA.text, "A survived");
    assert.deepEqual(cancelled, ["sess-b"]);
    assert.equal(agy.isSessionActive("sess-a"), false);
  } finally {
    clearInterval(heartbeat);
  }
});

test("process crash cleans up all concurrent active turns, timers, and loaded flags", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "megrez-agy-crash-"));
  const fakeBin = createFakeAgyBinary(tmpDir);
  const agy = new AgyService(new Context(), {
    binaryPath: fakeBin,
    workspace: tmpDir,
    idleTimeoutMs: 0,
    turnIdleTimeoutMs: 5_000,
  });

  try {
    const s1 = await agy.createSession({ cwd: tmpDir });
    const s2 = await agy.createSession({ cwd: tmpDir });
    assert.equal(agy.isSessionLoaded(s1.sessionId), true);
    assert.equal(agy.isSessionLoaded(s2.sessionId), true);

    const [r1, r2] = await Promise.all([
      agy.runTurn({ sessionId: s1.sessionId, cwd: tmpDir, input: "DELAY:2000" }),
      agy.runTurn({ sessionId: s2.sessionId, cwd: tmpDir, input: "CRASH DELAY:40" }),
    ]);

    assert.equal(r1.reason, "error");
    assert.equal(r2.reason, "error");
    assert.match(r1.error ?? "", /agy acp exited/);
    assert.match(r2.error ?? "", /agy acp exited/);
    assert.equal(agy.isRunning, false);
    assert.equal(agy.isSessionActive(s1.sessionId), false);
    assert.equal(agy.isSessionActive(s2.sessionId), false);
    assert.equal(agy.isSessionLoaded(s1.sessionId), false);
    assert.equal(agy.isSessionLoaded(s2.sessionId), false);
  } finally {
    await agy.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("idle hibernation waits until all concurrent turns finish and hibernates afterwards", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "megrez-agy-hibernate-"));
  const fakeBin = createFakeAgyBinary(tmpDir);
  const agy = new AgyService(new Context(), {
    binaryPath: fakeBin,
    workspace: tmpDir,
    idleTimeoutMs: 120,
    turnIdleTimeoutMs: 5_000,
  });

  try {
    const s1 = await agy.createSession({ cwd: tmpDir });
    const s2 = await agy.createSession({ cwd: tmpDir });

    const turnLong = agy.runTurn({ sessionId: s1.sessionId, cwd: tmpDir, input: "DELAY:260" });
    const turnShort = agy.runTurn({ sessionId: s2.sessionId, cwd: tmpDir, input: "DELAY:30" });

    const resShort = await turnShort;
    assert.equal(resShort.reason, "completed");
    assert.equal(resShort.text, `start:${s2.sessionId}|done:${s2.sessionId}`);

    // Wait longer than idleTimeoutMs while turnLong is still running: must NOT hibernate early
    await sleep(160);
    assert.equal(agy.isRunning, true);
    assert.equal(agy.isSessionActive(s1.sessionId), true);

    const resLong = await turnLong;
    assert.equal(resLong.reason, "completed");
    assert.equal(resLong.text, `start:${s1.sessionId}|done:${s1.sessionId}`);
    assert.equal(agy.isSessionActive(s1.sessionId), false);

    // After all turns complete, process should hibernate once idleTimeoutMs elapses
    await sleep(220);
    assert.equal(agy.isRunning, false);
  } finally {
    await agy.stop();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("in-process MCP server resolves per-session sessionId under concurrency and fails closed when unbound", async () => {
  const cwd = process.cwd();
  const invoked = [];
  const ctx = new Context();
  await ctx.agentTools.registerTool({
    name: "recall",
    description: "Return the bound session",
    parameters: { type: "object", properties: {} },
    execute(_args, { sessionId }) {
      invoked.push({ name: "recall", sessionId });
      return `sid=${sessionId}`;
    },
  }, ctx);

  const agy = new AgyService(ctx, { workspace: cwd, idleTimeoutMs: 0 });
  await agy.ensureMcpServer();
  agy.ensureStarted = async () => {};

  const bothPrompting = createDeferred();
  const capturedServers = new Map();
  const prompts = new Map();
  let seq = 0;
  agy.acpRequest = async (method, params) => {
    if (method === "session/new") {
      const sid = `created-${++seq}`;
      capturedServers.set(sid, params.mcpServers[0]);
      return { sessionId: sid };
    }
    if (method === "session/load") {
      capturedServers.set(params.sessionId, params.mcpServers[0]);
      return {};
    }
    if (method === "session/prompt") {
      const d = createDeferred();
      prompts.set(params.sessionId, d);
      if (prompts.size === 2) bothPrompting.resolve();
      return d.promise;
    }
    return {};
  };

  async function callMcpTool(mcpConfig, extraHeaders = null) {
    const headers = { "content-type": "application/json" };
    for (const h of extraHeaders ?? mcpConfig.headers) {
      headers[h.name] = h.value;
    }
    const resp = await fetch(mcpConfig.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "recall", arguments: {} },
      }),
    });
    assert.equal(resp.status, 200);
    return resp.json();
  }

  try {
    const { sessionId: sidNew } = await agy.createSession({ cwd });
    await agy.ensureSessionLoaded({ sessionId: "loaded-2", cwd });

    for (const sid of [sidNew, "loaded-2"]) {
      ctx.sessionContext.set("agy", sid, { botId: "chief", isOwner: true, isGroup: false });
    }
    const cfgNew = capturedServers.get(sidNew);
    const cfgLoaded = capturedServers.get("loaded-2");
    const authOnly = cfgNew.headers.filter((h) => h.name === "Authorization");

    const turn1 = agy.runTurn({ sessionId: sidNew, cwd, input: "one" });
    const turn2 = agy.runTurn({ sessionId: "loaded-2", cwd, input: "two" });
    await bothPrompting.promise;
    const rNew = await callMcpTool(cfgNew);
    const rLoaded = await callMcpTool(cfgLoaded);
    const rAmbiguous = await callMcpTool(cfgNew, authOnly);

    assert.equal(rNew.result.content[0].text, `sid=${sidNew}`);
    assert.equal(rLoaded.result.content[0].text, "sid=loaded-2");
    assert.equal(rAmbiguous.result.isError, true);
    assert.equal(invoked.length, 2);
    const wrongBinding = cfgLoaded.headers.map((header) =>
      header.name === "Authorization" ? authOnly[0] : header,
    );
    assert.equal((await callMcpTool(cfgNew, wrongBinding)).result.isError, true);
    assert.equal(invoked.length, 2);

    // Once only one session remains active, unbound fallback resolves to the sole active session
    prompts.get("loaded-2").resolve({ stopReason: "end_turn" });
    await turn2;
    const rFallback = await callMcpTool(cfgNew, authOnly);
    assert.equal(rFallback.result.content[0].text, `sid=${sidNew}`);
    assert.equal((await callMcpTool(cfgLoaded)).result.isError, true);

    prompts.get(sidNew).resolve({ stopReason: "end_turn" });
    await turn1;

    assert.deepEqual(invoked, [
      { name: "recall", sessionId: sidNew },
      { name: "recall", sessionId: "loaded-2" },
      { name: "recall", sessionId: sidNew },
    ]);
  } finally {
    for (const d of prompts.values()) d.resolve({ stopReason: "end_turn" });
    await agy.stop();
    await ctx.stop();
  }
});
