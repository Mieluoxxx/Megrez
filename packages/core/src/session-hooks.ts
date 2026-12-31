import type { MegrezBotConfig } from "./config.js";
import type { LifelineTurnResult } from "./lifeline.js";

export type LifelineTriggerSource =
  | "user"
  | "schedule"
  | "peer"
  | "room"
  | "system"
  | "verify";

export interface LifelineSessionHookContext {
  sessionId: string;
  lifelineKey: string;
  bot: MegrezBotConfig;
  hostId: string;
  isMainBot?: boolean;
  isGroup: boolean;
  platform: string;
  channelId: string;
  userId?: string;
  isOwner?: boolean;
}

export interface LifelineTurnHookContext extends LifelineSessionHookContext {
  input: string;
  triggerSource: LifelineTriggerSource;
  scheduleId?: string;
  scheduleRunId?: number;
  delegationDepth?: number;
  verifyMode?: boolean;
  resume?: boolean;
}

export interface LifelineHandoffHookContext {
  lifelineKey: string;
  bot: MegrezBotConfig;
  hostId: string;
  fromPart: number;
  toPart: number;
  reason: string;
}

export interface LifelineHookPromptSection {
  id: string;
  order: number;
  content: string;
}

export interface LifelineHookNotice {
  source: string;
  text: string;
}

export interface LifelineHookInjection {
  /** Dynamic prompt sections applied for this turn (Mizar setPromptSection; Agy prepended to notices). */
  promptSections?: readonly LifelineHookPromptSection[];
  /** Zero-wake notices delivered right before this turn runs. */
  preTurnNotices?: readonly LifelineHookNotice[];
  /** Optional input transform (e.g. wrapping a scheduled brief in `<routine-run>`). */
  transformInput?: (input: string) => string;
  /** Extra tools to disable or enable for this turn. */
  extraDisabledTools?: readonly string[];
  extraEnabledTools?: readonly string[];
}

export interface LifelineAfterTurnHookContext extends LifelineTurnHookContext {
  result: LifelineTurnResult;
  durationMs: number;
}

/**
 * Composable product-level Session Hook contract (inspired by Eta's SessionHooks).
 * Features (ScheduleService, Koishi channel plugins, custom monitors) register
 * independent hooks on `ctx.lifeline.registerSessionHook(scopeCtx, hook)` without
 * coupling LifelineService to every subsystem.
 */
export interface LifelineSessionHook {
  id: string;
  /** Fired when a bot session is first attached/configured in this gateway process. */
  onSessionAttach?: (ctx: LifelineSessionHookContext) => void | Promise<void>;
  /** Fired right before executing a turn on either Mizar or Agy. */
  beforeTurn?: (
    ctx: LifelineTurnHookContext,
  ) =>
    | LifelineHookInjection
    | null
    | undefined
    | Promise<LifelineHookInjection | null | undefined>;
  /** Fired after a turn settles (success, error, or cancellation). */
  afterTurn?: (ctx: LifelineAfterTurnHookContext) => void | Promise<void>;
  /** Fired right before creating Part N+1 handoff package; returned blocks are appended to the handoff header. */
  beforeHandoff?: (
    ctx: LifelineHandoffHookContext,
  ) => string | null | undefined | Promise<string | null | undefined>;
}

export interface CombinedSessionHookResult {
  promptSections: LifelineHookPromptSection[];
  preTurnNotices: LifelineHookNotice[];
  input: string;
  extraDisabledTools: string[];
  extraEnabledTools: string[];
}

export interface CombinedSessionHooks {
  onSessionAttach(ctx: LifelineSessionHookContext): Promise<void>;
  beforeTurn(ctx: LifelineTurnHookContext): Promise<CombinedSessionHookResult>;
  afterTurn(ctx: LifelineAfterTurnHookContext): Promise<void>;
  beforeHandoff(ctx: LifelineHandoffHookContext): Promise<string[]>;
}

/**
 * Combines a list of feature SessionHooks in registration order.
 * Individual hook failures are isolated so one faulty plugin hook never aborts a bot turn.
 */
export function combineSessionHooks(
  parts: readonly LifelineSessionHook[],
  onError?: (
    hookId: string,
    phase: "onSessionAttach" | "beforeTurn" | "afterTurn" | "beforeHandoff",
    err: unknown,
  ) => void,
): CombinedSessionHooks {
  return {
    async onSessionAttach(ctx) {
      for (const hook of parts) {
        if (!hook.onSessionAttach) continue;
        try {
          await hook.onSessionAttach(ctx);
        } catch (err) {
          onError?.(hook.id, "onSessionAttach", err);
        }
      }
    },

    async beforeTurn(ctx) {
      const promptSections: LifelineHookPromptSection[] = [];
      const preTurnNotices: LifelineHookNotice[] = [];
      const extraDisabledTools: string[] = [];
      const extraEnabledTools: string[] = [];
      let currentInput = ctx.input;

      for (const hook of parts) {
        if (!hook.beforeTurn) continue;
        try {
          const out = await hook.beforeTurn({ ...ctx, input: currentInput });
          if (!out) continue;
          if (out.promptSections?.length) {
            promptSections.push(...out.promptSections);
          }
          if (out.preTurnNotices?.length) {
            preTurnNotices.push(...out.preTurnNotices);
          }
          if (out.extraDisabledTools?.length) {
            extraDisabledTools.push(...out.extraDisabledTools);
          }
          if (out.extraEnabledTools?.length) {
            extraEnabledTools.push(...out.extraEnabledTools);
          }
          if (out.transformInput) {
            currentInput = out.transformInput(currentInput);
          }
        } catch (err) {
          onError?.(hook.id, "beforeTurn", err);
        }
      }

      return {
        promptSections,
        preTurnNotices,
        input: currentInput,
        extraDisabledTools,
        extraEnabledTools,
      };
    },

    async afterTurn(ctx) {
      for (const hook of parts) {
        if (!hook.afterTurn) continue;
        try {
          await hook.afterTurn(ctx);
        } catch (err) {
          onError?.(hook.id, "afterTurn", err);
        }
      }
    },

    async beforeHandoff(ctx) {
      const blocks: string[] = [];
      for (const hook of parts) {
        if (!hook.beforeHandoff) continue;
        try {
          const out = await hook.beforeHandoff(ctx);
          const clean = typeof out === "string" ? out.trim() : "";
          if (clean) blocks.push(clean);
        } catch (err) {
          onError?.(hook.id, "beforeHandoff", err);
        }
      }
      return blocks;
    },
  };
}
