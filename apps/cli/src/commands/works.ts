import { parseArgs } from "node:util";

import { requestUnixJson, requireDaemonSocket } from "../ipc.js";
import { runWorks } from "./inspect.js";

interface WorkRecord {
  id: string;
  attemptId?: string;
  attemptSeq?: number;
  status: string;
  goal: string;
  question?: string | null;
  answer?: string | null;
  resultText?: string | null;
  callerBotId?: string;
  calleeBotId?: string;
  remoteRole?: string;
  remoteReceived?: boolean;
  callerHost?: string | null;
  calleeHost?: string | null;
  createdAtMs?: number;
  updatedAtMs?: number;
  settledAtMs?: number | null;
}

function parseCommandArgs(
  argv: string[],
  options: Record<string, { type: "string" | "boolean" }>,
): { values: Record<string, unknown>; positionals: string[] } {
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    options: { ...options, help: { type: "boolean" } },
    allowPositionals: true,
    strict: true,
    tokens: true,
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) {
      throw new Error(`Duplicate option --${token.name}`);
    }
    seen.add(token.name);
  }
  return { values: values as Record<string, unknown>, positionals };
}

function requiredOption(values: Record<string, unknown>, key: string): string {
  const value = values[key];
  if (typeof value !== "string") throw new Error(`Missing required --${key}`);
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`Missing required --${key}`);
  return trimmed;
}

function optionalOption(values: Record<string, unknown>, key: string): string | undefined {
  const value = values[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`--${key} requires a value`);
  const trimmed = value.trim();
  return trimmed || undefined;
}

function printWorksHelp(): void {
  console.log(`Usage: megrez works [command] [options]

  works                                         Show open / waiting delegated works
  works delegate --from <bot> --to <bot[@host]> --goal <text> [--room <roomId>] [--json]
  works show <workId> [--json]
  works answer <workId> --from <bot> --attempt <attemptId> --answer <text> [--json]
  works cancel <workId> --from <bot> --attempt <attemptId> [--reason <text>] [--json]`);
}

function renderWork(work: WorkRecord, json: boolean): void {
  const view = {
    ok: true,
    workId: work.id,
    attemptId: work.attemptId ?? null,
    attemptSeq: work.attemptSeq ?? null,
    status: work.status,
    remoteRole: work.remoteRole ?? null,
    remoteReceived: work.remoteReceived ?? null,
    result: work.resultText ?? null,
    resultText: work.resultText ?? null,
    goal: work.goal,
    question: work.question ?? null,
    answer: work.answer ?? null,
    callerBotId: work.callerBotId ?? null,
    calleeBotId: work.calleeBotId ?? null,
    callerHost: work.callerHost ?? null,
    calleeHost: work.calleeHost ?? null,
    createdAtMs: work.createdAtMs ?? null,
    updatedAtMs: work.updatedAtMs ?? null,
    settledAtMs: work.settledAtMs ?? null,
  };
  if (json) {
    console.log(JSON.stringify(view, null, 2));
    return;
  }
  console.log(`workId: ${view.workId}`);
  console.log(`attemptId: ${view.attemptId ?? "-"}`);
  console.log(`status: ${view.status}`);
  console.log(`remoteRole: ${view.remoteRole ?? "-"}`);
  console.log(`remoteReceived: ${view.remoteReceived === null ? "-" : String(view.remoteReceived)}`);
  console.log(`result: ${view.result ?? "-"}`);
  console.log(`goal: ${view.goal}`);
  if (view.question) console.log(`question: ${view.question}`);
  if (view.answer) console.log(`answer: ${view.answer}`);
}

async function requestWork(
  socketPath: string,
  method: "GET" | "POST",
  pathname: string,
  body?: Record<string, unknown>,
): Promise<WorkRecord> {
  const { status, data } = await requestUnixJson<{
    ok?: boolean;
    work?: WorkRecord;
    error?: string;
  }>(socketPath, method, pathname, body);
  if (status >= 400 || data.ok !== true || !data.work) {
    throw new Error(data.error ?? `Works request failed (HTTP ${status})`);
  }
  return data.work;
}

