import { randomUUID } from "node:crypto";

import type { Context } from "cordis";

import type { BotDetailedStatus } from "./bot-status.js";
import type { BotCapabilityProfile, MegrezBotConfig } from "./config.js";
import type { CoordinationStore, DelegatedWorkRecord } from "./coordination.js";
import { wrapSystemReminder } from "./delegation.js";
import { formatProviderModel, normalizeProviderModel } from "./team.js";

const VALID_BOT_PROFILES = new Set<BotCapabilityProfile>([
  "main",
  "channel-assistant",
  "qq-assistant",
  "developer",
  "custom",
]);

function optionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "null" || trimmed === "undefined") return undefined;
  return trimmed;
}

function parseBotProfile(raw: unknown): BotCapabilityProfile | undefined {
  const s = optionalTrimmed(raw)?.toLowerCase();
  if (!s) return undefined;
  return VALID_BOT_PROFILES.has(s as BotCapabilityProfile)
    ? (s as BotCapabilityProfile)
    : undefined;
}

export interface TeamToolsHost {
  readonly ctx: Context;
  readonly bots: Map<string, MegrezBotConfig>;
  readonly coordination: CoordinationStore;
  readonly activeDelegatedWorkByBot: Map<string, string>;
  readonly defaultBotId: string;
  isMainBot(botId?: string): boolean;
  getPrimaryMainBotId(): string;
  findBotByRef(ref: string): MegrezBotConfig | undefined;
  getBotLiveStatus(botId: string): BotDetailedStatus;
  getExtraPromptForBot(botId: string): string | undefined;
  getDisabledToolsForBot(botId: string): string[];
  consumePendingNotesForBot(botId: string): Array<{ source: string; text: string }>;
  validateWorkspaceCwd(rawCwd?: unknown): string | undefined;
  slugifyBotId(name: string): string;
  dispatchDelegatedWork(work: DelegatedWorkRecord, promptText: string): void;
  deliverToCaller(opts: {
    work: DelegatedWorkRecord;
    fromBotId: string;
    fromBotName: string;
    input: string;
    steerIfBusy?: boolean;
  }): Promise<"steered" | "turn" | "skipped">;
  trackWorkInboxMessage(
    workId: string,
    lifelineKey: string,
    messageId: string,
  ): void;
  retractWorkInboxMessages(workId: string): Promise<number>;
}

