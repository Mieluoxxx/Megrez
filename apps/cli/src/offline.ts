import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  canonicalizeRoomId,
  expandHomePath,
  formatProviderModel,
  resolveDefaultCoordinationFile,
  resolveDefaultLifelineDbFile,
  resolveDefaultMemoryDir,
  type MegrezBotConfig,
  type MegrezConfig,
  type TeamSummaryRow,
} from "@megrez/core";

export function resolveOfflineCoordPath(config: MegrezConfig): string {
  return config.coordinationFile
    ? path.resolve(expandHomePath(config.coordinationFile))
    : resolveDefaultCoordinationFile();
}

export function resolveOfflineLifelinePath(config: MegrezConfig): string {
  return config.lifelineDbFile
    ? path.resolve(expandHomePath(config.lifelineDbFile))
    : resolveDefaultLifelineDbFile();
}

export interface BotTableRow {
  id: string;
  name: string;
  role: string;
  profile?: string;
  isMain: boolean;
  private: boolean;
  status: string;
  partNumber: number;
  archivedParts: number;
  queueLength: number;
  contextRatio: number | null;
  effort?: string;
  model: string;
}

export function loadOfflineBots(config: MegrezConfig): BotTableRow[] {
  const botMap = new Map<string, MegrezBotConfig>();
  for (const b of config.bots ?? []) {
    botMap.set(b.id, b);
  }

  const coordPath = resolveOfflineCoordPath(config);
  if (existsSync(coordPath)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(coordPath, { readOnly: true });
      const rows = db
        .prepare("SELECT config_json FROM team_bots ORDER BY updated_at ASC")
        .all() as Array<{ config_json?: string }>;
      for (const r of rows) {
        if (!r.config_json) continue;
        try {
          const persisted = JSON.parse(r.config_json) as MegrezBotConfig;
          if (!persisted?.id) continue;
          const base = botMap.get(persisted.id);
          botMap.set(persisted.id, base ? { ...base, ...persisted } : persisted);
        } catch {
          // ignore corrupt row
        }
      }
    } catch {
      // ignore if table doesn't exist yet
    } finally {
      db?.close();
    }
  }

  if (botMap.size === 0) {
    botMap.set("chief", {
      id: "chief",
      name: "Chief",
      role: "Chief of Staff",
    });
  }

  const mains: string[] = [];
  for (const id of config.mainBotIds ?? []) {
    const b = botMap.get(id);
    if (b && !b.private && !mains.includes(id)) mains.push(id);
  }
  if (mains.length === 0) {
    const preferred =
      (config.defaultBotId ? botMap.get(config.defaultBotId) : undefined) ??
      Array.from(botMap.values()).find((b) => !b.private) ??
      Array.from(botMap.values())[0]!;
    mains.push(preferred.id);
  }

  const partMap = new Map<string, number>();
  const archMap = new Map<string, number>();
  const modelMap = new Map<
    string,
    { provider?: string; model?: string; effort?: string }
  >();

  const lifelinePath = resolveOfflineLifelinePath(config);
  if (existsSync(lifelinePath)) {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(lifelinePath, { readOnly: true });
      try {
        for (const r of db
          .prepare("SELECT lifeline_key, active_part_number FROM lifelines")
          .all() as Array<{ lifeline_key?: string; active_part_number?: number }>) {
          if (r.lifeline_key) {
            partMap.set(r.lifeline_key, Number(r.active_part_number ?? 1));
          }
        }
      } catch {
        // table not initialized yet
      }
      try {
        for (const r of db
          .prepare(
            "SELECT lifeline_key, COUNT(*) AS cnt FROM lifeline_segments GROUP BY lifeline_key",
          )
          .all() as Array<{ lifeline_key?: string; cnt?: number }>) {
          if (r.lifeline_key) {
            archMap.set(r.lifeline_key, Number(r.cnt ?? 0));
          }
        }
      } catch {
        // table not initialized yet
      }
      try {
        for (const r of db
          .prepare(
            "SELECT lifeline_key, provider, model, reasoning_effort FROM lifeline_models",
          )
          .all() as Array<{
          lifeline_key?: string;
          provider?: string | null;
          model?: string | null;
          reasoning_effort?: string | null;
        }>) {
          if (r.lifeline_key) {
            modelMap.set(r.lifeline_key, {
              provider: r.provider ?? undefined,
              model: r.model ?? undefined,
              effort: r.reasoning_effort ?? undefined,
            });
          }
        }
      } catch {
        try {
          for (const r of db
            .prepare("SELECT lifeline_key, provider, model FROM lifeline_models")
            .all() as Array<{
            lifeline_key?: string;
            provider?: string | null;
            model?: string | null;
          }>) {
            if (r.lifeline_key) {
              modelMap.set(r.lifeline_key, {
                provider: r.provider ?? undefined,
                model: r.model ?? undefined,
              });
            }
          }
        } catch {
          // table not initialized yet
        }
      }
    } catch {
      // ignore unreadable db
    } finally {
      db?.close();
    }
  }

  return Array.from(botMap.values()).map((b) => {
    const dmKey = `dm:${b.id}`;
    const sel = modelMap.get(dmKey);
    const provider = sel?.provider ?? b.provider ?? config.provider ?? "default";
    const model = sel?.model ?? b.model ?? config.model ?? "default";
    const effort =
      sel?.effort ?? b.reasoningEffort ?? config.reasoningEffort ?? "default";
    return {
      id: b.id,
      name: b.name,
      role: b.role ?? "",
      profile: b.profile ?? (mains.includes(b.id) ? "main" : "custom"),
      isMain: mains.includes(b.id),
      private: Boolean(b.private),
      status: "offline",
      partNumber: partMap.get(dmKey) ?? 1,
      archivedParts: archMap.get(dmKey) ?? 0,
      queueLength: 0,
      contextRatio: null,
      effort,
      model: formatProviderModel(provider, model),
    };
  });
}

