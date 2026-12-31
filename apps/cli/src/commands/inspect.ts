import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  formatProviderModel,
  formatReleaseBadge,
  loadMegrezConfig,
  parseReasoningEffort,
  readReleaseProvenance,
  resolveDefaultControlSocketPath,
  VALID_REASONING_EFFORTS,
  type MegrezReleaseProvenance,
  type TeamSummaryRow,
} from "@megrez/core";

import { isDaemonAlive, requestUnixJson, requireDaemonSocket } from "../ipc.js";
import {
  loadOfflineBots,
  loadOfflineHistory,
  loadOfflineMemory,
  loadOfflineOpenWorks,
  loadOfflineTeams,
  resolveOfflineLifelinePath,
  type BotTableRow,
  type HistorySnapshotView,
  type MemorySnapshotView,
} from "../offline.js";
import {
  ansi,
  colorizeStatus,
  formatTable,
  formatUptime,
  truncateDisplay,
} from "../ui.js";

export async function runStatus(): Promise<void> {
  const socketPath = resolveDefaultControlSocketPath();
  if (!(await isDaemonAlive(socketPath))) {
    const { config, workspace } = await loadMegrezConfig();
    const bots = loadOfflineBots(config);
    const provider = config.provider ?? "default";
    const model = config.model ?? "default";
    console.log(`Gateway: stopped (no active socket at ${socketPath})`);
    console.log(`Release: ${formatReleaseBadge(readReleaseProvenance())}`);
    console.log(
      `Config: bots=${bots.length}, model=${provider}/${model}, workspace=${workspace}`,
    );
    console.log(
      "Hint: run `pnpm cli start -d` (background) or `pnpm gateway` (foreground) to start.",
    );
    return;
  }

  const { data } = await requestUnixJson<{
    uptimeMs: number;
    summary: string;
    provider: string;
    model: string;
    botsCount: number;
    channels: Array<{ platform: string; selfId: string; name: string; status: string }>;
    usage?: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheHitRate: number | null;
      sessionsTracked: number;
    };
    release?: MegrezReleaseProvenance | null;
  }>(socketPath, "GET", "/status");

  console.log(data.summary);
  console.log(
    `Gateway: uptime=${formatUptime(data.uptimeMs)}, bots=${data.botsCount}, model=${data.provider}/${data.model}`,
  );
  console.log(`Release: ${formatReleaseBadge(data.release ?? readReleaseProvenance())}`);
  if (data.usage && data.usage.sessionsTracked > 0) {
    const hit =
      data.usage.cacheHitRate !== null
        ? ` cache=${Math.round(data.usage.cacheHitRate * 100)}%`
        : "";
    console.log(
      `Usage: in=${data.usage.inputTokens} out=${data.usage.outputTokens} cached=${data.usage.cacheReadTokens}${hit} (sessions=${data.usage.sessionsTracked})`,
    );
  }
  if (data.channels.length > 0) {
    console.log("\nChannels:");
    console.log(
      formatTable(
        ["PLATFORM", "SELF_ID", "NAME", "STATUS"],
        data.channels.map((c) => [
          c.platform,
          c.selfId || "-",
          c.name || "-",
          colorizeStatus(c.status),
        ]),
      ),
    );
  }
}

export function renderBotsTable(bots: BotTableRow[]): void {
  if (!bots.length) {
    console.log("No Bots configured.");
    return;
  }
  console.log(
    formatTable(
      ["ID", "NAME", "ROLE", "STATUS", "PART", "CTX", "EFFORT", "MODEL"],
      bots.map((b) => {
        const badges = [
          ...(b.isMain ? [`${ansi.cyan}[Main]${ansi.reset}`] : []),
          ...(!b.isMain && b.profile && b.profile !== "custom"
            ? [`${ansi.dim}[${b.profile}]${ansi.reset}`]
            : []),
          ...(b.private ? [`${ansi.magenta}[Private]${ansi.reset}`] : []),
        ].join(" ");
        const nameCol = badges ? `${b.name} ${badges}` : b.name;
        const queueSuffix = b.queueLength > 0 ? ` (+${b.queueLength}q)` : "";
        const statusCol = colorizeStatus(b.status, queueSuffix);
        const partCol = `P${b.partNumber}${b.archivedParts ? ` (${b.archivedParts} arch)` : ""}`;
        const ctxCol =
          b.contextRatio === null ? "-" : `${Math.round(b.contextRatio * 100)}%`;
        const effortCol = b.effort ?? "default";
        return [
          b.id,
          nameCol,
          b.role || "-",
          statusCol,
          partCol,
          ctxCol,
          effortCol,
          b.model,
        ];
      }),
      ["left", "left", "left", "left", "left", "right", "left", "left"],
    ),
  );
}

