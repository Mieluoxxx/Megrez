import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MizarClient } from "@mizar/sdk";
import {
  ChatIndexStore,
  Context as KoishiContextCtor,
  isDelegationOrTeamMessageText,
  isSystemReminderText,
  LifelineService,
  mapLifelineRowsToUiEvents,
  mapMizarHistoryToUiEvents,
  stripLeadingSilentContextBlocks,
  TeamService,
  trimAgyPromptToBudget,
  unwrapSystemReminder,
  wrapSystemReminder,
} from "../dist/index.js";

test("system-reminder helpers wrap, unwrap, strip silent blocks, and format agy prompt without trailing blanks", () => {
  const raw = "[Delegated Work W8 from MBP Chief]\n\nCheck CI status";
  const wrapped = wrapSystemReminder(raw);
  assert.equal(wrapped, `<system-reminder>\n${raw}\n</system-reminder>`);
  assert.equal(wrapSystemReminder(wrapped), wrapped);
  assert.equal(isSystemReminderText(wrapped), true);
  assert.equal(unwrapSystemReminder(wrapped), raw);
  assert.equal(isDelegationOrTeamMessageText(wrapped), true);
  assert.equal(isDelegationOrTeamMessageText("[Delegated work completed]\n\n[W8] ok"), true);
  assert.equal(isDelegationOrTeamMessageText("Hello normal user message"), false);

  const replayedReminder = [
    "<memory_delta>\n+ [bot] fact\n</memory_delta>",
    '<working_state scope="dm:cicd">\n- item\n</working_state>',
    wrapped,
  ].join("\n\n");
  assert.equal(stripLeadingSilentContextBlocks(replayedReminder), wrapped);

  const replayedUser = [
    "<memory_recall>\n- old note\n</memory_recall>",
    "[via herdr · role:owner] Check deploy logs",
  ].join("\n\n");
  assert.equal(
    stripLeadingSilentContextBlocks(replayedUser),
    "[via herdr · role:owner] Check deploy logs",
  );

  // When agy runs a reminder-only turn (empty input), trimAgyPromptToBudget must not append trailing newlines.
  assert.equal(trimAgyPromptToBudget(wrapped, ""), wrapped);
  assert.equal(
    trimAgyPromptToBudget("<memory_delta>x</memory_delta>", "hi"),
    "<memory_delta>x</memory_delta>\n\nhi",
  );
});