export function loadOfflineOpenWorks(config: MegrezConfig): Array<{
  id: string;
  callerBotId: string;
  calleeBotId: string;
  status: string;
  goal: string;
  question: string | null;
}> {
  const coordPath = resolveOfflineCoordPath(config);
  if (!existsSync(coordPath)) return [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(coordPath, { readOnly: true });
    const rows = db
      .prepare(
        "SELECT id, caller_bot_id, callee_bot_id, status, goal, question FROM works WHERE status IN ('open', 'waiting_ask') ORDER BY created_at ASC",
      )
      .all() as Array<{
      id: string;
      caller_bot_id: string;
      callee_bot_id: string;
      status: string;
      goal: string;
      question: string | null;
    }>;
    return rows.map((r) => ({
      id: String(r.id),
      callerBotId: String(r.caller_bot_id),
      calleeBotId: String(r.callee_bot_id),
      status: String(r.status),
      goal: String(r.goal),
      question: r.question ? String(r.question) : null,
    }));
  } catch {
    return [];
  } finally {
    db?.close();
  }
}


export function loadOfflineTeams(config: MegrezConfig): TeamSummaryRow[] {
  const bots = loadOfflineBots(config);
  const botById = new Map(bots.map((b) => [b.id, b]));
  const coordFile =
    config.coordinationFile && config.coordinationFile !== "none"
      ? path.resolve(expandHomePath(config.coordinationFile))
      : resolveDefaultCoordinationFile();
  const lifelineDbFile = config.lifelineDbFile
    ? path.resolve(expandHomePath(config.lifelineDbFile))
    : resolveDefaultLifelineDbFile();
  const memDir = config.memoryDir
    ? path.resolve(expandHomePath(config.memoryDir))
    : resolveDefaultMemoryDir();
  const memIndexFile = config.memory?.indexDbFile
    ? path.resolve(expandHomePath(config.memory.indexDbFile))
    : path.join(memDir, "memory-index.sqlite");

  const roomMemCounts = new Map<string, { count: number; topics: Set<string> }>();
  let personalMemCount = 0;
  const personalTopics = new Set<string>();
  if (existsSync(memIndexFile)) {
    try {
      const mdb = new DatabaseSync(memIndexFile, { readOnly: true });
      const rows = mdb
        .prepare("SELECT scope, target_id, topic FROM memory_entries WHERE active = 1")
        .all() as Array<{ scope: string; target_id: string; topic: string }>;
      mdb.close();
      for (const r of rows) {
        if (r.scope === "room" && r.target_id) {
          const canon = canonicalizeRoomId(r.target_id);
          let b = roomMemCounts.get(canon);
          if (!b) {
            b = { count: 0, topics: new Set() };
            roomMemCounts.set(canon, b);
          }
          b.count += 1;
          if (r.topic) b.topics.add(r.topic);
        } else if (r.scope === "team" || r.scope === "user") {
          personalMemCount += 1;
          if (r.topic) personalTopics.add(r.topic);
        }
      }
    } catch {
      // ignore
    }
  }

  const rows: TeamSummaryRow[] = [
    {
      id: "personal",
      name: "Personal Team (Owner DM)",
      kind: "personal",
      platform: "dm",
      channelId: "owner",
      memberCount: 1,
      online: false,
      defaultBotId: bots[0]?.id ?? null,
      defaultBotName: bots[0]?.name ?? null,
      bots: bots.map((b) => b.name),
      lifelines: bots.map((b) => ({
        botId: b.id,
        botName: b.name,
        lifelineKey: `dm:${b.id}`,
        partNumber: b.partNumber,
        archivedParts: b.archivedParts,
        queueLength: 0,
        contextRatio: 0,
        status: "offline",
        model: b.model,
        effort: b.effort ?? "default",
        updatedAtMs: 0,
      })),
      memoryCount: personalMemCount,
      topicCount: personalTopics.size,
      status: "offline",
    },
  ];

  const groupMap = new Map<
    string,
    {
      id: string;
      platform: string;
      channelId: string;
      name: string;
      memberCount: number | null;
      defaultBotId: string | null;
    }
  >();

  if (existsSync(coordFile)) {
    try {
      const cdb = new DatabaseSync(coordFile, { readOnly: true });
      const gRows = cdb
        .prepare(
          "SELECT id, platform, channel_id, name, member_count, default_bot_id FROM team_groups ORDER BY platform ASC, channel_id ASC",
        )
        .all() as Array<{
        id: string;
        platform: string;
        channel_id: string;
        name: string;
        member_count: number | null;
        default_bot_id: string | null;
      }>;
      cdb.close();
      for (const g of gRows) {
        groupMap.set(g.id, {
          id: g.id,
          platform: g.platform,
          channelId: g.channel_id,
          name: g.name,
          memberCount: typeof g.member_count === "number" ? g.member_count : null,
          defaultBotId: g.default_bot_id ?? null,
        });
      }
    } catch {
      // table may not exist yet
    }
  }

  const groupLives = new Map<
    string,
    Array<{
      botId: string;
      lifelineKey: string;
      partNumber: number;
      archivedParts: number;
      updatedAtMs: number;
    }>
  >();
  if (existsSync(lifelineDbFile)) {
    try {
      const ldb = new DatabaseSync(lifelineDbFile, { readOnly: true });
      const lRows = ldb
        .prepare(
          "SELECT lifeline_key, active_part_number, updated_at FROM lifelines WHERE lifeline_key LIKE 'group:%' ORDER BY updated_at DESC",
        )
        .all() as Array<{
        lifeline_key: string;
        active_part_number: number;
        updated_at: number;
      }>;
      const segCounts = new Map<string, number>();
      const sRows = ldb
        .prepare(
          "SELECT lifeline_key, COUNT(*) AS cnt FROM lifeline_segments WHERE lifeline_key LIKE 'group:%' GROUP BY lifeline_key",
        )
        .all() as Array<{ lifeline_key: string; cnt: number }>;
      for (const s of sRows) segCounts.set(s.lifeline_key, Number(s.cnt ?? 0));
      ldb.close();

      for (const l of lRows) {
        const rest = l.lifeline_key.slice("group:".length);
        const parts = rest.split(":");
        if (parts.length < 3) continue;
        const platform = parts[0]!;
        const botId = parts[parts.length - 1]!;
        const channelId = parts.slice(1, -1).join(":");
        const roomId = `${platform}:${channelId}`;
        let list = groupLives.get(roomId);
        if (!list) {
          list = [];
          groupLives.set(roomId, list);
        }
        list.push({
          botId,
          lifelineKey: l.lifeline_key,
          partNumber: Number(l.active_part_number ?? 1),
          archivedParts: segCounts.get(l.lifeline_key) ?? 0,
          updatedAtMs: Number(l.updated_at ?? 0),
        });
        if (!groupMap.has(roomId)) {
          groupMap.set(roomId, {
            id: roomId,
            platform,
            channelId,
            name: channelId,
            memberCount: null,
            defaultBotId: botId,
          });
        }
      }
    } catch {
      // ignore
    }
  }

  for (const roomId of roomMemCounts.keys()) {
    if (!groupMap.has(roomId)) {
      const idx = roomId.indexOf(":");
      groupMap.set(roomId, {
        id: roomId,
        platform: idx > 0 ? roomId.slice(0, idx) : "room",
        channelId: idx > 0 ? roomId.slice(idx + 1) : roomId,
        name: idx > 0 ? roomId.slice(idx + 1) : roomId,
        memberCount: null,
        defaultBotId: null,
      });
    }
  }

  for (const g of Array.from(groupMap.values()).sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    const lives = groupLives.get(g.id) ?? [];
    const defBot = g.defaultBotId ? botById.get(g.defaultBotId) : undefined;
    const botNames = new Set<string>();
    if (defBot) botNames.add(defBot.name);
    else if (g.defaultBotId) botNames.add(g.defaultBotId);
    for (const l of lives) {
      botNames.add(botById.get(l.botId)?.name ?? l.botId);
    }
    const mem = roomMemCounts.get(g.id);
    rows.push({
      id: g.id,
      name: g.name,
      kind: "group",
      platform: g.platform,
      channelId: g.channelId,
      memberCount: g.memberCount,
      online: false,
      defaultBotId: defBot?.id ?? g.defaultBotId,
      defaultBotName: defBot?.name ?? g.defaultBotId,
      bots: Array.from(botNames),
      lifelines: lives.map((l) => {
        const b = botById.get(l.botId);
        return {
          botId: l.botId,
          botName: b?.name ?? l.botId,
          lifelineKey: l.lifelineKey,
          partNumber: l.partNumber,
          archivedParts: l.archivedParts,
          queueLength: 0,
          contextRatio: 0,
          status: "offline",
          model: b?.model ?? "default",
          effort: b?.effort ?? "default",
          updatedAtMs: l.updatedAtMs,
        };
      }),
      memoryCount: mem?.count ?? 0,
      topicCount: mem?.topics.size ?? 0,
      status: "offline",
    });
  }

  return rows;
}