export async function runBots(): Promise<void> {
  const socketPath = resolveDefaultControlSocketPath();
  if (!(await isDaemonAlive(socketPath))) {
    const { config } = await loadMegrezConfig();
    renderBotsTable(loadOfflineBots(config));
    console.log(
      "\n(gateway stopped — run `pnpm cli start -d` to start, or `pnpm cli` to chat standalone)",
    );
    return;
  }

  const { data } = await requestUnixJson<{ bots: BotTableRow[] }>(
    socketPath,
    "GET",
    "/bots",
  );
  renderBotsTable(data.bots);
}


export function renderTeamsTable(teams: TeamSummaryRow[]): void {
  if (!teams.length) {
    console.log("No teams found.");
    return;
  }
  console.log(
    formatTable(
      ["TEAM_ID", "NAME", "KIND", "BOTS", "MEMBERS", "PART", "CTX", "MEM", "STATUS"],
      teams.map((t) => {
        const primary = t.lifelines[0];
        const partCol = primary
          ? `P${primary.partNumber}${primary.archivedParts ? `+${primary.archivedParts}` : ""}`
          : "-";
        const maxCtx = t.lifelines.reduce(
          (acc, l) => Math.max(acc, l.contextRatio ?? 0),
          0,
        );
        const ctxCol = t.lifelines.length > 0 ? `${Math.round(maxCtx * 100)}%` : "-";
        const memCol =
          t.topicCount > 0 ? `${t.memoryCount} (${t.topicCount}t)` : String(t.memoryCount);
        const kindBadge =
          t.kind === "personal"
            ? `${ansi.cyan}personal${ansi.reset}`
            : t.platform;
        return [
          t.id,
          t.name.length > 26 ? `${t.name.slice(0, 25)}…` : t.name,
          kindBadge,
          t.bots.join(", ") || "-",
          t.memberCount !== null ? String(t.memberCount) : "-",
          partCol,
          ctxCol,
          memCol,
          colorizeStatus(t.status),
        ];
      }),
      ["left", "left", "left", "left", "right", "left", "right", "right", "left"],
    ),
  );
}

export function findTeamByQuery(
  teams: TeamSummaryRow[],
  query: string,
): TeamSummaryRow | undefined {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  return (
    teams.find((t) => t.id.toLowerCase() === q) ??
    teams.find((t) => t.channelId.toLowerCase() === q) ??
    teams.find((t) => t.name.toLowerCase() === q) ??
    teams.find(
      (t) =>
        t.id.toLowerCase().includes(q) || t.name.toLowerCase().includes(q),
    )
  );
}

export function renderTeamDetail(team: TeamSummaryRow): void {
  console.log(
    `${ansi.boldCyan}${team.name}${ansi.reset} ${ansi.dim}(${team.id})${ansi.reset}`,
  );
  console.log(
    `Kind: ${team.kind}  |  Platform: ${team.platform}  |  Members: ${team.memberCount ?? "-"}  |  Status: ${colorizeStatus(team.status)}`,
  );
  console.log(
    `Default Bot: ${team.defaultBotName ?? team.defaultBotId ?? "-"}  |  Memory: ${team.memoryCount} entries (${team.topicCount} topics)`,
  );
  if (team.lifelines.length > 0) {
    console.log("\nLifelines:");
    console.log(
      formatTable(
        ["BOT", "LIFELINE", "STATUS", "PART", "CTX", "EFFORT", "MODEL"],
        team.lifelines.map((l) => [
          `${l.botName} (${l.botId})`,
          l.lifelineKey,
          colorizeStatus(l.status),
          `P${l.partNumber}${l.archivedParts ? ` (${l.archivedParts} arch)` : ""}`,
          `${Math.round((l.contextRatio ?? 0) * 100)}%`,
          l.effort || "default",
          l.model || "-",
        ]),
        ["left", "left", "left", "left", "right", "left", "left"],
      ),
    );
  } else {
    console.log(`\n${ansi.dim}(No active group conversation yet — mention the Bot in this group to start Part 1)${ansi.reset}`);
  }
  console.log(
    `\n${ansi.dim}Inspect: pnpm cli teams ${team.id} memory  |  pnpm cli teams ${team.id} history  |  pnpm cli teams ${team.id} clear${ansi.reset}`,
  );
}

