import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  callNsherdrTasks,
  Context as KoishiContextCtor,
  TasksBridgeService,
  TeamService,
} from "../dist/index.js";

test("callNsherdrTasks communicates over Unix socket and propagates errors cleanly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "megrez-tasks-bridge-"));
  const sock = path.join(dir, "nsherdr.sock");
  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl));
      if (req.payload?.op === "list") {
        conn.end(
          `${JSON.stringify({
            ok: true,
            result: {
              tasks: [
                {
                  number: 1,
                  title: "Add task delete CLI",
                  status: "todo",
                  executor: { id: "chief@host-a" },
                  workspace: { adapter: "layerfs", branch: "task-1" },
                },
              ],
            },
          })}\n`,
        );
      } else {
        conn.end(`${JSON.stringify({ ok: false, error: "boom" })}\n`);
      }
    });
  });

  await new Promise((resolve) => server.listen(sock, resolve));
  try {
    const res = await callNsherdrTasks({ op: "list" }, { socketPath: sock });
    assert.equal(res.tasks.length, 1);
    assert.equal(res.tasks[0].title, "Add task delete CLI");

    await assert.rejects(
      () => callNsherdrTasks({ op: "unknown" }, { socketPath: sock }),
      /boom/,
    );
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TasksBridgeService registers role-scoped LifelineSessionHook for Chief vs Task sessions", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "megrez-tasks-hook-"));
  const sock = path.join(dir, "nsherdr.sock");
  const server = net.createServer((conn) => {
    conn.once("data", () => {
      conn.end(
        `${JSON.stringify({
          ok: true,
          result: {
            tasks: [
              {
                number: 7,
                title: "Add delete CLI",
                status: "in_review",
                executor: { id: "chief@host-a" },
              },
            ],
          },
        })}\n`,
      );
    });
  });
  await new Promise((resolve) => server.listen(sock, resolve));

  const registeredHooks = [];
  const registeredTools = [];
  const ctx = new KoishiContextCtor();
  ctx.lifeline = {
    registerSessionHook: (_scope, hook) => {
      registeredHooks.push(hook);
      return () => {};
    },
  };
  ctx.mizar = {
    registerTool: async (tool) => {
      registeredTools.push(tool.name);
      return () => {};
    },
  };
  ctx.federation = { hostId: "mbp" };

  try {
    const svc = new TasksBridgeService(ctx, { socketPath: sock });
    await svc.start();

    assert.equal(registeredHooks.length, 1);
    assert.deepEqual(registeredTools.sort(), [
      "task_comment",
      "task_create",
      "task_delete",
      "task_dep",
      "task_finish",
      "task_get",
      "task_issue",
      "task_list",
      "task_update",
    ]);

    const hook = registeredHooks[0];
    const chiefInject = await hook.beforeTurn({
      sessionId: "s1",
      lifelineKey: "dm:chief",
      bot: { id: "chief", name: "MBP Chief" },
      hostId: "mbp",
      isMainBot: true,
      isGroup: false,
      platform: "herdr",
      channelId: "herdr:chief",
      input: "Add delete feature",
      triggerSource: "user",
    });
    assert.ok(chiefInject.extraDisabledTools.includes("task_finish"));
    assert.ok(chiefInject.extraEnabledTools.includes("task_create"));
    assert.ok(chiefInject.extraEnabledTools.includes("task_delete"));
    assert.ok(chiefInject.extraEnabledTools.includes("task_issue"));
    assert.ok(
      chiefInject.promptSections[0].content.includes("NEVER edit repository source files directly"),
    );
    assert.ok(chiefInject.promptSections[0].content.includes("`task_issue`"));
    assert.ok(chiefInject.promptSections[0].content.includes("#7 [in_review] Add delete CLI"));

    const policy = chiefInject.promptSections[0].content;
    assert.match(policy, /executor.*UUID/);
    assert.match(policy, /workspaceMode.*worktree.*development.*local.*read-only.*operations/);
    assert.match(policy, /"todo".*start: false.*start: true/);

    const taskInject = await hook.beforeTurn({
      sessionId: "s2",
      lifelineKey: "task:chief:abc",
      bot: { id: "chief", name: "MBP Chief" },
      hostId: "mbp",
      isMainBot: false,
      isGroup: false,
      platform: "herdr",
      channelId: "task:chief:abc",
      input: "Work on #7",
      triggerSource: "user",
    });
    assert.ok(taskInject.extraEnabledTools.includes("task_finish"));
    assert.ok(taskInject.extraEnabledTools.includes("task_delete"));
    assert.ok(taskInject.extraEnabledTools.includes("task_issue"));
    assert.ok(
      taskInject.promptSections[0].content.includes("nsherdr_task_run_policy"),
    );
    assert.ok(
      taskInject.promptSections[0].content.includes("`task_issue`"),
    );
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("LifelineService durable queue supports listQueued, removeQueued, promoteQueuedToSteer, and onQueueChange", async () => {
  const { LifelineService } = await import("../dist/index.js");
  const ctx = new KoishiContextCtor();
  const steered = [];
  ctx.mizar = {
    workspace: process.cwd(),
    client: {
      steerTurn: async (args) => {
        steered.push(args);
        return { accepted: true, messageId: "steer-1" };
      },
    },
  };
  const svc = new LifelineService(ctx, { dbFile: false });
  const events = [];
  const off = svc.onQueueChange((key, items) => {
    events.push({ key, ids: items.map((i) => i.id), texts: items.map((i) => i.text) });
  });

  // Simulate an active turn on dm:chief so sendTurn queues durably.
  svc.activeLifelines.add("dm:chief");
  svc.getLifeline = () => ({
    lifelineKey: "dm:chief",
    botId: "chief",
    activePartNumber: 1,
    activeSessionId: "sess-live-1",
    updatedAtMs: Date.now(),
  });

  const p1 = svc.sendTurn({
    lifelineKey: "dm:chief",
    bot: { id: "chief", name: "Chief" },
    isGroup: false,
    platform: "herdr",
    channelId: "herdr:chief",
    input: "[via herdr · role:owner] First queued task",
  });
  const p2 = svc.sendTurn({
    lifelineKey: "dm:chief",
    bot: { id: "chief", name: "Chief" },
    isGroup: false,
    platform: "herdr",
    channelId: "herdr:chief",
    input: "[via herdr · role:owner] Second queued task",
  });

  const list = svc.listQueued("dm:chief");
  assert.equal(list.length, 2);
  assert.equal(list[0].text, "First queued task");
  assert.equal(list[1].text, "Second queued task");

  // Promote item #2 directly to live steer.
  const promoted = await svc.promoteQueuedToSteer("dm:chief", list[1].id);
  assert.equal(promoted.accepted, true);
  assert.equal(steered.length, 1);
  assert.equal(steered[0].input, "Second queued task");
  assert.equal(svc.listQueued("dm:chief").length, 1);
  assert.equal((await p2).reason, "steered");

  // Remove item #1 (as used by Recall/Edit or Cancel).
  const removed = svc.removeQueued("dm:chief", list[0].id);
  assert.equal(removed.removed, true);
  assert.equal(removed.item?.text, "First queued task");
  assert.equal(svc.listQueued("dm:chief").length, 0);
  assert.equal((await p1).reason, "cancelled");
  assert.ok(events.length >= 4);

  off();
  svc.chatIndex.close();
});

test("task_create requires a workspace, resolves Bot UUIDs, defaults to idle todo and starts only for explicit start:true", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "megrez-tasks-exec-"));
  const sock = path.join(dir, "nsherdr.sock");
  const captured = [];
  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl));
      captured.push(req.payload);
      conn.end(`${JSON.stringify({ ok: true, result: { tasks: [] } })}\n`);
    });
  });
  await new Promise((resolve) => server.listen(sock, resolve));

  const tools = new Map();
  const localBots = [
    { id: "chief", uuid: "11111111-2222-4333-8444-555555555555", name: "MBP Chief" },
    { id: "neon", uuid: "22222222-3333-4444-8555-666666666666", name: "Neon 开发" },
    {
      id: "shadow",
      uuid: "55555555-6666-4777-8888-999999999999",
      name: "33333333-4444-4555-8666-777777777777",
    },
  ];
  const ctx = new KoishiContextCtor();
  ctx.lifeline = { registerSessionHook: () => () => {} };
  ctx.mizar = {
    registerTool: async (tool) => {
      tools.set(tool.name, tool);
      return () => {};
    },
  };
  ctx.team = {
    getPrimaryMainBotId: () => "chief",
    getBot: (id) => localBots.find((b) => b.id === id),
    getBotByUuid: (uuid) => localBots.find((b) => b.uuid === uuid),
    findBotByRef: (ref) => {
      const q = ref.trim().toLowerCase();
      return localBots.find((b) => b.id.toLowerCase() === q || b.name.toLowerCase() === q);
    },
  };
  ctx.federation = {
    hostId: "mbp",
    discoverPeers: async () => [
      {
        hostId: "tuf",
        bots: [
          {
            id: "fufu",
            uuid: "33333333-4444-4555-8666-777777777777",
            address: "fufu@tuf",
            name: "浮浮酱",
          },
        ],
      },
    ],
  };

  try {
    const svc = new TasksBridgeService(ctx, { socketPath: sock });
    await svc.start();
    const taskCreate = tools.get("task_create");
    assert.ok(taskCreate);

    const { properties, required } = taskCreate.parameters;
    assert.ok(required.includes("workspaceMode"));
    assert.match(properties.executor.description, /UUID/);
    assert.equal(properties.status.default, "todo");
    assert.deepEqual(properties.status.enum, ["todo"]);
    assert.equal(properties.start.default, false);
    assert.match(
      properties.workspaceMode.description,
      /worktree.*development.*local.*read-only.*operations/,
    );

    const local = { title: "Read-only research", projectPath: dir, workspaceMode: "local" };
    await taskCreate.execute(local);
    assert.deepEqual(captured.map((request) => request.op), ["create"]);
    assert.equal(captured[0].payload.status, "todo");
    assert.equal(captured[0].payload.start, false);
    assert.equal(captured[0].payload.workspaceMode, "local");
    assert.equal(captured[0].payload.tasks[0].executor.uuid, localBots[0].uuid);

    await taskCreate.execute({ ...local, executor: localBots[1].uuid });
    await taskCreate.execute({
      title: "Develop feature",
      projectPath: dir,
      workspaceMode: "worktree",
      executor: "33333333-4444-4555-8666-777777777777",
      status: "todo",
      start: true,
    });
    assert.equal(captured[2].payload.status, "todo");
    assert.equal(captured[2].payload.start, true);
    assert.equal(captured[2].payload.workspaceMode, "worktree");
    assert.deepEqual(captured[1].payload.tasks[0].executor, {
      kind: "megrez",
      id: "neon@mbp",
      uuid: "22222222-3333-4444-8555-666666666666",
      label: "Neon 开发",
      hostId: "mbp",
    });
    assert.deepEqual(captured[2].payload.tasks[0].executor, {
      kind: "megrez",
      id: "fufu@tuf",
      uuid: "33333333-4444-4555-8666-777777777777",
      label: "浮浮酱",
      hostId: "tuf",
    });
    await taskCreate.execute({ ...local, executor: "@NEON@MBP" });
    await taskCreate.execute({ ...local, executor: "浮浮酱" });
    assert.deepEqual(captured[3].payload.tasks[0].executor, captured[1].payload.tasks[0].executor);
    assert.deepEqual(captured[4].payload.tasks[0].executor, captured[2].payload.tasks[0].executor);

    for (const args of [
      { title: "Missing mode", projectPath: dir },
      { ...local, status: "backlog" },
      { ...local, status: "in_progress" },
      { ...local, start: "yes" },
      { ...local, executor: "Ghost@Air" },
      { ...local, executor: "44444444-5555-4666-8777-888888888888" },
    ]) {
      assert.equal((await taskCreate.execute(args)).isError, true);
    }
    assert.equal(captured.length, 5);

    const taskUpdate = tools.get("task_update");
    assert.ok(taskUpdate);
    assert.doesNotMatch(taskUpdate.description, /backlog/);
    await taskUpdate.execute({ task: "#8", executor: "33333333-4444-4555-8666-777777777777" });
    assert.deepEqual(captured[5].payload.executor, {
      kind: "megrez",
      id: "fufu@tuf",
      uuid: "33333333-4444-4555-8666-777777777777",
      label: "浮浮酱",
      hostId: "tuf",
    });
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TeamService assigns persistent immutable UUIDs to all bots and supports UUID lookup", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "megrez-bot-uuid-"));
  const coordFile = path.join(dir, "coordination.sqlite");
  try {
    const ctx1 = new KoishiContextCtor();
    const team1 = new TeamService(ctx1, {
      coordinationFile: coordFile,
      workspaceRoot: dir,
      bots: [{ id: "chief", name: "MBP Chief" }],
      mainBotIds: ["chief"],
    });
    const chief1 = team1.getBot("chief");
    assert.ok(chief1?.uuid);
    assert.match(
      chief1.uuid,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    assert.equal(team1.getBotByUuid(chief1.uuid)?.id, "chief");
    assert.equal(team1.findBotByRef(chief1.uuid)?.id, "chief");

    // Updating the bot preserves its original immutable UUID.
    const renamed = team1.upsertBotDirect({ id: "chief", name: "Chief Renamed" });
    assert.equal(renamed.uuid, chief1.uuid);
    team1.coordination.close();

    // Restarting reloads the exact same UUID from SQLite.
    const ctx2 = new KoishiContextCtor();
    const team2 = new TeamService(ctx2, {
      coordinationFile: coordFile,
      workspaceRoot: dir,
      bots: [{ id: "chief", name: "MBP Chief" }],
      mainBotIds: ["chief"],
    });
    assert.equal(team2.getBot("chief")?.uuid, chief1.uuid);
    team2.coordination.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("task_delete deletes a task by #number or id, releases workspace, and removes it from task_list", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "megrez-tasks-delete-"));
  const sock = path.join(dir, "nsherdr.sock");
  const board = [
    {
      id: "task-101",
      number: 1,
      title: "Delete by number",
      status: "todo",
      workspace: { adapter: "layerfs", branch: "task-1" },
    },
    {
      id: "task-102",
      number: 2,
      title: "Delete by id",
      status: "todo",
      workspace: { adapter: "git-worktree", branch: "task-2" },
    },
    {
      id: "task-103",
      number: 3,
      title: "Active run task",
      status: "in_progress",
      activeRun: true,
    },
  ];
  const captured = [];
  const releasedWorkspaces = [];

  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl));
      const payload = req.payload ?? {};
      captured.push(payload);

      if (payload.op === "list") {
        conn.end(`${JSON.stringify({ ok: true, result: { tasks: board } })}\n`);
        return;
      }
      if (payload.op === "delete") {
        const ref = String(payload.taskId ?? "").trim();
        const idx = board.findIndex(
          (t) => t.id === ref || `#${t.number}` === ref || String(t.number) === ref,
        );
        if (idx === -1) {
          conn.end(`${JSON.stringify({ ok: false, error: `Task not found: ${ref}` })}\n`);
          return;
        }
        if (board[idx].activeRun) {
          conn.end(
            `${JSON.stringify({ ok: false, error: "Cannot delete a task while a run is active" })}\n`,
          );
          return;
        }
        const [removed] = board.splice(idx, 1);
        if (removed.workspace) releasedWorkspaces.push(removed.workspace.branch);
        conn.end(`${JSON.stringify({ ok: true, result: { ok: true } })}\n`);
        return;
      }
      conn.end(`${JSON.stringify({ ok: false, error: `Unsupported op: ${payload.op}` })}\n`);
    });
  });
  await new Promise((resolve) => server.listen(sock, resolve));

  const tools = new Map();
  const ctx = new KoishiContextCtor();
  ctx.lifeline = { registerSessionHook: () => () => {} };
  ctx.mizar = {
    registerTool: async (tool) => {
      tools.set(tool.name, tool);
      return () => {};
    },
  };
  ctx.federation = { hostId: "mbp" };

  try {
    const svc = new TasksBridgeService(ctx, { socketPath: sock });
    await svc.start();
    const taskDelete = tools.get("task_delete");
    const taskList = tools.get("task_list");
    assert.ok(taskDelete);
    assert.ok(taskList);

    // Reject empty task reference before sending RPC.
    const emptyRes = await taskDelete.execute({ task: "   " });
    assert.equal(emptyRes.isError, true);
    assert.match(emptyRes.text, /non-empty task reference/);
    assert.equal(captured.length, 0);

    // Delete #1 by #number (with surrounding whitespace trimmed).
    const delByNum = await taskDelete.execute({ task: " #1 " });
    assert.equal(delByNum.isError, undefined);
    assert.deepEqual(JSON.parse(delByNum.text), { ok: true });
    assert.deepEqual(captured[0], { op: "delete", taskId: "#1" });
    assert.deepEqual(releasedWorkspaces, ["task-1"]);

    // Verify task_list no longer returns #1.
    const afterFirst = JSON.parse((await taskList.execute({})).text);
    assert.deepEqual(
      afterFirst.tasks.map((t) => t.id),
      ["task-102", "task-103"],
    );

    // Delete #2 by task id.
    const delById = await taskDelete.execute({ task: "task-102" });
    assert.equal(delById.isError, undefined);
    assert.deepEqual(JSON.parse(delById.text), { ok: true });
    assert.deepEqual(captured[2], { op: "delete", taskId: "task-102" });
    assert.deepEqual(releasedWorkspaces, ["task-1", "task-2"]);

    const afterSecond = JSON.parse((await taskList.execute({})).text);
    assert.deepEqual(
      afterSecond.tasks.map((t) => t.id),
      ["task-103"],
    );

    // Deleting an active-run task or nonexistent task propagates host errors cleanly.
    const activeErr = await taskDelete.execute({ task: "#3" });
    assert.equal(activeErr.isError, true);
    assert.match(activeErr.text, /Cannot delete a task while a run is active/);

    const missingErr = await taskDelete.execute({ task: "#999" });
    assert.equal(missingErr.isError, true);
    assert.match(missingErr.text, /Task not found: #999/);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("task_issue attaches calling Bot identity as agent actor for add, list, resolve, and reopen", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "megrez-tasks-issue-"));
  const sock = path.join(dir, "nsherdr.sock");
  const captured = [];
  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const req = JSON.parse(buf.slice(0, nl));
      captured.push(req.payload);
      conn.end(
        `${JSON.stringify({
          ok: true,
          result: {
            op: req.payload.op,
            actor: req.payload.actor ?? null,
          },
        })}\n`,
      );
    });
  });
  await new Promise((resolve) => server.listen(sock, resolve));

  const tools = new Map();
  const localBots = [
    { id: "astra-review", uuid: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", name: "Astra 审查" },
    { id: "neon", uuid: "22222222-3333-4444-8555-666666666666", name: "Neon 开发" },
  ];
  const ctx = new KoishiContextCtor();
  ctx.lifeline = { registerSessionHook: () => () => {} };
  ctx.mizar = {
    registerTool: async (tool) => {
      tools.set(tool.name, tool);
      return () => {};
    },
  };
  ctx.team = {
    getPrimaryMainBotId: () => "chief",
    getBot: (id) => localBots.find((b) => b.id === id),
    findBotByRef: (ref) => {
      const q = ref.trim().toLowerCase();
      return localBots.find((b) => b.id.toLowerCase() === q || b.name.toLowerCase() === q);
    },
  };
  ctx.federation = { hostId: "mbp" };

  try {
    const svc = new TasksBridgeService(ctx, { socketPath: sock });
    await svc.start();
    const taskIssue = tools.get("task_issue");
    assert.ok(taskIssue);

    // Default action="add" uses calling Bot's real name ("Astra 审查"), not Owner.
    const added = await taskIssue.execute(
      {
        task: "#51",
        title: "Missing author attribution",
        body: "Review comment showed Owner instead of Astra 审查.",
        severity: "high",
      },
      { botId: "astra-review" },
    );
    assert.equal(added.isError, undefined);
    assert.deepEqual(captured[0], {
      op: "issueAdd",
      taskId: "#51",
      title: "Missing author attribution",
      body: "Review comment showed Owner instead of Astra 审查.",
      severity: "high",
      actor: {
        kind: "agent",
        id: "astra-review@mbp",
        name: "Astra 审查",
      },
    });

    // List open issues.
    const listed = await taskIssue.execute(
      { action: "list", task: "#51", status: "open" },
      { botId: "astra-review" },
    );
    assert.equal(listed.isError, undefined);
    assert.deepEqual(captured[1], {
      op: "issueList",
      taskId: "#51",
      status: "open",
    });

    // Resolve issue with lifelineKey fallback when botId is omitted.
    const resolved = await taskIssue.execute(
      { action: "resolve", task: "#51", issue: "#1" },
      { lifelineKey: "task:neon:run-1" },
    );
    assert.equal(resolved.isError, undefined);
    assert.deepEqual(captured[2], {
      op: "issueUpdate",
      taskId: "#51",
      issueId: "#1",
      status: "resolved",
      actor: {
        kind: "agent",
        id: "neon@mbp",
        name: "Neon 开发",
      },
    });

    // Reopen issue.
    const reopened = await taskIssue.execute(
      { action: "reopen", task: "#51", issue: "issue-1" },
      { botId: "astra-review" },
    );
    assert.equal(reopened.isError, undefined);
    assert.deepEqual(captured[3], {
      op: "issueUpdate",
      taskId: "#51",
      issueId: "issue-1",
      status: "open",
      actor: {
        kind: "agent",
        id: "astra-review@mbp",
        name: "Astra 审查",
      },
    });

    // Invalid inputs rejected before calling RPC.
    for (const bad of [
      { task: "   ", body: "x" },
      { task: "#51", body: "   " },
      { task: "#51", body: "x", severity: "critical" },
      { action: "resolve", task: "#51" },
      { action: "list", task: "#51", status: "closed" },
      { action: "drop", task: "#51" },
    ]) {
      assert.equal((await taskIssue.execute(bad, { botId: "astra-review" })).isError, true);
    }
    assert.equal(captured.length, 4);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
