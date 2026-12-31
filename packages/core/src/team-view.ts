import type { Context } from "cordis";

import type { MegrezChannelAdapter } from "./config.js";
import { sessionModelStatus } from "./bot-config/models.js";
import { formatProviderModel } from "./team.js";

export interface TeamLifelineSummary {
  botId: string;
  botName: string;
  lifelineKey: string;
  partNumber: number;
  archivedParts: number;
  queueLength: number;
  contextRatio: number;
  status: string;
  model: string;
  effort: string;
  updatedAtMs: number;
}

export interface TeamSummaryRow {
  id: string;
  name: string;
  kind: "personal" | "group";
  platform: string;
  channelId: string;
  memberCount: number | null;
  online: boolean;
  defaultBotId: string | null;
  defaultBotName: string | null;
  bots: string[];
  lifelines: TeamLifelineSummary[];
  memoryCount: number;
  topicCount: number;
  status: string;
}


export async function collectTeams(
  ctx: Context,
  resolveFallbackBot: () => { id: string; name: string; role?: string; provider?: string; model?: string; reasoningEffort?: import("@mizar/sdk").ReasoningEffort },
): Promise<TeamSummaryRow[]> {
    const teamSvc = ctx.team;
    const allBots = teamSvc?.listBots() ?? [resolveFallbackBot()];
    const botById = new Map(allBots.map((b) => [b.id, b]));
    const info = ctx.mizar?.isRunning ? await ctx.mizar.client.info().catch(() => null) : null;

    const buildLifelineSummary = async (
      lifelineKey: string,
      botId: string,
      updatedAtMs = 0,
    ): Promise<TeamLifelineSummary> => {
      const bot = botById.get(botId);
      const life = ctx.lifeline.getLifeline(lifelineKey);
      const pressure = await ctx.lifeline.getContextPressure(lifelineKey);
      const { provider, model, effort } = sessionModelStatus(ctx, lifelineKey, bot, info);
      const busy = ctx.lifeline.isBusy(lifelineKey);
      const qLen = ctx.lifeline.getQueueLength(lifelineKey);
      return {
        botId,
        botName: bot?.name ?? botId,
        lifelineKey,
        partNumber: life?.activePartNumber ?? 1,
        archivedParts: life?.segments.length ?? 0,
        queueLength: qLen,
        contextRatio: pressure?.ratio ?? 0,
        status: busy ? "working" : qLen > 0 ? "queued" : "idle",
        model: formatProviderModel(provider, model),
        effort,
        updatedAtMs,
      };
    };

    // 1. Live-discover groups from active Koishi / Megrez channel adapters & sync to SQLite
    const onlineGroupIds = new Set<string>();
    const liveGroupMeta = new Map<
      string,
      {
        platform: string;
        channelId: string;
        name: string;
        memberCount: number | null;
        defaultBotId: string | null;
      }
    >();

    for (const adapterBot of ctx.bots) {
      if (!adapterBot.isActive) continue;
      const platform = adapterBot.platform || "unknown";
      const channelAdapter = adapterBot as unknown as MegrezChannelAdapter;
      const cfg = (adapterBot.config ?? {}) as {
        defaultBot?: string;
        groupBots?: Record<string, string>;
      };
      const resolveBotId = (ref?: string | null): string | null => {
        if (!ref) return null;
        return teamSvc?.findBotByRef(ref)?.id ?? ref;
      };

      try {
        if (typeof channelAdapter.listChannelGroups === "function") {
          const list = await Promise.race([
            channelAdapter.listChannelGroups(),
            new Promise<never>((_, rej) =>
              setTimeout(() => rej(new Error("timeout")), 4_000),
            ),
          ]);
          for (const g of list ?? []) {
            const gid = String(g.id ?? "").trim();
            if (!gid) continue;
            const id = `${platform}:${gid}`;
            const name = String(g.name || gid);
            const memberCount =
              typeof g.memberCount === "number" ? g.memberCount : null;
            const defaultBotId = resolveBotId(
              g.defaultBotRef ?? cfg.groupBots?.[gid] ?? cfg.defaultBot,
            );
            onlineGroupIds.add(id);
            liveGroupMeta.set(id, {
              platform,
              channelId: gid,
              name,
              memberCount,
              defaultBotId,
            });
            teamSvc?.coordination.upsertTeamGroup({
              id,
              platform,
              channelId: gid,
              name,
              memberCount,
              defaultBotId,
            });
          }
        } else if (typeof adapterBot.getGuildList === "function") {
          const list = await Promise.race([
            adapterBot.getGuildList(),
            new Promise<never>((_, rej) =>
              setTimeout(() => rej(new Error("timeout")), 4_000),
            ),
          ]);
          for (const g of list?.data ?? []) {
            const gid = String(g.id ?? "").trim();
            if (!gid) continue;
            const id = `${platform}:${gid}`;
            const name = String(g.name ?? gid);
            const defaultBotId = resolveBotId(
              cfg.groupBots?.[gid] ?? cfg.defaultBot,
            );
            onlineGroupIds.add(id);
            liveGroupMeta.set(id, {
              platform,
              channelId: gid,
              name,
              memberCount: null,
              defaultBotId,
            });
            teamSvc?.coordination.upsertTeamGroup({
              id,
              platform,
              channelId: gid,
              name,
              memberCount: null,
              defaultBotId,
            });
          }
        }
      } catch {
        // Channel guild lookup timed out or unsupported — fall back to persisted records
      }
    }

    // 2. Count memory entries & topics per scope/room
    const memSnap = ctx.megrezMemory?.inspectMemory({
      includeAll: true,
      limit: 500,
    });
    const allEntries = memSnap?.entries ?? [];
    const roomMemCounts = new Map<string, { count: number; topics: Set<string> }>();
    let personalMemCount = 0;
    const personalTopics = new Set<string>();
    for (const e of allEntries) {
      if (e.scope === "room" && e.targetId) {
        let bucket = roomMemCounts.get(e.targetId);
        if (!bucket) {
          bucket = { count: 0, topics: new Set() };
          roomMemCounts.set(e.targetId, bucket);
        }
        bucket.count += 1;
        if (e.topic) bucket.topics.add(e.topic);
      } else if (e.scope === "team" || e.scope === "user") {
        personalMemCount += 1;
        if (e.topic) personalTopics.add(e.topic);
      }
    }

    // 3. Build Personal Team row (Owner 1:1 DM team)
    const personalLifelines = await Promise.all(
      allBots.map((b) => buildLifelineSummary(`dm:${b.id}`, b.id, 0)),
    );
    const personalStatus = personalLifelines.some((l) => l.status === "working")
      ? "working"
      : "online";
    const rows: TeamSummaryRow[] = [
      {
        id: "personal",
        name: "Personal Team (Owner DM)",
        kind: "personal",
        platform: "dm",
        channelId: "owner",
        memberCount: 1,
        online: true,
        defaultBotId: teamSvc?.getDefaultBot().id ?? allBots[0]?.id ?? null,
        defaultBotName: teamSvc?.getDefaultBot().name ?? allBots[0]?.name ?? null,
        bots: allBots.map((b) => b.name),
        lifelines: personalLifelines,
        memoryCount: personalMemCount,
        topicCount: personalTopics.size,
        status: personalStatus,
      },
    ];

    // 4. Collect all group teams (live + persisted + group lifelines + room memories)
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

    for (const g of teamSvc?.coordination.listTeamGroups() ?? []) {
      groupMap.set(g.id, {
        id: g.id,
        platform: g.platform,
        channelId: g.channelId,
        name: g.name,
        memberCount: g.memberCount,
        defaultBotId: g.defaultBotId,
      });
    }
    for (const [id, meta] of liveGroupMeta) {
      groupMap.set(id, { id, ...meta });
    }
    for (const r of teamSvc?.listRooms() ?? []) {
      if (r.kind !== "group") continue;
      if (!groupMap.has(r.id)) {
        const idx = r.id.indexOf(":");
        groupMap.set(r.id, {
          id: r.id,
          platform: idx > 0 ? r.id.slice(0, idx) : "room",
          channelId: idx > 0 ? r.id.slice(idx + 1) : r.id,
          name: r.name,
          memberCount: null,
          defaultBotId: r.bots[0] ?? null,
        });
      }
    }

    // Group lifelines: `group:<platform>:<channelId>:<botId>`
    const groupLifelinesByRoom = new Map<
      string,
      Array<{ botId: string; lifelineKey: string; updatedAtMs: number }>
    >();
    for (const l of ctx.lifeline.listLifelines("group:")) {
      const rest = l.lifelineKey.slice("group:".length);
      const parts = rest.split(":");
      if (parts.length < 3) continue;
      const platform = parts[0]!;
      const botId = parts[parts.length - 1]!;
      const channelId = parts.slice(1, -1).join(":");
      const roomId = `${platform}:${channelId}`;
      let list = groupLifelinesByRoom.get(roomId);
      if (!list) {
        list = [];
        groupLifelinesByRoom.set(roomId, list);
      }
      list.push({ botId, lifelineKey: l.lifelineKey, updatedAtMs: l.updatedAtMs });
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

    // Room memory scopes on disk even before a lifeline exists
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

    const sortedGroups = Array.from(groupMap.values()).sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    for (const g of sortedGroups) {
      const rawLives = groupLifelinesByRoom.get(g.id) ?? [];
      const lifelines = await Promise.all(
        rawLives.map((item) =>
          buildLifelineSummary(item.lifelineKey, item.botId, item.updatedAtMs),
        ),
      );
      const defaultBot = g.defaultBotId
        ? teamSvc?.findBotByRef(g.defaultBotId) ?? botById.get(g.defaultBotId)
        : undefined;
      const botNameSet = new Set<string>();
      if (defaultBot) botNameSet.add(defaultBot.name);
      else if (g.defaultBotId) botNameSet.add(g.defaultBotId);
      for (const l of lifelines) botNameSet.add(l.botName);

      const mem = roomMemCounts.get(g.id);
      const isOnline = onlineGroupIds.has(g.id);
      const status = lifelines.some((l) => l.status === "working")
        ? "working"
        : isOnline
          ? "online"
          : lifelines.length > 0
            ? "idle"
            : "offline";

      rows.push({
        id: g.id,
        name: g.name,
        kind: "group",
        platform: g.platform,
        channelId: g.channelId,
        memberCount: g.memberCount,
        online: isOnline,
        defaultBotId: defaultBot?.id ?? g.defaultBotId,
        defaultBotName: defaultBot?.name ?? g.defaultBotId,
        bots: Array.from(botNameSet),
        lifelines,
        memoryCount: mem?.count ?? 0,
        topicCount: mem?.topics.size ?? 0,
        status,
      });
    }

    return rows;
  }