export async function runTeams(
  args: string[],
  botOpt?: string,
  allFlag = false,
): Promise<void> {
  const socketPath = resolveDefaultControlSocketPath();
  const alive = await isDaemonAlive(socketPath);
  let teams: TeamSummaryRow[];
  if (alive) {
    const { data } = await requestUnixJson<{ teams: TeamSummaryRow[] }>(
      socketPath,
      "GET",
      "/teams",
    );
    teams = data.teams ?? [];
  } else {
    const { config } = await loadMegrezConfig();
    teams = loadOfflineTeams(config);
  }

  const targetQuery = args[0]?.trim();
  if (!targetQuery) {
    renderTeamsTable(teams);
    if (!alive) {
      console.log(
        "\n(gateway stopped — run `pnpm cli start -d` for live group sync & member counts)",
      );
    } else {
      console.log(
        `\n${ansi.dim}Tip: pnpm cli teams <team_id|name> [memory | history | clear]${ansi.reset}`,
      );
    }
    return;
  }

  const team = findTeamByQuery(teams, targetQuery);
  if (!team) {
    console.error(`Team "${targetQuery}" not found. Run \`pnpm cli teams\` to list all teams.`);
    return;
  }

  const sub = (args[1] ?? "").trim().toLowerCase();
  if (!sub) {
    renderTeamDetail(team);
    return;
  }

  if (sub === "memory" || sub === "mem") {
    if (team.kind === "personal") {
      await runMemory({ scopeFilter: "team" });
      return;
    }
    if (!alive) {
      const { config } = await loadMegrezConfig();
      renderMemorySnapshot(
        loadOfflineMemory(config, { scopeFilter: "room", roomId: team.id }),
        true,
      );
      return;
    }
    const qs = new URLSearchParams({ scope: "room", room: team.id });
    const { data } = await requestUnixJson<
      MemorySnapshotView & { ok?: boolean; error?: string }
    >(socketPath, "GET", `/memory?${qs.toString()}`);
    if (data.ok === false) {
      console.error(data.error ?? "Failed to read team memory.");
      return;
    }
    renderMemorySnapshot(data, false);
    return;
  }

  if (sub === "history" || sub === "hist") {
    const extraArg = args.slice(2).join(" ").trim();
    const parsed = parseHistoryArg(extraArg, botOpt, allFlag);
    const chosenLifeline =
      (botOpt
        ? team.lifelines.find(
            (l) =>
              l.botId === botOpt ||
              l.botName.toLowerCase() === botOpt.toLowerCase(),
          )
        : undefined) ?? team.lifelines[0];
    const targetLifelineKey =
      chosenLifeline?.lifelineKey ??
      (team.kind === "group" && team.defaultBotId
        ? `group:${team.id}:${team.defaultBotId}`
        : undefined);
    if (!targetLifelineKey) {
      console.log(`No conversation history yet for team "${team.name}" (${team.id}).`);
      return;
    }
    await runHistory({
      ...parsed,
      botRef: chosenLifeline?.botId ?? team.defaultBotId ?? botOpt,
      lifelineKey: targetLifelineKey,
    });
    return;
  }

  if (sub === "clear" || sub === "new-part") {
    if (!alive) {
      console.error("Gateway is stopped. Start it first with `pnpm cli start -d`.");
      return;
    }
    const chosenLifeline =
      (botOpt
        ? team.lifelines.find(
            (l) =>
              l.botId === botOpt ||
              l.botName.toLowerCase() === botOpt.toLowerCase(),
          )
        : undefined) ?? team.lifelines[0];
    const targetBot = chosenLifeline?.botId ?? team.defaultBotId ?? botOpt;
    const targetLifelineKey =
      chosenLifeline?.lifelineKey ??
      (team.kind === "group" && targetBot
        ? `group:${team.id}:${targetBot}`
        : undefined);
    if (!targetLifelineKey) {
      console.log(`No active context to clear for team "${team.name}" (${team.id}).`);
      return;
    }
    const { data } = await requestUnixJson<{
      ok?: boolean;
      partNumber?: number;
      error?: string;
    }>(socketPath, "POST", "/new-part", {
      ...(targetBot ? { bot: targetBot } : {}),
      lifelineKey: targetLifelineKey,
    });
    if (!data.ok) {
      console.error(data.error ?? "Failed to clear team context.");
      return;
    }
    console.log(
      `Team "${team.name}" (${targetLifelineKey}): context cleared — started clean Part ${data.partNumber} (archive & long-term memory preserved).`,
    );
    return;
  }

  console.error(`Unknown teams subcommand "${sub}". Use: memory | history | clear`);
}

