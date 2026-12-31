import assert from "node:assert/strict";
import test from "node:test";

import { AgyService } from "../dist/agy.js";
import { ControlService } from "../dist/control.js";
import { Context } from "../dist/runtime.js";

function setup() {
  const cwd = process.cwd();
  const sessionId = "test";
  const agy = new AgyService(new Context(), { workspace: cwd, idleTimeoutMs: 0 });
  agy.ensureStarted = async () => {};
  agy.ensureSessionRecord(sessionId).loaded = true;
  const updates = [];
  agy.onUsageUpdate((_, info) => updates.push(info.usedTokens));
  function update(fields) {
    agy.handleNotification("session/update", { sessionId, update: { sessionUpdate: "usage_update", ...fields } });
  }
  async function prompt(usage, stream) {
    agy.acpRequest = async () => {
      stream?.();
      return { usage };
    };
    const result = await agy.runTurn({ sessionId, cwd, input: "test" });
    assert.equal(result.reason, "completed", result.error);
  }
  return { agy, update, prompt, updates, pressure: () => agy.getContextPressure(sessionId) };
}

test("usage updates ignore cumulative totals and preserve the last reading for size-only updates", () => {
  const { update, pressure, updates } = setup();
  update({ usage: { inputTokens: 32000, outputTokens: 50, totalTokens: 6114625 } });
  update({ _meta: { antigravity: { turnUsage: { input_tokens: 21000, output_tokens: 20, total_tokens: 6200000 } } } });
  update({ size: 200000 });
  assert.deepEqual(updates, [32050, 21020, 21020]);
  assert.deepEqual(pressure(), { estimatedTokens: 21020, contextWindow: 200000 });
});

test("prompt results use only the latest input and output, never a total-only payload", async () => {
  const { prompt, pressure } = setup();
  await prompt({ inputTokens: 12000, outputTokens: 30, totalTokens: 6114625 });
  assert.equal(pressure().estimatedTokens, 12030);
  await prompt({ input_tokens: 8000, output_tokens: 90, total_tokens: 6122715 });
  await prompt({ totalTokens: 7000000 });
  assert.deepEqual(pressure(), { estimatedTokens: 8090, contextWindow: 1048576 });
});

test("the last ACP context reading survives tool calls and prompt completion only for that turn", async () => {
  const { update, prompt, pressure, updates } = setup();
  const usage = { inputTokens: 6844, outputTokens: 224, cachedReadTokens: 61312, totalTokens: 68380 };
  await prompt(usage, () => {
    update({ used: 22706, size: 1048576 });
    update({ used: 22813, size: 1048576 });
    update({ used: 22861, size: 1048576, _meta: { antigravity: { turnUsage: usage } } });
  });
  assert.equal(pressure().estimatedTokens, 22861);
  assert.equal(updates.at(-1), 22861);
  await prompt({ inputTokens: 15000, outputTokens: 10 });
  assert.equal(pressure().estimatedTokens, 15010);
});

test("GET /bots uses the active agy session for CTX and keeps Mizar ratios", async () => {
  const { agy, update } = setup();
  update({ used: 290560, size: 1048576 });
  const ctx = {
    agy,
    team: {
      listBots: () => [{ id: "a", engine: "agy" }, { id: "b", engine: "mizar" }],
      isMainBot: () => false,
      getBotLiveStatus: () => "idle",
    },
    mizar: { client: { info: async () => null } },
    lifeline: {
      getLifeline: () => ({ activeSessionId: "test", segments: [] }),
      getModelSelection: () => null,
      getContextPressure: async () => ({ ratio: 0.09 }),
      getQueueLength: () => 0,
      getReasoningEffort: () => null,
      getUsageStats: () => ({}),
    },
  };
  let body;
  await ControlService.prototype.handleRequest.call({ ctx }, { method: "GET", url: "/bots" }, {
    writeHead() {},
    end(data) { body = JSON.parse(data); },
  });
  assert.equal(body.ok, true, body.error);
  assert.deepEqual(body.bots.map((bot) => bot.contextRatio), [290560 / 1048576, 0.09]);
});