export async function registerTeamTools(host: TeamToolsHost): Promise<void> {
    const tools = host.ctx.agentTools;

    await tools.registerTool<Record<string, never>>(
      {
        name: "list_bots",
        capability: "team-collab",
        description:
          "List all Bots on the team (Main Bots, roles, models, live statuses, and open delegated works). Private Bots are redacted.",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: true, idempotentHint: true },
        promptSnippet: "List team Bots, live statuses, and open delegated works.",
        parameters: { type: "object", properties: {} },
        execute: async (_args, tctx) => {
          const actorId = tctx.botId ?? host.defaultBotId;
          const primaryMain = host.getPrimaryMainBotId();
          const lines: string[] = ["## Team Bots"];
          for (const b of host.bots.values()) {
            if (b.private && b.id !== actorId) {
              lines.push(`- ${b.name} (Private Bot — isolated)`);
              continue;
            }
            const tags: string[] = [];
            if (b.id === primaryMain) tags.push("Primary Main Bot");
            else if (host.isMainBot(b.id)) tags.push("Main Bot");
            if (b.id === actorId) tags.push("you");
            if (b.private) tags.push("Private");
            const status = host.getBotLiveStatus(b.id);
            const openCount = host.coordination.listOpenWorksForBot(b.id).length;
            const meta = [
              `id=${b.id}`,
              ...(b.uuid ? [`uuid=${b.uuid}`] : []),
              ...(b.role ? [`role="${b.role}"`] : []),
              ...(b.profile ? [`profile=${b.profile}`] : []),
              `status=${status}`,
              ...(openCount > 0 ? [`openWorks=${openCount}`] : []),
              ...(b.model ? [`model=${formatProviderModel(b.provider, b.model)}`] : []),
              ...(b.cwd ? [`cwd=${b.cwd}`] : []),
            ];
            lines.push(
              `- ${b.name}${tags.length ? ` [${tags.join(", ")}]` : ""} (${meta.join(", ")})`,
            );
          }
          const mine = host.coordination
            .listAllOpenWorks()
            .filter((w) => w.callerBotId === actorId || w.calleeBotId === actorId);
          if (mine.length > 0) {
            lines.push("", "## Open Delegated Works");
            for (const w of mine) {
              const caller = host.bots.get(w.callerBotId)?.name ?? w.callerBotId;
              const callee = host.bots.get(w.calleeBotId)?.name ?? w.calleeBotId;
              const q =
                w.status === "waiting_ask" && w.question
                  ? ` — WAITING FOR ANSWER: "${w.question}"`
                  : "";
              lines.push(
                `- [${w.id}] ${caller} -> ${callee} (${w.status}): ${w.goal.slice(0, 140)}${q}`,
              );
            }
          }
          return { text: lines.join("\n") };
        },
      },
      host.ctx,
    );

    await tools.registerTool<{
      name: string;
      role: string;
      instructions: string;
      personality?: string;
      profile?: string;
      model?: string;
      provider?: string;
      cwd?: string;
    }>(
      {
        name: "create_bot",
        capability: "team-admin",
        description:
          "Create a new specialist Bot on the team (Main Bot only).",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: false },
        promptSnippet: "Create a new specialist Bot on the team (Main Bot only).",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string" },
            role: { type: "string" },
            instructions: { type: "string" },
            personality: { type: "string" },
            profile: {
              type: "string",
              enum: ["channel-assistant", "qq-assistant", "developer", "custom"],
              description: "Capability profile (e.g. 'developer', 'channel-assistant', 'custom').",
            },
            model: { type: "string" },
            provider: { type: "string" },
            cwd: { type: "string" },
          },
          required: ["name", "role", "instructions"],
        },
        execute: async (args, tctx) => {
          const actorId = tctx.botId ?? host.defaultBotId;
          if (!host.isMainBot(actorId)) {
            return {
              text: "Only a Main Bot can create new Bots.",
              isError: true,
            };
          }
          try {
            const name = String(args.name ?? "").trim();
            const role = String(args.role ?? "").trim().slice(0, 24);
            const instructions = String(args.instructions ?? "").trim();
            if (!name || !role || !instructions) {
              return {
                text: "name, role, and instructions are required.",
                isError: true,
              };
            }
            const existing = host.findBotByRef(name);
            if (existing) {
              return {
                text: `Bot "${existing.name}" (id=${existing.id}) already exists.`,
                isError: true,
              };
            }
            const creator = host.bots.get(actorId);
            const cwd = host.validateWorkspaceCwd(args.cwd);
            const id = host.slugifyBotId(name);
            const personality = optionalTrimmed(args.personality);
            const profile = parseBotProfile(args.profile);
            const { provider, model } = normalizeProviderModel(
              optionalTrimmed(args.provider) ?? creator?.provider,
              optionalTrimmed(args.model) ?? creator?.model,
            );
            const created: MegrezBotConfig = {
              id,
              uuid: randomUUID(),
              name,
              role,
              ...(profile ? { profile } : {}),
              identity: instructions,
              ...(personality ? { personality } : {}),
              provider,
              model,
              ...(cwd ? { cwd } : {}),
              restrictToWorkspace: true,
            };
            host.bots.set(id, created);
            host.coordination.upsertPersistedBot(
              id,
              created as unknown as Record<string, unknown>,
            );
            return {
              text: `Created Bot "${created.name}" (id=${created.id}, uuid=${created.uuid}, role="${created.role}").`,
            };
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        },
      },
      host.ctx,
    );

    await tools.registerTool<{
      target?: string;
      name?: string;
      role?: string;
      instructions?: string;
      personality?: string;
      profile?: string;
      model?: string;
      provider?: string;
      cwd?: string;
    }>(
      {
        name: "update_bot",
        capability: "team-admin",
        description:
          "Update a non-private Bot's profile, instructions, capability profile, or model (Main Bot only).",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: false, idempotentHint: true },
        promptSnippet: "Update a non-private Bot's profile (Main Bot only).",
        parameters: {
          type: "object",
          properties: {
            target: { type: "string" },
            name: { type: "string" },
            role: { type: "string" },
            instructions: { type: "string" },
            personality: { type: "string" },
            profile: {
              type: "string",
              enum: ["main", "channel-assistant", "qq-assistant", "developer", "custom"],
            },
            model: { type: "string" },
            provider: { type: "string" },
            cwd: { type: "string" },
          },
        },
        execute: async (args, tctx) => {
          const actorId = tctx.botId ?? host.defaultBotId;
          if (!host.isMainBot(actorId)) {
            return {
              text: "Only a Main Bot can update Bot profiles.",
              isError: true,
            };
          }
          const targetRef = optionalTrimmed(args.target);
          const target = targetRef
            ? host.findBotByRef(targetRef)
            : host.bots.get(actorId);
          if (!target) {
            return { text: `Bot "${targetRef ?? actorId}" not found.`, isError: true };
          }
          if (target.id !== actorId) {
            if (!host.isMainBot(actorId)) {
              return {
                text: "Ordinary Bots may only update their own profile.",
                isError: true,
              };
            }
            if (target.private) {
              return {
                text: `"${target.name}" is a Private Bot and cannot be modified by other Bots.`,
                isError: true,
              };
            }
          }
          try {
            const nextCwd =
              args.cwd !== undefined && args.cwd !== null
                ? host.validateWorkspaceCwd(args.cwd)
                : target.cwd;
            const nextName = optionalTrimmed(args.name);
            const nextRole = optionalTrimmed(args.role);
            const nextInstructions = optionalTrimmed(args.instructions);
            const nextPersonality = optionalTrimmed(args.personality);
            const nextProfile = parseBotProfile(args.profile);
            const { provider: nextProvider, model: nextModel } =
              normalizeProviderModel(
                optionalTrimmed(args.provider) ?? target.provider,
                optionalTrimmed(args.model) ?? target.model,
              );
            const updated: MegrezBotConfig = {
              ...target,
              uuid: target.uuid?.trim() || randomUUID(),
              ...(nextName ? { name: nextName } : {}),
              ...(nextRole ? { role: nextRole.slice(0, 24) } : {}),
              ...(nextProfile ? { profile: nextProfile } : {}),
              ...(nextInstructions ? { identity: nextInstructions } : {}),
              ...(nextPersonality ? { personality: nextPersonality } : {}),
              provider: nextProvider,
              model: nextModel,
              ...(nextCwd ? { cwd: nextCwd } : {}),
            };
            host.bots.set(updated.id, updated);
            host.coordination.upsertPersistedBot(
              updated.id,
              updated as unknown as Record<string, unknown>,
            );
            return { text: `Updated Bot "${updated.name}" (id=${updated.id}).` };
          } catch (err) {
            return {
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            };
          }
        },
      },
      host.ctx,
    );

    await tools.registerTool<{
      to: string;
      goal: string;
      deliver_to?: "me" | "user";
    }>(
      {
        name: "delegate_work",
        capability: "team-collab",
        description:
          "Delegate tracked async work to another non-private Bot. Goal must be self-contained (objective, paths/context, constraints, expected output). Results arrive automatically.",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: false },
        promptSnippet: "Delegate tracked async work (self-contained goal) to another Bot.",
        parameters: {
          type: "object",
          properties: {
            to: { type: "string", description: "Target Bot name or ID." },
            goal: {
              type: "string",
              description: "Self-contained task goal, relevant context/paths, constraints, and expected output format.",
            },
            deliver_to: {
              type: "string",
              enum: ["me", "user"],
              description: "'me' (default) returns result to you; 'user' sends worker reply straight to the originating group chat.",
            },
          },
          required: ["to", "goal"],
        },
        execute: async (args, tctx) => {
          const callerId = tctx.botId ?? host.defaultBotId;
          const callerLifelineKey = tctx.lifelineKey ?? `dm:${callerId}`;
          const target = host.findBotByRef(String(args.to ?? ""));
          if (!target) {
            return { text: `Bot "${args.to}" not found.`, isError: true };
          }
          if (target.id === callerId) {
            return { text: "Cannot delegate work to yourself.", isError: true };
          }
          if (target.private) {
            return {
              text: `"${target.name}" is a Private Bot and cannot receive delegated work.`,
              isError: true,
            };
          }
          const goal = String(args.goal ?? "").trim();
          if (!goal) return { text: "Delegation goal cannot be empty.", isError: true };
          const deliverTo = args.deliver_to === "user" ? "user" : "me";
          if (deliverTo === "me" && host.coordination.wouldCreateCycle(callerId, target.id)) {
            return {
              text: `Cannot delegate work from "${callerId}" to "${target.id}": would create a delegation cycle.`,
              isError: true,
            };
          }

          const work = host.coordination.createWork({
            batchId: randomUUID(),
            callerBotId: callerId,
            calleeBotId: target.id,
            callerLifelineKey,
            goal,
            deliverTo,
          });
          const callerName = host.bots.get(callerId)?.name ?? callerId;
          host.dispatchDelegatedWork(
            work,
            `[Delegated Work ${work.id} from ${callerName}]\n\n${goal}`,
          );
          return {
            text: `Delegated work ${work.id} to ${target.name} (deliver_to=${work.deliverTo}). Results will arrive automatically.`,
          };
        },
      },
      host.ctx,
    );

    await tools.registerTool<{ question: string; work_id?: string }>(
      {
        name: "ask_back",
        capability: "team-collab",
        description:
          "Pause current delegated work and ask the caller Bot a blocking clarifying question (yields turn until answered).",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: false },
        promptSnippet: "Ask delegating Bot a blocking question and yield turn.",
        parameters: {
          type: "object",
          properties: {
            question: { type: "string" },
            work_id: { type: "string" },
          },
          required: ["question"],
        },
        execute: async (args, tctx) => {
          const workerId = tctx.botId ?? host.defaultBotId;
          const workId =
            args.work_id?.trim() ||
            tctx.delegatedWorkId ||
            host.activeDelegatedWorkByBot.get(workerId) ||
            host.coordination
              .listOpenWorksForBot(workerId)
              .find((w) => w.calleeBotId === workerId && w.status === "open")?.id;
          if (!workId) {
            return { text: "No active delegated work to ask back on.", isError: true };
          }
          const res = host.coordination.markWaitingAsk(
            workId,
            String(args.question ?? "").trim(),
          );
          if (!res.ok) return { text: res.error, isError: true };

          // Notify caller Bot asynchronously (live inbox steer when busy in DM, otherwise sendTurn with origin route)
          const workerName = host.bots.get(workerId)?.name ?? workerId;
          void host
            .deliverToCaller({
              work: res.work,
              fromBotId: workerId,
              fromBotName: workerName,
              input: `[Ask-Back on Work ${res.work.id} from ${workerName}]: ${res.work.question}\n\nReply via answer_work(work_id="${res.work.id}", answer="...") to resume.`,
              steerIfBusy: true,
            })
            .catch(() => undefined);

          return {
            text: `Asked caller about work ${res.work.id} (round ${res.work.askCount}/2). Yielding turn until answered.`,
            yieldTurn: true,
          };
        },
      },
      host.ctx,
    );

    await tools.registerTool<{ work_id: string; answer: string }>(
      {
        name: "answer_work",
        capability: "team-collab",
        description:
          "Answer a worker Bot's ask_back() question so it resumes execution.",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: false },
        promptSnippet: "Answer a worker Bot's ask_back question.",
        parameters: {
          type: "object",
          properties: {
            work_id: { type: "string" },
            answer: { type: "string" },
          },
          required: ["work_id", "answer"],
        },
        execute: async (args, tctx) => {
          const callerId = tctx.botId ?? host.defaultBotId;
          const workId = String(args.work_id ?? "").trim();
          const answer = String(args.answer ?? "").trim();
          const work = host.coordination.getWork(workId);
          if (!work) return { text: `Work ${workId} not found.`, isError: true };
          if (work.callerBotId !== callerId && !host.isMainBot(callerId)) {
            return {
              text: "Only the caller or a Main Bot may answer this work.",
              isError: true,
            };
          }
          const res = host.coordination.answerAsk(workId, answer);
          if (!res.ok) return { text: res.error, isError: true };
          const callerName = host.bots.get(callerId)?.name ?? callerId;
          host.dispatchDelegatedWork(
            res.work,
            `[Answer from ${callerName} for Work ${res.work.id}]: ${answer}\n\nContinue and complete Work ${res.work.id}.`,
          );
          return { text: `Sent answer for work ${res.work.id}; worker resumed.` };
        },
      },
      host.ctx,
    );

    await tools.registerTool<{ work_id: string; reason?: string }>(
      {
        name: "cancel_work",
        capability: "team-collab",
        description:
          "Cancel an open or waiting delegated work item, retract any pending inbox steers tied to it, and interrupt the worker if it is actively running that work.",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: false, destructiveHint: true },
        promptSnippet: "Cancel delegated work, retract inbox steers, and stop active worker if running it.",
        parameters: {
          type: "object",
          properties: {
            work_id: { type: "string" },
            reason: { type: "string" },
          },
          required: ["work_id"],
        },
        execute: async (args, tctx) => {
          const actorId = tctx.botId ?? host.defaultBotId;
          const workId = String(args.work_id ?? "").trim();
          const work = host.coordination.getWork(workId);
          if (!work) return { text: `Work ${workId} not found.`, isError: true };
          if (work.callerBotId !== actorId && !host.isMainBot(actorId)) {
            return { text: "Not authorized to cancel this work.", isError: true };
          }
          const settled = host.coordination.settleWork(
            workId,
            "cancelled",
            args.reason,
          );
          if (!settled.settled) {
            return { text: `Work ${workId} is already settled.`, isError: true };
          }
          const retracted = await host.retractWorkInboxMessages(workId);
          let stopped = false;
          if (host.activeDelegatedWorkByBot.get(work.calleeBotId) === workId) {
            const stopRes = await host.ctx.lifeline
              .stopTurn(`dm:${work.calleeBotId}`)
              .catch(() => ({ cancelled: false, clearedQueue: 0 }));
            stopped = stopRes.cancelled;
          }
          const reasonTag = args.reason?.trim() ? ` (${args.reason.trim()})` : "";
          host.coordination.addNote(
            work.calleeBotId,
            actorId,
            `Delegated work ${workId} was cancelled${reasonTag}.`,
          );
          const extras: string[] = [];
          if (stopped) extras.push("stopped active run");
          if (retracted > 0) extras.push(`retracted ${retracted} inbox message(s)`);
          return {
            text: `Cancelled work ${workId}${extras.length ? ` (${extras.join(", ")})` : ""}.`,
          };
        },
      },
      host.ctx,
    );

    await tools.registerTool<{
      to: string;
      note: string;
      mode?: "silent" | "steer" | "wake";
    }>(
      {
        name: "note_bot",
        capability: "team-collab",
        description:
          "Send a lightweight one-way message to another non-private Bot: mode='silent' (default, zero-wake FYI for next turn), 'steer' (live mid-turn inbox injection if working; silent if idle), or 'wake' (steer if working; wake directly if idle).",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: false },
        promptSnippet: "Send a one-way note/steer/ping to another Bot.",
        parameters: {
          type: "object",
          properties: {
            to: { type: "string", description: "Target Bot name or ID." },
            note: { type: "string", description: "Concise message or FYI update." },
            mode: {
              type: "string",
              enum: ["silent", "steer", "wake"],
              description: "Delivery mode (default 'silent').",
            },
          },
          required: ["to", "note"],
        },
        execute: async (args, tctx) => {
          const fromId = tctx.botId ?? host.defaultBotId;
          const fromName = host.bots.get(fromId)?.name ?? fromId;
          const target = host.findBotByRef(String(args.to ?? ""));
          if (!target) return { text: `Bot "${args.to}" not found.`, isError: true };
          if (target.private) {
            return { text: `Cannot note Private Bot "${target.name}".`, isError: true };
          }
          const noteText = String(args.note ?? "").trim();
          if (!noteText) {
            return { text: "Note content cannot be empty.", isError: true };
          }
          const mode =
            args.mode === "steer" || args.mode === "wake" ? args.mode : "silent";
          const dmKey = `dm:${target.id}`;

          if (
            (mode === "steer" || mode === "wake") &&
            host.ctx.lifeline.isBusy(dmKey)
          ) {
            const steerRes = await host.ctx.lifeline
              .steer(
                dmKey,
                wrapSystemReminder(`[Live Steer from ${fromName}]: ${noteText}`),
                {
                  platform: "team",
                  origin: "peer",
                  kind: "system-reminder",
                  source: "team",
                  fromBotId: fromId,
                },
              )
              .catch(() => ({ accepted: false, messageId: undefined }));
            if (steerRes.accepted) {
              const activeWorkId = host.activeDelegatedWorkByBot.get(target.id);
              if (activeWorkId && steerRes.messageId) {
                host.trackWorkInboxMessage(activeWorkId, dmKey, steerRes.messageId);
              }
              return {
                text: `Steered message live into ${target.name}'s active turn${steerRes.messageId ? ` (#${steerRes.messageId.slice(0, 8)})` : ""}.`,
              };
            }
          }

          if (mode === "wake") {
            void host.ctx.lifeline
              .sendTurn({
                lifelineKey: dmKey,
                bot: target,
                isMainBot: host.isMainBot(target.id),
                isGroup: false,
                platform: "team",
                channelId: dmKey,
                userId: fromId,
                userName: fromName,
                isOwner: true,
                triggerSource: "peer",
                injectAsSystemReminder: true,
                systemReminderSource: "team",
                input: `[Team Ping from ${fromName}]: ${noteText}`,
                extraPromptSection: host.getExtraPromptForBot(target.id),
                disabledTools: host.getDisabledToolsForBot(target.id),
                preTurnNotices: host.consumePendingNotesForBot(target.id),
              })
              .catch(() => undefined);
            return {
              text: `Woke ${target.name} with message.`,
            };
          }

          host.coordination.addNote(target.id, fromId, noteText);
          return {
            text:
              mode === "steer"
                ? `${target.name} is idle; left silent note instead (delivered on next waking turn).`
                : `Left silent note for ${target.name} (delivered on next waking turn).`,
          };
        },
      },
      host.ctx,
    );

    await tools.registerTool<{ bot: string; reason: string }>(
      {
        name: "stop_bot",
        capability: "team-admin",
        description:
          "Emergency-stop a running non-private Bot, clear its queued turns, and cancel open works (Main Bot only).",
        exposure: "direct",
        defaultActive: false,
        annotations: { readOnlyHint: false, destructiveHint: true },
        promptSnippet: "Emergency-stop a running Bot (Main Bot only).",
        parameters: {
          type: "object",
          properties: {
            bot: { type: "string" },
            reason: { type: "string" },
          },
          required: ["bot", "reason"],
        },
        execute: async (args, tctx) => {
          const actorId = tctx.botId ?? host.defaultBotId;
          if (!host.isMainBot(actorId)) {
            return { text: "Only a Main Bot can stop another Bot.", isError: true };
          }
          const target = host.findBotByRef(String(args.bot ?? ""));
          if (!target) return { text: `Bot "${args.bot}" not found.`, isError: true };
          if (target.private) {
            return { text: `Cannot stop Private Bot "${target.name}".`, isError: true };
          }
          const stopRes = await host.ctx.lifeline.stopTurn(`dm:${target.id}`, {
            clearQueue: true,
          });
          const openForBot = host.coordination.listOpenWorksForBot(target.id);
          let cancelledWorks = 0;
          let retractedMsgs = 0;
          for (const w of openForBot) {
            if (host.coordination.settleWork(w.id, "cancelled", args.reason).settled) {
              cancelledWorks++;
              retractedMsgs += await host.retractWorkInboxMessages(w.id);
            }
          }
          host.coordination.addNote(
            target.id,
            actorId,
            `Stopped by Main Bot: ${args.reason}`,
          );
          return {
            text: `Stopped "${target.name}" (interrupted=${stopRes.cancelled}, clearedQueue=${stopRes.clearedQueue}, cancelledWorks=${cancelledWorks}, retractedInbox=${retractedMsgs}).`,
          };
        },
      },
      host.ctx,
    );
}
