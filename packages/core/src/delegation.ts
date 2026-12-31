import type { Context } from "cordis";

import type { LifelineSessionHook } from "./session-hooks.js";

/** Tools disabled in worker bots when delegationDepth >= 1 (strict single-hop delegation). */
export const DELEGATION_DISPATCH_TOOLS = [
  "federation_send",
  "delegate",
  "create_work",
  "assign_work",
] as const;

/** Context-notice / history sources that represent visible bot-to-bot system reminders in UI. */
export const VISIBLE_REMINDER_NOTICE_SOURCES = new Set([
  "delegation",
  "team",
  "peer",
]);

const DELEGATION_MESSAGE_PREFIXES = [
  "[Delegated Work ",
  "[Delegated work completed]",
  "[Ask-Back on Work ",
  "[Answer from ",
  "[Team Ping from ",
  "[Live Steer from ",
  "[Cross-host request from ",
  "[Verifier rejected your submission",
] as const;

const SILENT_CONTEXT_TAG_NAMES = [
  "memory",
  "memory_delta",
  "memory_recall",
  "working_state",
  "working_state_delta",
  "pending_outbox",
  "environment_context",
  "session_hook",
  "bot_profile",
  "megrez_skills",
  "delegation_boundary",
  "verifier_guard",
] as const;

const LEADING_SILENT_TAG_RE = new RegExp(
  `^<(${SILENT_CONTEXT_TAG_NAMES.join("|")})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1>\\s*`,
);

export function wrapSystemReminder(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (
    trimmed.startsWith("<system-reminder>") &&
    trimmed.endsWith("</system-reminder>")
  ) {
    return trimmed;
  }
  return `<system-reminder>\n${trimmed}\n</system-reminder>`;
}

export function unwrapSystemReminder(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(
    /^<system-reminder>\s*([\s\S]*?)\s*<\/system-reminder>$/,
  );
  return match ? match[1]!.trim() : trimmed;
}

export function isSystemReminderText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.startsWith("<system-reminder>") &&
    trimmed.endsWith("</system-reminder>")
  );
}

export function isDelegationOrTeamMessageText(text: string): boolean {
  const inner = unwrapSystemReminder(text);
  return DELEGATION_MESSAGE_PREFIXES.some((prefix) => inner.startsWith(prefix));
}

/**
 * Strips leading silent pre-turn notice XML blocks that ACP (`agy`) replays
 * concatenated in front of a turn prompt during `session/load`.
 */
export function stripLeadingSilentContextBlocks(text: string): string {
  let rest = text.trimStart();
  for (let i = 0; i < 32; i++) {
    const match = rest.match(LEADING_SILENT_TAG_RE);
    if (!match) break;
    rest = rest.slice(match[0].length).trimStart();
  }
  return rest.trim();
}

/** Mutating tools disabled during read-only Verifier turns. */
export const VERIFIER_MUTATING_TOOLS = [
  "write",
  "edit",
  "bash",
  "hc_spawn",
  ...DELEGATION_DISPATCH_TOOLS,
] as const;

export interface StructuredDelegationInput {
  from: string;
  goal: string;
  ownerQuote?: string;
  acceptanceCriteria?: readonly string[];
  constraints?: readonly string[];
}

/**
 * Code-assembled delegation opening message (inspired by MiniMax Bunny):
 * preserves verbatim owner quote, acceptance criteria, and constraints in code
 * so Chief never distorts requirements through free-text paraphrasing.
 */
export function buildDelegationPrompt(input: StructuredDelegationInput): string {
  const lines: string[] = [`[Cross-host request from ${input.from}]`];
  if (input.ownerQuote?.trim()) {
    lines.push(
      "<owner_original_request>",
      input.ownerQuote.trim(),
      "</owner_original_request>",
    );
  }
  lines.push("## Task", input.goal.trim());
  if (input.acceptanceCriteria && input.acceptanceCriteria.length > 0) {
    lines.push(
      "## Acceptance Criteria",
      ...input.acceptanceCriteria.map((c, i) => `${i + 1}. ${c.trim()}`),
    );
  }
  if (input.constraints && input.constraints.length > 0) {
    lines.push(
      "## Constraints",
      ...input.constraints.map((c) => `- ${c.trim()}`),
    );
  }
  lines.push(
    "## Deliverable Checklist",
    "- Execute within your own workspace and verify with real commands/outputs.",
    "- Do NOT re-delegate this task to another bot (single-hop delegation enforced).",
    "- Return: (1) what changed, (2) exact verification commands & outputs, (3) any blocker.",
  );
  return lines.join("\n");
}