export async function runWorks(): Promise<void> {
  const socketPath = resolveDefaultControlSocketPath();
  const alive = await isDaemonAlive(socketPath);
  const works = alive
    ? (
        await requestUnixJson<{
          works: Array<{
            id: string;
            callerBotId: string;
            calleeBotId: string;
            status: string;
            goal: string;
            question: string | null;
          }>;
        }>(socketPath, "GET", "/works")
      ).data.works
    : loadOfflineOpenWorks((await loadMegrezConfig()).config);

  if (!works.length) {
    console.log(
      alive
        ? "No open delegated works."
        : "No open delegated works (gateway stopped).",
    );
    return;
  }
  console.log(
    formatTable(
      ["ID", "ROUTE", "STATUS", "GOAL"],
      works.map((w) => [
        w.id,
        `${w.callerBotId} -> ${w.calleeBotId}`,
        colorizeStatus(w.status),
        w.status === "waiting_ask" && w.question
          ? `${w.goal.slice(0, 50)} [ASK: ${w.question.slice(0, 50)}]`
          : w.goal.slice(0, 80),
      ]),
    ),
  );
  if (!alive) {
    console.log("\n(gateway stopped — run `pnpm cli start -d` to resume)");
  }
}


export function colorizeScope(scope: string, targetId?: string): string {
  const full = targetId ? `${scope}:${targetId}` : scope;
  if (scope === "team") return `${ansi.boldYellow}${full}${ansi.reset}`;
  if (scope === "user") return `${ansi.magenta}${full}${ansi.reset}`;
  if (scope === "room") return `${ansi.cyan}${full}${ansi.reset}`;
  return `${ansi.green}${full}${ansi.reset}`;
}

export function renderMemorySnapshot(snap: MemorySnapshotView, offline = false): void {
  const scopeDesc = snap.scopeFilter
    ? `scope=${snap.scopeFilter}`
    : snap.includeAll
      ? "all scopes"
      : `${snap.botName ?? snap.botId ?? "chief"} (+team)`;
  console.log(
    `${ansi.boldCyan}Memory${ansi.reset} ${ansi.dim}(${scopeDesc} · active=${snap.stats.activeEntries}, topics=${snap.stats.topicEntries}, retired=${snap.stats.retiredEntries}, v=${snap.stats.versionSeq})${ansi.reset}`,
  );
  console.log(
    `${ansi.dim}Dir: ${snap.memoryDir}  ·  Views: /memory [team|room|bot|all|<bot>]${ansi.reset}`,
  );

  if (snap.entries.length === 0) {
    console.log(
      `\n${ansi.dim}No long-term memories yet. Tell the Bot "记住：..." to save a durable preference or fact.${ansi.reset}`,
    );
  } else {
    const maxContentCols = Math.max(
      24,
      (process.stdout.columns ?? 110) - 46,
    );
    console.log(
      formatTable(
        ["SCOPE", "TOPIC", "FLAGS", "HITS", "CONTENT"],
        snap.entries.map((e) => {
          const scopeCol = colorizeScope(e.scope, e.targetId);
          const topicCol = e.topic ? `${ansi.cyan}${e.topic}${ansi.reset}` : `${ansi.dim}core${ansi.reset}`;
          const flags: string[] = [];
          if (e.pinned) flags.push("pin");
          if (e.untilMs) {
            flags.push(new Date(e.untilMs).toISOString().slice(0, 10));
          }
          const flagCol = flags.length ? flags.join(",") : "-";
          return [
            scopeCol,
            topicCol,
            flagCol,
            String(e.hitCount),
            truncateDisplay(e.text, maxContentCols),
          ];
        }),
        ["left", "left", "left", "right", "left"],
      ),
    );
  }
  if (offline) {
    console.log(
      `\n${ansi.dim}(gateway stopped — read offline from SQLite index)${ansi.reset}`,
    );
  }
}