export interface MemorySnapshotView {
  botId?: string;
  botName?: string;
  scopeFilter?: string | null;
  includeAll?: boolean;
  memoryDir: string;
  stats: {
    activeEntries: number;
    topicEntries: number;
    retiredEntries: number;
    versionSeq: number;
  };
  entries: Array<{
    scope: string;
    targetId: string;
    topic: string;
    text: string;
    pinned: boolean;
    untilMs: number | null;
    hitCount: number;
  }>;
  retired?: Array<{
    scope: string;
    targetId: string;
    topic: string;
    text: string;
    reason: string;
  }>;
}

export function loadOfflineMemory(
  config: MegrezConfig,
  opts: {
    botRef?: string;
    roomId?: string;
    scopeFilter?: "team" | "user" | "bot" | "room";
    includeAll?: boolean;
  } = {},
): MemorySnapshotView {
  const { botRef, roomId, scopeFilter, includeAll = false } = opts;
  const memoryDir = config.memoryDir
    ? path.resolve(expandHomePath(config.memoryDir))
    : resolveDefaultMemoryDir();
  const dbPath = config.memory?.indexDbFile
    ? path.resolve(expandHomePath(config.memory.indexDbFile))
    : path.join(memoryDir, "memory-index.sqlite");

  const bots = loadOfflineBots(config);
  const matchedBot = botRef
    ? bots.find(
        (b) =>
          b.id.toLowerCase() === botRef.toLowerCase() ||
          b.name.toLowerCase() === botRef.toLowerCase(),
      )
    : bots[0];

  const empty: MemorySnapshotView = {
    botId: matchedBot?.id ?? "chief",
    botName: matchedBot?.name ?? "Chief",
    scopeFilter: scopeFilter ?? null,
    includeAll,
    memoryDir,
    stats: { activeEntries: 0, topicEntries: 0, retiredEntries: 0, versionSeq: 0 },
    entries: [],
    retired: [],
  };

  if (!existsSync(dbPath)) return empty;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const active = (
      db
        .prepare("SELECT COUNT(*) AS c FROM memory_entries WHERE active = 1")
        .get() as { c?: number }
    )?.c ?? 0;
    const topics = (
      db
        .prepare(
          "SELECT COUNT(*) AS c FROM memory_entries WHERE active = 1 AND topic != ''",
        )
        .get() as { c?: number }
    )?.c ?? 0;
    const retiredCount = (
      db.prepare("SELECT COUNT(*) AS c FROM memory_retired").get() as {
        c?: number;
      }
    )?.c ?? 0;
    const versionSeq = (
      db
        .prepare("SELECT val FROM memory_seq WHERE name = 'version'")
        .get() as { val?: number }
    )?.val ?? 0;

    const now = Date.now();
    let rows: Array<{
      scope: string;
      target_id: string;
      topic: string;
      text: string;
      pinned: number;
      until_ms: number | null;
      hit_count: number;
    }>;

    if (scopeFilter) {
      const clauses = [
        "active = 1",
        "(until_ms IS NULL OR until_ms >= ?)",
        "scope = ?",
      ];
      const params: Array<string | number> = [now, scopeFilter];
      if (scopeFilter === "bot" && botRef && matchedBot) {
        clauses.push("target_id = ?");
        params.push(matchedBot.id);
      } else if (scopeFilter === "room" && roomId) {
        clauses.push("target_id = ?");
        params.push(roomId);
      }
      rows = db
        .prepare(
          `SELECT scope, target_id, topic, text, pinned, until_ms, hit_count
           FROM memory_entries
           WHERE ${clauses.join(" AND ")}
           ORDER BY pinned DESC, target_id ASC, topic ASC, version_seq DESC
           LIMIT 100`,
        )
        .all(...params) as typeof rows;
    } else if (includeAll) {
      rows = db
        .prepare(
          `SELECT scope, target_id, topic, text, pinned, until_ms, hit_count
           FROM memory_entries
           WHERE active = 1 AND (until_ms IS NULL OR until_ms >= ?)
           ORDER BY pinned DESC, scope ASC, topic ASC, version_seq DESC
           LIMIT 100`,
        )
        .all(now) as typeof rows;
    } else {
      rows = db
        .prepare(
          `SELECT scope, target_id, topic, text, pinned, until_ms, hit_count
           FROM memory_entries
           WHERE active = 1
             AND (until_ms IS NULL OR until_ms >= ?)
             AND (scope IN ('team', 'user') OR (scope = 'bot' AND target_id = ?))
           ORDER BY pinned DESC, scope ASC, topic ASC, version_seq DESC
           LIMIT 100`,
        )
        .all(now, matchedBot?.id ?? "chief") as typeof rows;
    }

    return {
      botId: matchedBot?.id ?? "chief",
      botName: matchedBot?.name ?? "Chief",
      scopeFilter: scopeFilter ?? null,
      includeAll,
      memoryDir,
      stats: {
        activeEntries: active,
        topicEntries: topics,
        retiredEntries: retiredCount,
        versionSeq,
      },
      entries: rows.map((r) => ({
        scope: r.scope,
        targetId: r.target_id,
        topic: r.topic,
        text: r.text,
        pinned: r.pinned === 1,
        untilMs: r.until_ms,
        hitCount: r.hit_count,
      })),
    };
  } catch {
    return empty;
  } finally {
    db?.close();
  }
}