export function buildVerifierPrompt(input: {
  goal: string;
  ownerQuote?: string;
  acceptanceCriteria?: readonly string[];
  constraints?: readonly string[];
  workerAddress: string;
  workerOutput: string;
}): string {
  const lines: string[] = [
    "<readonly_verifier>",
    `You are an independent read-only Verifier auditing the deliverable submitted by ${input.workerAddress}.`,
    "You MUST NOT modify any files or dispatch new tasks. Inspect referenced files/artifacts with read-only tools if needed, then judge strictly against the original request and acceptance criteria.",
    "",
  ];
  if (input.ownerQuote?.trim()) {
    lines.push("<owner_original_request>", input.ownerQuote.trim(), "</owner_original_request>", "");
  }
  lines.push("## Task", input.goal.trim(), "");
  if (input.acceptanceCriteria && input.acceptanceCriteria.length > 0) {
    lines.push(
      "## Acceptance Criteria",
      ...input.acceptanceCriteria.map((c, i) => `${i + 1}. ${c.trim()}`),
      "",
    );
  }
  if (input.constraints && input.constraints.length > 0) {
    lines.push(
      "## Constraints",
      ...input.constraints.map((c) => `- ${c.trim()}`),
      "",
    );
  }
  lines.push(
    "## Submitted Deliverable",
    input.workerOutput.trim() || "(empty output)",
    "",
    "## Verdict Format (STRICT)",
    "Start your reply on line 1 with EITHER:",
    "- `PASS` followed by a 1-2 line verification summary, OR",
    "- `FAIL:` followed by concrete missing items / discrepancies that the worker must fix.",
    "</readonly_verifier>",
  );
  return lines.join("\n");
}

export function parseVerifierVerdict(text: string): {
  passed: boolean;
  summary: string;
} {
  const clean = text.trim();
  if (/^FAIL\b/i.test(clean)) {
    return {
      passed: false,
      summary: clean.replace(/^FAIL\s*:?\s*/i, "").trim() || "Verification failed",
    };
  }
  return {
    passed: true,
    summary: clean.replace(/^PASS\s*:?\s*/i, "").trim() || "Verified",
  };
}

/**
 * Registers the composable `delegation:guard-hook` on `ctx.lifeline`:
 * - Enforces single-hop delegation (`delegationDepth >= 1` disables dispatch tools);
 * - Enforces read-only Verifier mode (`verifyMode === true` disables mutating tools).
 */
export function registerDelegationGuardHook(
  scopeCtx: Context,
  register: (scope: Context, hook: LifelineSessionHook) => () => void,
): () => void {
  return register(scopeCtx, {
    id: "delegation:guard-hook",
    beforeTurn: (ctx) => {
      if (ctx.verifyMode || ctx.triggerSource === "verify") {
        return {
          promptSections: [
            {
              id: "readonly-verifier-guard",
              order: 88,
              content:
                "<verifier_guard>Read-only verification mode active. Mutating and delegation tools are disabled. Return PASS or FAIL: <issues>.</verifier_guard>",
            },
          ],
          extraDisabledTools: [...VERIFIER_MUTATING_TOOLS],
        };
      }
      if ((ctx.delegationDepth ?? 0) >= 1) {
        return {
          promptSections: [
            {
              id: "delegation-depth-guard",
              order: 88,
              content:
                '<delegation_boundary depth="1">Single-hop delegation enforced: complete this task directly on your host without re-delegating to other bots.</delegation_boundary>',
            },
          ],
          extraDisabledTools: [...DELEGATION_DISPATCH_TOOLS],
        };
      }
      return null;
    },
  });
}
