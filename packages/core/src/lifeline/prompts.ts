import type { Context } from "cordis";
import type { MaterializedBotBundle } from "../bot-bundle.js";
import type { MegrezBotConfig } from "../config.js";
import { readSoul } from "../identity/soul.js";
import type { EngineTurn } from "./turn.js";
import { sessionToolPolicy } from "./tool-policy.js";

export function botProfile(
  bot: MegrezBotConfig,
  hostId: string,
  tier: string,
  cwd: string,
  extraPromptSection?: string,
) {
  const profileLines = [
    "<bot_profile>",
    `Name: ${bot.name} (address=${bot.id}@${hostId}, tier=${tier}, engine=${bot.engine ?? "mizar"}, cwd=${cwd}${bot.role ? `, role=${bot.role}` : ""})`,
  ];
  const soul = readSoul(bot.id);
  if (soul) profileLines.push("", soul);
  if (extraPromptSection) {
    profileLines.push("", extraPromptSection);
  }
  profileLines.push("</bot_profile>");
  return profileLines.join("\n");
}

function promptIdentity(botId: string, engineId: string, sessionId: string): string {
  return `${engineId}\u0000${botId}\u0000${sessionId}`;
}

function scopedKeyEndsWith(key: string, sessionId: string): boolean {
  return key.endsWith(`\u0000${sessionId}`);
}

function clearScopedMap<T>(map: Map<string, T>, sessionId: string): void {
  for (const key of Array.from(map.keys())) {
    if (scopedKeyEndsWith(key, sessionId)) map.delete(key);
  }
}

export class SessionPrompts {
  private bridge?: Context["mizar"]["client"]["ready"];
  private readonly frozenMemory = new Set<string>();
  private readonly hookSections = new Map<string, Set<string>>();
  private readonly snapshots = new Map<string, {
    profileContent: string;
    chatCtxContent: string | null;
    toolPolicySig: string;
    sections: Map<string, { content: string; order: number }>;
  }>();

  resetMemory(sessionId: string) {
    for (const key of Array.from(this.frozenMemory)) {
      if (scopedKeyEndsWith(key, sessionId)) this.frozenMemory.delete(key);
    }
  }

  clear(sessionId: string) {
    this.resetMemory(sessionId);
    clearScopedMap(this.snapshots, sessionId);
    clearScopedMap(this.hookSections, sessionId);
  }

  async sync(
    ctx: Context,
    turn: EngineTurn,
    bundle: MaterializedBotBundle,
    cwd: string,
  ) {
    const { sessionId, req, hookResult } = turn;
    const identity = promptIdentity(req.bot.id, req.bot.engine ?? "mizar", sessionId);
    const { client } = ctx.mizar;
    if (this.bridge !== client.ready) {
      this.bridge = client.ready;
      this.snapshots.clear();
      this.hookSections.clear();
      this.frozenMemory.clear();
    }
    const prev = this.snapshots.get(identity);
    const tasks: Promise<unknown>[] = [];
    const set = (id: string, order: number, content: string) => {
      tasks.push(client.setPromptSection({ id, order, content, sessionId }));
    };
    const remove = (id: string) => {
      tasks.push(client.removePromptSection({ id, sessionId }).catch(() => undefined));
    };
    const hostId = ctx.federation?.hostId ?? "local";
    const profile = botProfile(req.bot, hostId, bundle.tier, cwd, req.extraPromptSection);
    const profileContent = `${bundle.hookText}\n\n${bundle.skillsIndexText}\n\n${profile}`;
    if (prev?.profileContent !== profileContent) {
      set("megrez-role-hook", 20, bundle.hookText);
      if (bundle.skillsIndexText) set("megrez-tier-skills", 35, bundle.skillsIndexText);
      set("identity", 0, profile);
    }

    if (ctx.megrezMemory && !this.frozenMemory.has(identity)) {
      const memBlock = ctx.megrezMemory.renderFrozenSnapshot(turn.memoryScope);
      tasks.push(client.setPromptSection({ id: "megrez-memory", order: 80, content: memBlock, sessionId })
        .then(() => this.frozenMemory.add(identity)));
    }

    const chatCtxContent = req.isGroup
      ? [
          "<chat_context>",
          `Type: group chat (${req.roomName ?? req.roomId ?? req.channelId})`,
          `Platform: ${req.platform}`,
          "</chat_context>",
        ].join("\n")
      : null;
    if (prev?.chatCtxContent !== chatCtxContent) {
      if (chatCtxContent === null) remove("megrez-chat-context");
      else set("megrez-chat-context", 90, chatCtxContent);
    }
    const sections = new Map<string, { content: string; order: number }>();
    for (const { id, order, content } of [
      ...ctx.agentPrompts.list("mizar").filter((s) => !s.render),
      ...await ctx.agentPrompts.render("mizar", sessionId),
    ]) {
      if (!content) continue;
      sections.set(id, { content, order });
      const previous = prev?.sections.get(id);
      if (previous?.content !== content || previous.order !== order) set(id, order, content);
    }
    for (const id of prev?.sections.keys() ?? []) if (!sections.has(id)) remove(id);
    const nextIds = new Set<string>();
    for (const section of hookResult.promptSections) {
      const id = `megrez-hook-${section.id}`;
      nextIds.add(id);
      set(id, section.order, section.content);
    }
    for (const id of this.hookSections.get(identity) ?? []) {
      if (!nextIds.has(id)) remove(id);
    }
    this.hookSections.set(identity, nextIds);

    const { disable, enable, signature } = sessionToolPolicy(ctx, turn);
    if (prev?.toolPolicySig !== signature) {
      tasks.push(client.setSessionToolPolicy({
        sessionId,
        disable,
        ...(enable.length ? { enable } : {}),
      }));
    }
    await Promise.all(tasks);
    this.snapshots.set(identity, { profileContent, chatCtxContent, toolPolicySig: signature, sections });
  }
}