test("TeamService routes delegate_work, reportBackToCaller, ask_back, answer_work, and note_bot via system-reminder", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "megrez-team-reminder-"));
  const ctx = new KoishiContextCtor();
  const registeredTools = new Map();
  const sendTurnCalls = [];
  const steerCalls = [];
  let callerBusy = false;

  ctx.provide("mizar");
  ctx.mizar = {
    workspace: tmp,
    addPromptSection: async () => {},
    registerTool: async (spec) => {
      registeredTools.set(spec.name, spec);
    },
    getBotSummary: () => ({}),
  };

  ctx.provide("lifeline");
  ctx.lifeline = {
    isBusy: (key) => callerBusy && key === "dm:chief",
    getModelSelection: () => null,
    getReasoningEffort: () => null,
    steer: async (key, input, metadata) => {
      steerCalls.push({ key, input, metadata });
      return { accepted: true, messageId: "msg-steer-1" };
    },
    removeInboxMessage: async () => ({ removed: true }),
    stopTurn: async () => ({ cancelled: true, clearedQueue: 0 }),
    sendTurn: async (req) => {
      sendTurnCalls.push(req);
      return {
        lifelineKey: req.lifelineKey,
        partNumber: 1,
        sessionId: "sess-1",
        text: `done:${req.bot.id}`,
        reason: "completed",
      };
    },
  };

  ctx.plugin(TeamService, {
    workspaceRoot: tmp,
    coordinationFile: path.join(tmp, "coord.sqlite"),
    bots: [
      { id: "chief", name: "MBP Chief", engine: "mizar" },
      { id: "cicd", name: "CI/CD 助手", engine: "agy" },
    ],
    mainBotIds: ["chief"],
    defaultBotId: "chief",
  });

  await ctx.start();
  try {
    // 1. delegate_work -> worker receives injectAsSystemReminder + triggerSource=peer
    //    and completion reportBackToCaller ALSO sends injectAsSystemReminder + triggerSource=peer
    const delegateTool = registeredTools.get("delegate_work");
    assert.ok(delegateTool);
    await delegateTool.execute(
      { to: "cicd", goal: "Check pipeline build" },
      { botId: "chief", lifelineKey: "dm:chief" },
    );

    // Wait for async dispatchDelegatedWork + reportBackToCaller to settle
    for (let i = 0; i < 40 && sendTurnCalls.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(sendTurnCalls.length, 2);

    const dispatchReq = sendTurnCalls[0];
    assert.equal(dispatchReq.lifelineKey, "dm:cicd");
    assert.equal(dispatchReq.triggerSource, "peer");
    assert.equal(dispatchReq.injectAsSystemReminder, true);
    assert.equal(dispatchReq.systemReminderSource, "delegation");
    assert.match(dispatchReq.input, /^\[Delegated Work W\d+ from MBP Chief\]/);

    const reportReq = sendTurnCalls[1];
    assert.equal(reportReq.lifelineKey, "dm:chief");
    assert.equal(reportReq.triggerSource, "peer");
    assert.equal(reportReq.injectAsSystemReminder, true);
    assert.equal(reportReq.systemReminderSource, "delegation");
    assert.match(reportReq.input, /^\[Delegated work completed\]/);

    // 2. ask_back while caller is busy -> steers wrapped <system-reminder> with peer metadata
    callerBusy = true;
    const w2 = ctx.team.coordination.createWork({
      batchId: "batch-ask",
      callerBotId: "chief",
      calleeBotId: "cicd",
      callerLifelineKey: "dm:chief",
      goal: "Deploy release",
      deliverTo: "me",
    });
    const askBackTool = registeredTools.get("ask_back");
    const askRes = await askBackTool.execute(
      { work_id: w2.id, question: "Staging or prod?" },
      { botId: "cicd", lifelineKey: "dm:cicd", delegatedWorkId: w2.id },
    );
    assert.equal(askRes.yieldTurn, true);
    for (let i = 0; i < 30 && steerCalls.length < 1; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(steerCalls.length, 1);
    assert.equal(isSystemReminderText(steerCalls[0].input), true);
    assert.ok(steerCalls[0].input.includes(`[Ask-Back on Work ${w2.id} from CI/CD 助手]`));
    assert.equal(steerCalls[0].metadata.origin, "peer");
    assert.equal(steerCalls[0].metadata.kind, "system-reminder");

    // 3. answer_work -> resumes worker via system-reminder
    callerBusy = false;
    const answerTool = registeredTools.get("answer_work");
    await answerTool.execute(
      { work_id: w2.id, answer: "Staging" },
      { botId: "chief", lifelineKey: "dm:chief" },
    );
    for (let i = 0; i < 40 && sendTurnCalls.length < 4; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const resumeReq = sendTurnCalls[2];
    assert.equal(resumeReq.lifelineKey, "dm:cicd");
    assert.equal(resumeReq.triggerSource, "peer");
    assert.equal(resumeReq.injectAsSystemReminder, true);
    assert.ok(resumeReq.input.includes(`[Answer from MBP Chief for Work ${w2.id}]`));

    // 4. note_bot wake & silent
    const noteTool = registeredTools.get("note_bot");
    await noteTool.execute(
      { to: "cicd", note: "Heads up", mode: "wake" },
      { botId: "chief", lifelineKey: "dm:chief" },
    );
    for (let i = 0; i < 30 && sendTurnCalls.length < 5; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const wakeReq = sendTurnCalls[4];
    assert.equal(wakeReq.triggerSource, "peer");
    assert.equal(wakeReq.injectAsSystemReminder, true);
    assert.equal(wakeReq.systemReminderSource, "team");

    await noteTool.execute(
      { to: "cicd", note: "Silent FYI", mode: "silent" },
      { botId: "chief", lifelineKey: "dm:chief" },
    );
    const pendingNotes = ctx.team.consumePendingNotesForBot("cicd");
    assert.equal(pendingNotes.length, 1);
    assert.equal(isSystemReminderText(pendingNotes[0].text), true);
  } finally {
    await ctx.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("LifelineService executes system-reminder delegation turns cleanly on Agy engine", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "megrez-agy-reminder-"));
  const ctx = new KoishiContextCtor();
  const agyRunCalls = [];
  const agyHistory = [];
  const observedStarts = [];

  ctx.provide("mizar");
  ctx.mizar = {
    workspace: tmp,
    isRunning: true,
    codemodeOnly: false,
    addPromptSection: async () => {},
    syncDynamicPromptSections: async () => {},
    registerTool: async () => {},
    setSessionMeta: () => {},
    clearSessionMeta: () => {},
    client: {
      setHandoffConfig: async () => ({}),
      on: () => () => {},
    },
  };

  ctx.provide("agy");
  ctx.agy = {
    createSession: async () => ({ sessionId: "agy-sess-1" }),
    isSessionActive: () => false,
    runTurn: async (opts) => {
      agyRunCalls.push(opts);
      if (opts.reminderNotice && !opts.input.trim()) {
        agyHistory.push({
          seq: agyHistory.length + 1,
          ts: Date.now(),
          role: "user",
          source: opts.reminderNotice.source,
          content: opts.reminderNotice.text,
          metadata: {
            origin: opts.origin || "peer",
            kind: "system-reminder",
            source: opts.reminderNotice.source,
          },
        });
      } else {
        agyHistory.push({
          seq: agyHistory.length + 1,
          ts: Date.now(),
          role: "user",
          content: opts.input,
          ...(opts.origin ? { metadata: { origin: opts.origin } } : {}),
        });
      }
      agyHistory.push({
        seq: agyHistory.length + 1,
        ts: Date.now(),
        role: "assistant",
        blocks: [{ type: "text", text: "Pipeline is green." }],
      });
      return { reason: "completed", text: "Pipeline is green." };
    },
    getSessionHistory: async () => ({
      messages: agyHistory,
      lastSeq: agyHistory.length,
    }),
  };

  ctx.plugin(LifelineService, {
    workspaceRoot: tmp,
    dbFile: path.join(tmp, "lifeline.sqlite"),
  });

  await ctx.start();
  try {
    ctx.lifeline.registerTurnObserver({
      onTurnStart: (turnCtx) => {
        observedStarts.push(turnCtx);
        return null;
      },
    });

    const agyBot = { id: "cicd", name: "CI/CD 助手", engine: "agy", cwd: tmp };
    const res = await ctx.lifeline.sendTurn({
      lifelineKey: "dm:cicd",
      bot: agyBot,
      isGroup: false,
      platform: "team",
      channelId: "dm:cicd",
      userId: "chief",
      userName: "MBP Chief",
      isOwner: true,
      triggerSource: "peer",
      injectAsSystemReminder: true,
      systemReminderSource: "delegation",
      input: "[Delegated Work W8 from MBP Chief]\n\nInspect CI status",
    });

    assert.equal(res.error, undefined);
    assert.equal(res.text, "Pipeline is green.");
    assert.equal(agyRunCalls.length, 1);
    // Agy receives empty user input and puts the <system-reminder> into notices + reminderNotice.
    assert.equal(agyRunCalls[0].input, "");
    assert.equal(agyRunCalls[0].origin, "peer");
    assert.ok(agyRunCalls[0].notices.includes("<system-reminder>\n[Delegated Work W8 from MBP Chief]"));
    assert.equal(agyRunCalls[0].reminderNotice.source, "delegation");
    assert.equal(isSystemReminderText(agyRunCalls[0].reminderNotice.text), true);

    assert.equal(observedStarts[0].triggerSource, "peer");
    assert.equal(observedStarts[0].injectAsSystemReminder, true);

    // Mapped UI events must contain turn-notice + assistant, NEVER a user bubble.
    const uiEvents = mapMizarHistoryToUiEvents(agyHistory, "dm:cicd");
    assert.equal(uiEvents.filter((e) => e.kind === "user").length, 0);
    const notices = uiEvents.filter((e) => e.kind === "turn-notice");
    assert.equal(notices.length, 1);
    assert.equal(notices[0].payload.detail.origin, "peer");
    assert.ok(notices[0].payload.detail.text.includes("[Delegated Work W8 from MBP Chief]"));
    assert.ok(!notices[0].payload.detail.text.includes("<system-reminder>"));
  } finally {
    await ctx.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("LifelineService executes system-reminder delegation turns cleanly on Mizar engine", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "megrez-mizar-reminder-"));
  const ctx = new KoishiContextCtor();
  const runTurnCalls = [];
  const appendNoticeCalls = [];

  ctx.provide("mizar");
  ctx.mizar = {
    workspace: tmp,
    isRunning: true,
    codemodeOnly: false,
    defaultProvider: "anthropic",
    defaultModel: "claude-sonnet-4-5",
    addPromptSection: async () => {},
    syncDynamicPromptSections: async () => {},
    registerTool: async () => {},
    setSessionMeta: () => {},
    clearSessionMeta: () => {},
    resolveModelEfforts: async () => null,
    getActivatedTools: () => new Set(),
    setAllowedDeferredTools: () => {},
    isToolDeferred: () => false,
    listToolsByCapability: () => [],
    client: {
      setHandoffConfig: async () => ({}),
      createSession: async () => ({ sessionId: "mizar-sess-1" }),
      configureSession: async () => ({}),
      setPromptSection: async () => ({ ok: true }),
      removePromptSection: async () => ({ removed: true }),
      setSessionToolPolicy: async () => ({ activeTools: [] }),
      appendNotice: async (params) => {
        appendNoticeCalls.push(params);
        return { seq: appendNoticeCalls.length };
      },
      on: () => () => {},
      runTurnAndWait: async (params) => {
        runTurnCalls.push(params);
        return {
          reason: "completed",
          text: "Mizar worker completed.",
          steps: 1,
          canResume: false,
        };
      },
      getSessionHistory: async () => ({
        messages: [
          {
            seq: 1,
            ts: Date.now(),
            role: "user",
            content: runTurnCalls[0].input,
            metadata: runTurnCalls[0].metadata,
          },
          {
            seq: 2,
            ts: Date.now(),
            role: "assistant",
            blocks: [{ type: "text", text: "Mizar worker completed." }],
          },
        ],
        lastSeq: 2,
      }),
      getContextPressure: async () => ({ ratio: 0.1 }),
    },
  };

  ctx.plugin(LifelineService, {
    workspaceRoot: tmp,
    dbFile: path.join(tmp, "lifeline.sqlite"),
  });

  await ctx.start();
  try {
    const mizarBot = { id: "chief", name: "MBP Chief", engine: "mizar", cwd: tmp };
    const res = await ctx.lifeline.sendTurn({
      lifelineKey: "dm:chief",
      bot: mizarBot,
      isGroup: false,
      platform: "team",
      channelId: "dm:chief",
      userId: "cicd",
      userName: "CI/CD 助手",
      isOwner: true,
      triggerSource: "peer",
      injectAsSystemReminder: true,
      systemReminderSource: "delegation",
      input: "[Delegated work completed]\n\n[W8] CI/CD 助手 (completed):\nAll green",
    });

    assert.equal(res.error, undefined);
    assert.equal(res.text, "Mizar worker completed.");
    assert.equal(runTurnCalls.length, 1);
    assert.equal(isSystemReminderText(runTurnCalls[0].input), true);
    assert.ok(runTurnCalls[0].input.includes("[Delegated work completed]"));
    assert.equal(runTurnCalls[0].metadata.origin, "peer");
    assert.equal(runTurnCalls[0].metadata.kind, "system-reminder");
    assert.equal(runTurnCalls[0].metadata.source, "delegation");

    const hist = await ctx.mizar.client.getSessionHistory({ sessionId: "mizar-sess-1" });
    const ui = mapMizarHistoryToUiEvents(hist.messages, "dm:chief");
    assert.equal(ui.filter((e) => e.kind === "user").length, 0);
    assert.equal(ui.filter((e) => e.kind === "turn-notice").length, 1);
    assert.equal(ui[0].payload.detail.origin, "peer");
    assert.ok(ui[0].payload.detail.text.includes("[Delegated work completed]"));
  } finally {
    await ctx.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Mizar engine mock end-to-end wakes on <system-reminder> without empty input and maps to turn-notice", async () => {
  const mizarBin = process.env.MIZAR_BIN || `${process.env.HOME ?? ""}/.local/bin/mizar`;
  if (!fs.existsSync(mizarBin)) return;

  const client = new MizarClient({
    binaryPath: mizarBin,
    workspace: os.tmpdir(),
    sessionsDir: "none",
    isolated: true,
    mock: true,
    toolsMode: "none",
  });
  await client.start();
  try {
    const { sessionId } = await client.createSession({ cwd: os.tmpdir() });
    await client.appendNotice({
      sessionId,
      source: "memory-recall",
      text: "<memory_recall>\n- remembered fact\n</memory_recall>",
    });
    const reminderText = wrapSystemReminder(
      "[Delegated Work W12 from MBP Chief]\n\nVerify build output",
    );
    const completed = await client.runTurnAndWait({
      sessionId,
      input: reminderText,
      metadata: {
        platform: "team",
        origin: "peer",
        kind: "system-reminder",
        source: "delegation",
      },
    });
    assert.equal(completed.reason, "completed");
    assert.ok(completed.text.trim().length > 0);

    const hist = await client.getSessionHistory({ sessionId, limit: 20 });
    const uiEvents = mapMizarHistoryToUiEvents(hist.messages ?? [], "dm:worker");
    // memory-recall and environment-context stay hidden; delegation renders as turn-notice, zero user bubbles.
    assert.equal(uiEvents.filter((e) => e.kind === "user").length, 0);
    const notices = uiEvents.filter((e) => e.kind === "turn-notice");
    assert.equal(notices.length, 1);
    assert.equal(notices[0].payload.detail.origin, "peer");
    assert.ok(notices[0].payload.detail.text.includes("[Delegated Work W12 from MBP Chief]"));
    assert.ok(!notices[0].payload.detail.text.includes("<system-reminder>"));
    assert.equal(uiEvents.filter((e) => e.kind === "assistant").length, 1);

    // SQLite ChatIndex preserves delegation reminder while keeping skill-catalog hidden.
    const index = new ChatIndexStore(":memory:");
    index.syncSessionMessages({
      lifelineKey: "dm:worker",
      partNumber: 1,
      sessionId,
      messages: [
        ...(hist.messages ?? []),
        {
          seq: 99,
          ts: Date.now(),
          role: "user",
          source: "skill-catalog",
          content: "<system-reminder>\n<available_skills>...</available_skills>\n</system-reminder>",
        },
      ],
    });
    const rows = index.listHistory({ lifelineKey: "dm:worker" });
    const rowUiEvents = mapLifelineRowsToUiEvents(rows, "dm:worker");
    assert.equal(rowUiEvents.filter((e) => e.kind === "user").length, 0);
    assert.equal(rowUiEvents.filter((e) => e.kind === "turn-notice").length, 1);
    assert.ok(!JSON.stringify(rowUiEvents).includes("available_skills"));
    index.close();
  } finally {
    await client.stop();
  }
});

test("mapMizarHistoryToUiEvents and mapLifelineRowsToUiEvents handle cold agy replay, legacy W8, and keep existing notices intact", () => {
  const now = Date.now();
  const messages = [
    // Silent notices must remain hidden
    { seq: 1, ts: now, role: "user", source: "memory-recall", content: "<memory_recall>- x</memory_recall>" },
    { seq: 2, ts: now, role: "user", source: "skill-catalog", content: "<system-reminder><available_skills/></system-reminder>" },
    { seq: 3, ts: now, role: "user", source: "environment-context", content: "<environment_context><cwd>/</cwd></environment_context>" },
    { seq: 4, ts: now, role: "user", source: "working-state", content: "<working_state>x</working_state>" },
    // Cold agy session/load replay of delegation (concatenated silent blocks + system-reminder, no metadata)
    {
      seq: 5,
      ts: now,
      role: "user",
      content: "<memory_delta>+ a</memory_delta>\n\n<system-reminder>\n[Delegated Work W8 from MBP Chief]\n\nCheck deploy\n</system-reminder>",
    },
    // Legacy agy W8 completion report without <system-reminder> or metadata
    {
      seq: 6,
      ts: now,
      role: "user",
      content: "[Delegated work completed]\n\n[W8] CI/CD 助手 (completed):\nAll green",
    },
    // Existing schedule & cross-host request notices must not regress
    {
      seq: 7,
      ts: now,
      role: "user",
      content: "<routine-run id=\"s1\">Morning check</routine-run>",
      metadata: { origin: "schedule" },
    },
    {
      seq: 8,
      ts: now,
      role: "user",
      content: "[Cross-host request from chief@host-a]\nInspect nginx",
    },
    // Cold agy replay of a real human user message with prepended silent notices
    {
      seq: 9,
      ts: now,
      role: "user",
      content: "<memory_delta>+ b</memory_delta>\n\n[via herdr · role:owner] 帮我看看服务状态",
    },
  ];

  const ui = mapMizarHistoryToUiEvents(messages, "dm:cicd");
  const notices = ui.filter((e) => e.kind === "turn-notice");
  const users = ui.filter((e) => e.kind === "user");

  assert.equal(notices.length, 4);
  assert.ok(notices[0].payload.detail.text.includes("[Delegated Work W8 from MBP Chief]"));
  assert.ok(!notices[0].payload.detail.text.includes("<memory_delta>"));
  assert.ok(!notices[0].payload.detail.text.includes("<system-reminder>"));
  assert.ok(notices[1].payload.detail.text.includes("[Delegated work completed]"));
  assert.equal(notices[2].payload.detail.origin, "schedule");
  assert.ok(notices[3].payload.detail.text.includes("[Cross-host request from chief@host-a]"));

  assert.equal(users.length, 1);
  assert.equal(users[0].payload.text, "帮我看看服务状态");

  // Same assertions on SQLite fallback row mapping
  const rowUi = mapLifelineRowsToUiEvents(
    [
      { partNumber: 1, seq: 1, ts: now, role: "user", source: "delegation", content: "<system-reminder>\n[Delegated Work W8 from MBP Chief]\n\nCheck\n</system-reminder>" },
      { partNumber: 1, seq: 2, ts: now, role: "user", source: null, content: "[Delegated work completed]\n\n[W8] ok" },
      { partNumber: 1, seq: 3, ts: now, role: "user", source: "memory-recall", content: "<memory_recall>skip</memory_recall>" },
      { partNumber: 1, seq: 4, ts: now, role: "user", source: null, content: "[via herdr · role:owner] 普通用户消息" },
    ],
    "dm:cicd",
  );
  assert.equal(rowUi.filter((e) => e.kind === "turn-notice").length, 2);
  assert.equal(rowUi.filter((e) => e.kind === "user").length, 1);
  assert.equal(rowUi.find((e) => e.kind === "user").payload.text, "普通用户消息");
});

test("ChatIndexStore preserves cold Agy system-reminder replays and source='user' metadata fallback", () => {
  const now = Date.now();
  const index = new ChatIndexStore(":memory:");
  try {
    index.syncSessionMessages({
      lifelineKey: "dm:cicd",
      partNumber: 1,
      sessionId: "agy-cold-1",
      messages: [
        // Cold Agy replay with bare <system-reminder> and no source/metadata
        {
          seq: 1,
          ts: now,
          role: "user",
          content: "<system-reminder>\n[Delegated Work W15 from MBP Chief]\n\nRun build\n</system-reminder>",
        },
        // Cold Agy replay with leading <memory_delta> + <system-reminder> and no source/metadata
        {
          seq: 2,
          ts: now,
          role: "user",
          content: "<memory_delta>+ fact</memory_delta>\n\n<system-reminder>\n[Delegated work completed]\n\n[W15] ok\n</system-reminder>",
        },
        // Explicit source='user' with metadata.source='delegation'
        {
          seq: 3,
          ts: now,
          role: "user",
          source: "user",
          content: "<system-reminder>\n[Answer from MBP Chief for Work W15]: Staging\n</system-reminder>",
          metadata: { origin: "peer", kind: "system-reminder", source: "delegation" },
        },
        // Silent skill-catalog reminder with null source must remain hidden
        {
          seq: 4,
          ts: now,
          role: "user",
          content: "<system-reminder>\n<available_skills>hidden</available_skills>\n</system-reminder>",
        },
      ],
    });

    const rows = index.listHistory({ lifelineKey: "dm:cicd" });
    assert.equal(rows.length, 3);
    assert.deepEqual(
      rows.map((r) => r.source),
      ["delegation", "delegation", "delegation"],
    );

    const ui = mapLifelineRowsToUiEvents(rows, "dm:cicd");
    assert.equal(ui.filter((e) => e.kind === "user").length, 0);
    const notices = ui.filter((e) => e.kind === "turn-notice");
    assert.equal(notices.length, 3);
    assert.ok(notices[0].payload.detail.text.includes("[Delegated Work W15 from MBP Chief]"));
    assert.ok(!notices[0].payload.detail.text.includes("<system-reminder>"));
    assert.ok(notices[1].payload.detail.text.includes("[Delegated work completed]"));
    assert.ok(!notices[1].payload.detail.text.includes("<memory_delta>"));
    assert.ok(notices[2].payload.detail.text.includes("[Answer from MBP Chief for Work W15]"));
  } finally {
    index.close();
  }
});

test("promoteQueuedToSteer preserves system-reminder wrapping and metadata for queued delegation turns", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "megrez-promote-reminder-"));
  const ctx = new KoishiContextCtor();
  const steerCalls = [];
  let markTurnRunning;
  const turnRunning = new Promise((resolve) => {
    markTurnRunning = resolve;
  });
  let releaseTurn;
  const turnGate = new Promise((resolve) => {
    releaseTurn = resolve;
  });

  ctx.provide("mizar");
  ctx.mizar = {
    workspace: tmp,
    isRunning: true,
    codemodeOnly: false,
    addPromptSection: async () => {},
    syncDynamicPromptSections: async () => {},
    registerTool: async () => {},
    setSessionMeta: () => {},
    clearSessionMeta: () => {},
    resolveModelEfforts: async () => null,
    getActivatedTools: () => new Set(),
    setAllowedDeferredTools: () => {},
    isToolDeferred: () => false,
    listToolsByCapability: () => [],
    client: {
      setHandoffConfig: async () => ({}),
      createSession: async () => ({ sessionId: "mizar-sess-promote" }),
      configureSession: async () => ({}),
      setPromptSection: async () => ({ ok: true }),
      removePromptSection: async () => ({ removed: true }),
      setSessionToolPolicy: async () => ({ activeTools: [] }),
      appendNotice: async () => ({ seq: 1 }),
      on: () => () => {},
      runTurnAndWait: async () => {
        markTurnRunning();
        await turnGate;
        return { reason: "completed", text: "first turn done", steps: 1, canResume: false };
      },
      steerTurn: async (req) => {
        steerCalls.push(req);
        return { accepted: true, messageId: "msg-promoted-1" };
      },
      getSessionHistory: async () => ({ messages: [], lastSeq: 0 }),
      getContextPressure: async () => ({ ratio: 0.1 }),
    },
  };

  ctx.plugin(LifelineService, {
    workspaceRoot: tmp,
    dbFile: path.join(tmp, "lifeline.sqlite"),
  });

  await ctx.start();
  let firstTurn;
  try {
    const bot = { id: "chief", name: "MBP Chief", engine: "mizar", cwd: tmp };
    firstTurn = ctx.lifeline.sendTurn({
      lifelineKey: "dm:chief",
      bot,
      isGroup: false,
      platform: "herdr",
      channelId: "herdr:chief",
      input: "working on something",
    });

    await turnRunning;

    const queuedTurn = ctx.lifeline.sendTurn({
      lifelineKey: "dm:chief",
      bot,
      isGroup: false,
      platform: "team",
      channelId: "dm:chief",
      triggerSource: "peer",
      injectAsSystemReminder: true,
      systemReminderSource: "delegation",
      input: "[Delegated work completed]\n\n[W16] CI/CD 助手 (completed):\nDone",
    });

    const queued = ctx.lifeline.listQueued("dm:chief");
    assert.equal(queued.length, 1);

    const promoted = await ctx.lifeline.promoteQueuedToSteer("dm:chief", queued[0].id);
    assert.equal(promoted.accepted, true);
    assert.equal(steerCalls.length, 1);
    assert.equal(isSystemReminderText(steerCalls[0].input), true);
    assert.ok(steerCalls[0].input.includes("[Delegated work completed]"));
    assert.equal(steerCalls[0].metadata.origin, "peer");
    assert.equal(steerCalls[0].metadata.kind, "system-reminder");
    assert.equal(steerCalls[0].metadata.source, "delegation");

    const queuedRes = await queuedTurn;
    assert.equal(queuedRes.reason, "steered");
  } finally {
    releaseTurn();
    if (firstTurn) await firstTurn.catch(() => {});
    await ctx.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