export function parseMemoryArg(
  rawArg?: string,
  defaultBot?: string,
  allFlag = false,
): {
  botRef?: string;
  scopeFilter?: "team" | "user" | "bot" | "room";
  includeAll: boolean;
} {
  const arg = (rawArg ?? "").trim();
  const lower = arg.toLowerCase();
  if (allFlag || lower === "all" || lower === "--all") {
    return { includeAll: true };
  }
  if (lower === "team" || lower === "user" || lower === "room" || lower === "bot") {
    return {
      botRef: lower === "bot" ? defaultBot : undefined,
      scopeFilter: lower,
      includeAll: false,
    };
  }
  return {
    botRef: arg || defaultBot,
    includeAll: false,
  };
}

export async function runMemory(opts: {
  botRef?: string;
  scopeFilter?: "team" | "user" | "bot" | "room";
  includeAll?: boolean;
}): Promise<void> {
  const socketPath = resolveDefaultControlSocketPath();
  if (!(await isDaemonAlive(socketPath))) {
    const { config } = await loadMegrezConfig();
    renderMemorySnapshot(loadOfflineMemory(config, opts), true);
    return;
  }

  const qs = new URLSearchParams();
  if (opts.botRef) qs.set("bot", opts.botRef);
  if (opts.scopeFilter) qs.set("scope", opts.scopeFilter);
  if (opts.includeAll) qs.set("all", "1");
  const queryStr = qs.toString();
  const { data } = await requestUnixJson<
    MemorySnapshotView & { ok?: boolean; error?: string }
  >(socketPath, "GET", `/memory${queryStr ? `?${queryStr}` : ""}`);
  if (data.ok === false) {
    console.error(data.error ?? "Failed to read memory.");
    return;
  }
  renderMemorySnapshot(data, false);
}


export function parseHistoryArg(
  rawArg?: string,
  defaultBot?: string,
  allFlag = false,
): {
  botRef?: string;
  all: boolean;
  partNumber?: number;
  limit?: number;
} {
  const arg = (rawArg ?? "").trim();
  const lower = arg.toLowerCase();
  if (allFlag || lower === "all" || lower === "--all") {
    return { botRef: defaultBot, all: true };
  }
  const partMatch = /^part\s+(\d+)$/.exec(lower);
  if (partMatch) {
    return {
      botRef: defaultBot,
      all: false,
      partNumber: Number.parseInt(partMatch[1]!, 10),
    };
  }
  if (/^\d+$/.test(lower)) {
    return {
      botRef: defaultBot,
      all: false,
      limit: Number.parseInt(lower, 10),
    };
  }
  return {
    botRef: arg || defaultBot,
    all: false,
  };
}