export interface HistorySnapshotView {
  botId?: string;
  botName?: string;
  all?: boolean;
  requestedPart?: number | null;
  activePartNumber: number;
  archivedParts: number;
  messages: Array<{
    partNumber: number;
    seq: number;
    ts: number;
    role: string;
    source: string | null;
    content: string;
  }>;
}


export function loadOfflineHistory(
  config: MegrezConfig,
  opts: {
    botRef?: string;
    lifelineKey?: string;
    all?: boolean;
    partNumber?: number;
    limit?: number;
  } = {},
): HistorySnapshotView {
  const bots = loadOfflineBots(config);
  const bot = opts.botRef
    ? bots.find(
        (b) =>
          b.id.toLowerCase() === opts.botRef!.toLowerCase() ||
          b.name.toLowerCase() === opts.botRef!.toLowerCase(),
      )
    : bots[0];
  const botId = bot?.id ?? "chief";
  const botName = bot?.name ?? "Chief";
  const targetKey = opts.lifelineKey ?? `dm:${botId}`;
  let activePart = bot?.partNumber ?? 1;
  let archivedParts = bot?.archivedParts ?? 0;

  const empty: HistorySnapshotView = {
    botId,
    botName,
    all: Boolean(opts.all),
    requestedPart: opts.partNumber ?? null,
    activePartNumber: activePart,
    archivedParts,
    messages: [],
  };

  const lifelinePath = resolveOfflineLifelinePath(config);
  if (!existsSync(lifelinePath)) return empty;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(lifelinePath, { readOnly: true });
    if (opts.lifelineKey) {
      const lRow = db
        .prepare("SELECT active_part_number FROM lifelines WHERE lifeline_key = ?")
        .get(targetKey) as { active_part_number?: number } | undefined;
      activePart = Number(lRow?.active_part_number ?? 1);
      const sRow = db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM lifeline_segments WHERE lifeline_key = ?",
        )
        .get(targetKey) as { cnt?: number } | undefined;
      archivedParts = Number(sRow?.cnt ?? 0);
    }
    const limit = Math.min(Math.max(opts.limit ?? 1000, 1), 5000);
    const targetPart = opts.all ? undefined : (opts.partNumber ?? activePart);
    const clauses = [
      "lifeline_key = ?",
      "(source IS NULL OR source NOT IN ('memory-snapshot', 'memory-delta', 'memory-recall', 'environment_context', 'skill-catalog', 'working-state', 'outbox-context', 'bot-note'))",
      "role IN ('user', 'assistant')",
      "(source IN ('delegation', 'team', 'peer') OR content NOT LIKE '<system-reminder>%')",
      "content NOT LIKE '<environment_context>%'",
    ];
    const params: Array<string | number> = [targetKey];
    if (typeof targetPart === "number") {
      clauses.push("part_number = ?");
      params.push(targetPart);
    }
    const rows = db
      .prepare(
        `SELECT part_number AS partNumber, seq, ts, role, source, content
         FROM chat_messages
         WHERE ${clauses.join(" AND ")}
         ORDER BY part_number DESC, seq DESC
         LIMIT ?`,
      )
      .all(...params, limit) as HistorySnapshotView["messages"];
    return {
      ...empty,
      messages: rows.reverse(),
    };
  } catch {
    return empty;
  } finally {
    db?.close();
  }
}