export async function runWorksCommand(argv: string[]): Promise<void> {
  if (argv.length === 0) {
    await runWorks();
    return;
  }
  const sub = argv[0]!;
  if (sub === "-h" || sub === "--help") {
    if (argv.length > 1) throw new Error(`Unexpected argument: ${argv[1]}`);
    printWorksHelp();
    return;
  }
  if (sub !== "delegate" && sub !== "show" && sub !== "answer" && sub !== "cancel") {
    if (sub.startsWith("-")) throw new Error(`Unknown works option: ${sub}`);
    throw new Error(`Unknown works subcommand: ${sub}`);
  }
  const args = argv.slice(1);
  if (sub === "delegate") {
    const { values, positionals } = parseCommandArgs(args, {
      from: { type: "string" },
      to: { type: "string" },
      goal: { type: "string" },
      room: { type: "string" },
      json: { type: "boolean" },
    });
    if (values.help === true) {
      printWorksHelp();
      return;
    }
    if (positionals.length !== 0) {
      throw new Error("Usage: megrez works delegate --from <bot> --to <bot[@host]> --goal <text> [--room <roomId>] [--json]");
    }
    const from = requiredOption(values, "from");
    const to = requiredOption(values, "to");
    const goal = requiredOption(values, "goal");
    const roomId = values.room === undefined ? undefined : requiredOption(values, "room");
    const socketPath = await requireDaemonSocket();
    const work = await requestWork(socketPath, "POST", "/works", {
      action: "delegate",
      from,
      to,
      goal,
      ...(roomId !== undefined ? { roomId } : {}),
    });
    renderWork(work, values.json === true);
    return;
  }
  if (sub === "show") {
    const { values, positionals } = parseCommandArgs(args, {
      json: { type: "boolean" },
    });
    if (values.help === true) {
      printWorksHelp();
      return;
    }
    if (positionals.length !== 1) {
      throw new Error("Usage: megrez works show <workId> [--json]");
    }
    const workId = positionals[0]!.trim();
    if (!workId) throw new Error("Usage: megrez works show <workId> [--json]");
    const socketPath = await requireDaemonSocket();
    const work = await requestWork(
      socketPath,
      "GET",
      `/works?id=${encodeURIComponent(workId)}`,
    );
    renderWork(work, values.json === true);
    return;
  }
  if (sub === "answer") {
    const { values, positionals } = parseCommandArgs(args, {
      from: { type: "string" },
      attempt: { type: "string" },
      answer: { type: "string" },
      json: { type: "boolean" },
    });
    if (values.help === true) {
      printWorksHelp();
      return;
    }
    if (positionals.length !== 1) {
      throw new Error("Usage: megrez works answer <workId> --from <bot> --attempt <attemptId> --answer <text> [--json]");
    }
    const workId = positionals[0]!.trim();
    if (!workId) {
      throw new Error("Usage: megrez works answer <workId> --from <bot> --attempt <attemptId> --answer <text> [--json]");
    }
    const from = requiredOption(values, "from");
    const attemptId = requiredOption(values, "attempt");
    const answer = requiredOption(values, "answer");
    const socketPath = await requireDaemonSocket();
    const work = await requestWork(socketPath, "POST", "/works", {
      action: "answer",
      from,
      workId,
      attemptId,
      answer,
    });
    renderWork(work, values.json === true);
    return;
  }
  const { values, positionals } = parseCommandArgs(args, {
    from: { type: "string" },
    attempt: { type: "string" },
    reason: { type: "string" },
    json: { type: "boolean" },
  });
  if (values.help === true) {
    printWorksHelp();
    return;
  }
  if (positionals.length !== 1) {
    throw new Error("Usage: megrez works cancel <workId> --from <bot> --attempt <attemptId> [--reason <text>] [--json]");
  }
  const workId = positionals[0]!.trim();
  if (!workId) {
    throw new Error("Usage: megrez works cancel <workId> --from <bot> --attempt <attemptId> [--reason <text>] [--json]");
  }
  const from = requiredOption(values, "from");
  const attemptId = requiredOption(values, "attempt");
  const reason = optionalOption(values, "reason");
  const socketPath = await requireDaemonSocket();
  const work = await requestWork(socketPath, "POST", "/works", {
    action: "cancel",
    from,
    workId,
    attemptId,
    ...(reason ? { reason } : {}),
  });
  renderWork(work, values.json === true);
}