export function formatShortTime(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return "";
  const d = new Date(tsMs);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function renderHistoryView(snap: HistorySnapshotView, offline = false): void {
  const botLabel = snap.botName ?? snap.botId ?? "Chief";
  const scopeLabel = snap.all
    ? `all parts (active P${snap.activePartNumber}, ${snap.archivedParts} archived)`
    : `Part ${snap.requestedPart ?? snap.activePartNumber}${snap.archivedParts ? ` · ${snap.archivedParts} archived` : ""}`;
  console.log(
    `${ansi.boldCyan}History${ansi.reset} ${ansi.dim}(${botLabel} · ${scopeLabel} · ${snap.messages.length} messages)${ansi.reset}`,
  );
  console.log(
    `${ansi.dim}Tip: /history (full active Part) · /history all · /history <N> · /history part <P>${ansi.reset}`,
  );

  if (snap.messages.length === 0) {
    console.log(`\n${ansi.dim}No conversation messages yet.${ansi.reset}`);
    if (offline) {
      console.log(`${ansi.dim}(gateway stopped — read offline)${ansi.reset}`);
    }
    return;
  }

  let currentPart = -1;
  const cols = Math.min(80, Math.max(40, (process.stdout.columns ?? 80) - 2));
  for (const m of snap.messages) {
    if (m.partNumber !== currentPart) {
      currentPart = m.partNumber;
      const title = ` Part ${currentPart} `;
      const lineLen = Math.max(4, cols - title.length - 4);
      console.log(
        `\n${ansi.dim}───${title}${"─".repeat(lineLen)}${ansi.reset}`,
      );
    }

    const isUser = m.role === "user";
    const timeStr = formatShortTime(m.ts);
    const meta = `[#${m.seq}${timeStr ? ` ${timeStr}` : ""}]`;
    const who = isUser
      ? `${ansi.boldCyan}You${ansi.reset}`
      : `${ansi.boldGreen}${botLabel}${ansi.reset}`;
    const cleaned = m.content
      .replace(/^\[via\s+cli(?:\s*·\s*role:\w+)?\]\s*/i, "")
      .trim();

    if (!isUser && cleaned.startsWith("[tool:") && !cleaned.includes("\n")) {
      console.log(`${ansi.dim}● ${cleaned} ${meta}${ansi.reset}`);
      continue;
    }

    console.log(`\n${who} ${ansi.dim}${meta}${ansi.reset}`);
    console.log(cleaned);
  }

  console.log("");
  if (offline) {
    console.log(
      `${ansi.dim}(gateway stopped — loaded offline from lifeline.sqlite)${ansi.reset}`,
    );
  }
}

export async function runHistory(opts: {
  botRef?: string;
  lifelineKey?: string;
  all?: boolean;
  partNumber?: number;
  limit?: number;
}): Promise<void> {
  const socketPath = resolveDefaultControlSocketPath();
  if (!(await isDaemonAlive(socketPath))) {
    const { config } = await loadMegrezConfig();
    renderHistoryView(loadOfflineHistory(config, opts), true);
    return;
  }

  const qs = new URLSearchParams();
  if (opts.botRef) qs.set("bot", opts.botRef);
  if (opts.lifelineKey) qs.set("lifeline", opts.lifelineKey);
  if (opts.all) qs.set("all", "1");
  if (typeof opts.partNumber === "number") qs.set("part", String(opts.partNumber));
  if (typeof opts.limit === "number") qs.set("limit", String(opts.limit));
  const queryStr = qs.toString();

  const { data } = await requestUnixJson<
    HistorySnapshotView & { ok?: boolean; error?: string }
  >(socketPath, "GET", `/history${queryStr ? `?${queryStr}` : ""}`);
  if (data.ok === false) {
    console.error(data.error ?? "Failed to load history.");
    return;
  }
  renderHistoryView(data, false);
}

export async function runModel(botRef?: string, query?: string): Promise<void> {
  const socketPath = resolveDefaultControlSocketPath();
  if (!(await isDaemonAlive(socketPath))) {
    const { config } = await loadMegrezConfig();
    const bots = loadOfflineBots(config);
    const bot = botRef
      ? bots.find(
          (b) =>
            b.id.toLowerCase() === botRef.toLowerCase() ||
            b.name.toLowerCase() === botRef.toLowerCase(),
        )
      : bots[0];
    if (!bot) {
      console.error(`Bot "${botRef}" not found.`);
      process.exitCode = 1;
      return;
    }
    console.log(`Model (${bot.name}): ${bot.model} (gateway stopped)`);
    console.log(
      "Hint: run `pnpm cli start -d` to browse the full Mizar model catalog or switch models.",
    );
    return;
  }

  const trimmed = (query ?? "").trim();
  if (!trimmed) {
    const { data } = await requestUnixJson<{
      ok?: boolean;
      botName?: string;
      provider?: string;
      model?: string;
      override?: { provider?: string; model?: string } | null;
      defaultProvider?: string;
      defaultModel?: string;
      catalog?: Array<{
        index: number;
        provider: string;
        model: string;
        name?: string;
        contextWindow?: number;
        reasoningEfforts?: string[];
      }>;
      error?: string;
    }>(
      socketPath,
      "GET",
      `/model${botRef ? `?bot=${encodeURIComponent(botRef)}` : ""}`,
    );
    if (data.ok === false) {
      console.error(data.error ?? "Failed to fetch models.");
      process.exitCode = 1;
      return;
    }
    const curFull = formatProviderModel(data.provider, data.model);
    const suffix = data.override
      ? ` (override; default=${formatProviderModel(data.defaultProvider, data.defaultModel)})`
      : " (default)";
    console.log(
      `Model (${data.botName ?? botRef ?? "chief"}): ${ansi.boldCyan}${curFull}${ansi.reset}${ansi.dim}${suffix}${ansi.reset}`,
    );
    const catalog = data.catalog ?? [];
    if (catalog.length > 0) {
      console.log(
        formatTable(
          ["#", "PROVIDER", "MODEL", "CTX", "EFFORTS"],
          catalog.map((c) => {
            const isActive =
              c.provider === data.provider && c.model === data.model;
            const idxCol = isActive
              ? `${ansi.boldGreen}*${c.index}${ansi.reset}`
              : String(c.index);
            const modelCol = c.name ? `${c.model} (${c.name})` : c.model;
            const ctxCol = c.contextWindow
              ? `${Math.round(c.contextWindow / 1000)}k`
              : "-";
            const effCol = c.reasoningEfforts?.length
              ? c.reasoningEfforts.join(",")
              : "-";
            return [
              idxCol,
              c.provider,
              isActive ? `${ansi.boldGreen}${modelCol}${ansi.reset}` : modelCol,
              ctxCol,
              effCol,
            ];
          }),
          ["right", "left", "left", "right", "left"],
        ),
      );
      console.log(
        `${ansi.dim}Switch: /model <number|id|provider:id> or /model reset${ansi.reset}`,
      );
    }
    return;
  }

  const { data } = await requestUnixJson<{
    ok?: boolean;
    botName?: string;
    provider?: string;
    model?: string;
    reset?: boolean;
    error?: string;
  }>(socketPath, "POST", "/model", {
    ...(botRef ? { bot: botRef } : {}),
    query: trimmed,
  });
  if (data.ok === false) {
    console.error(data.error ?? "Failed to switch model.");
    process.exitCode = 1;
    return;
  }
  const full = formatProviderModel(data.provider, data.model);
  if (data.reset) {
    console.log(
      `Reset model (${data.botName ?? botRef ?? "chief"}) to default: ${ansi.boldCyan}${full}${ansi.reset}`,
    );
  } else {
    console.log(
      `Switched model (${data.botName ?? botRef ?? "chief"}) to: ${ansi.boldCyan}${full}${ansi.reset}`,
    );
  }
}

export async function runEffort(botRef?: string, level?: string): Promise<void> {
  const socketPath = resolveDefaultControlSocketPath();
  if (!(await isDaemonAlive(socketPath))) {
    const { config } = await loadMegrezConfig();
    const bots = loadOfflineBots(config);
    const bot = botRef
      ? bots.find(
          (b) =>
            b.id.toLowerCase() === botRef.toLowerCase() ||
            b.name.toLowerCase() === botRef.toLowerCase(),
        )
      : bots[0];
    if (!bot) {
      console.error(`Bot "${botRef}" not found.`);
      process.exitCode = 1;
      return;
    }
    const dmKey = `dm:${bot.id}`;
    const trimmed = (level ?? "").trim().toLowerCase();
    if (!trimmed) {
      console.log(
        `Reasoning effort (${bot.name}): ${bot.effort ?? "default"} (gateway stopped)`,
      );
      console.log(
        `Available: ${VALID_REASONING_EFFORTS.join(" | ")} | reset`,
      );
      return;
    }
    const isReset = trimmed === "reset" || trimmed === "default";
    const parsed = isReset ? null : parseReasoningEffort(trimmed);
    if (!isReset && !parsed) {
      console.error(
        `Invalid effort "${trimmed}". Valid levels: ${VALID_REASONING_EFFORTS.join(", ")}, or reset.`,
      );
      process.exitCode = 1;
      return;
    }
    const lifelinePath = resolveOfflineLifelinePath(config);
    await mkdir(path.dirname(lifelinePath), { recursive: true });
    const db = new DatabaseSync(lifelinePath);
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS lifeline_models (
          lifeline_key TEXT PRIMARY KEY,
          provider TEXT,
          model TEXT,
          reasoning_effort TEXT,
          updated_at INTEGER NOT NULL
        );
      `);
      try {
        db.exec("ALTER TABLE lifeline_models ADD COLUMN reasoning_effort TEXT");
      } catch {
        // column already exists
      }
      if (isReset) {
        db.prepare(
          "UPDATE lifeline_models SET reasoning_effort = NULL, updated_at = ? WHERE lifeline_key = ?",
        ).run(Date.now(), dmKey);
        console.log(
          `Reset reasoning effort (${bot.name}) to default (saved offline).`,
        );
      } else {
        db.prepare(
          `INSERT INTO lifeline_models (lifeline_key, provider, model, reasoning_effort, updated_at)
           VALUES (?, NULL, NULL, ?, ?)
           ON CONFLICT(lifeline_key) DO UPDATE SET
             reasoning_effort = excluded.reasoning_effort,
             updated_at = excluded.updated_at`,
        ).run(dmKey, parsed, Date.now());
        console.log(
          `Reasoning effort (${bot.name}) set to: ${parsed} (saved offline).`,
        );
      }
    } finally {
      db.close();
    }
    return;
  }

  const trimmed = (level ?? "").trim();
  const { data } = trimmed
    ? await requestUnixJson<{
        ok?: boolean;
        botName?: string;
        effort?: string;
        defaultEffort?: string;
        reset?: boolean;
        error?: string;
      }>(socketPath, "POST", "/effort", {
        ...(botRef ? { bot: botRef } : {}),
        level: trimmed,
      })
    : await requestUnixJson<{
        ok?: boolean;
        botName?: string;
        effort?: string;
        override?: string | null;
        defaultEffort?: string;
        validLevels?: string[];
        error?: string;
      }>(
        socketPath,
        "GET",
        `/effort${botRef ? `?bot=${encodeURIComponent(botRef)}` : ""}`,
      );

  if (data.ok === false) {
    console.error(data.error ?? "Failed to update reasoning effort.");
    process.exitCode = 1;
    return;
  }
  if (!trimmed) {
    const info = data as {
      botName?: string;
      model?: string;
      effort?: string;
      override?: string | null;
      defaultEffort?: string;
      supportsReasoning?: boolean;
      validLevels?: string[];
    };
    const suffix = info.override
      ? ` (override; default=${info.defaultEffort ?? "default"})`
      : " (default)";
    const modelTag = info.model ? ` · ${info.model}` : "";
    console.log(
      `Reasoning effort (${info.botName ?? botRef ?? "chief"}${modelTag}): ${ansi.boldCyan}${info.effort ?? "default"}${ansi.reset}${ansi.dim}${suffix}${ansi.reset}`,
    );
    if (info.supportsReasoning === false) {
      console.log(
        `${ansi.dim}Available: (reasoning effort not supported by this model; use "reset" to clear)${ansi.reset}`,
      );
    } else {
      console.log(
        `${ansi.dim}Available: ${(info.validLevels ?? VALID_REASONING_EFFORTS).join(" | ")} | reset${ansi.reset}`,
      );
    }
  } else if ((data as { reset?: boolean }).reset) {
    console.log(
      `Reset reasoning effort (${data.botName ?? botRef ?? "chief"}) to default: ${ansi.boldCyan}${data.effort}${ansi.reset}`,
    );
  } else {
    console.log(
      `Reasoning effort (${data.botName ?? botRef ?? "chief"}) set to: ${ansi.boldCyan}${data.effort}${ansi.reset}`,
    );
  }
}


export async function runGuard(sample: string): Promise<void> {
  const socketPath = await requireDaemonSocket();
  const { data } = await requestUnixJson<{
    ok?: boolean;
    error?: string;
    enabled?: boolean;
    endpoint?: {
      baseUrl: string;
      model: string;
      apiFormat: string;
      dimensions: number;
    } | null;
    verdict?: {
      allowed: boolean;
      reason: string;
      engine?: string;
      category?: string;
      intent?: string;
      intentConfidence?: number;
      harassmentScore?: number;
      repetitiveProb?: number;
      negScore?: number;
      posScore?: number;
      margin?: number;
      repeatScore?: number;
      skipped?: boolean;
      latencyMs: number;
    };
  }>(socketPath, "POST", "/guard/test", { text: sample });
  if (!data.ok || !data.verdict) {
    console.error(data.error ?? "Failed to test InputGuard.");
    process.exit(1);
  }
  const v = data.verdict;
  const badge = v.allowed
    ? `${ansi.green}ALLOW${ansi.reset}`
    : `${ansi.red}REJECT${ansi.reset}`;
  console.log(
    `Verdict: ${badge}  (engine=${v.engine ?? "auto"}, reason=${v.reason}, ${v.latencyMs}ms)`,
  );
  if (data.endpoint) {
    const dimTag = data.endpoint.dimensions
      ? ` | dims=${data.endpoint.dimensions}`
      : "";
    console.log(
      `Endpoint: ${data.endpoint.baseUrl} | model=${data.endpoint.model}${dimTag}`,
    );
  }
  if (v.intent !== undefined || v.harassmentScore !== undefined) {
    console.log(
      `Decision: intent=${v.intent ?? "-"}${v.intentConfidence !== undefined ? ` (${(v.intentConfidence * 100).toFixed(1)}%)` : ""} | harassment=${v.harassmentScore ?? "-"} / 3 | repetitive=${v.repetitiveProb !== undefined ? `${(v.repetitiveProb * 100).toFixed(1)}%` : "-"}`,
    );
  }
  if (v.negScore !== undefined || v.posScore !== undefined) {
    console.log(
      `Embedding: neg=${v.negScore ?? "-"} (${v.category ?? "-"}) | pos=${v.posScore ?? "-"} | margin=${v.margin ?? "-"}${v.repeatScore !== undefined ? ` | repeat=${v.repeatScore}` : ""}`,
    );
  }
}
