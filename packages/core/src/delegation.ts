import type { Context } from "cordis";

import type { LifelineSessionHook } from "./session-hooks.js";

export const DELEGATION_DISPATCH_TOOLS = [
  "delegate_work",
  "federation_send",
  "answer_work",
  "hc_spawn",
  "task_create",
  "task_update",
  "task_delete",
  "task_comment",
  "task_issue",
  "task_dep",
  "task_finish",
  "schedule_create",
  "schedule_update",
  "schedule_delete",
  "schedule_run",
  "schedule_handoff",
  "schedule_report",
  "schedule_no_news",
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

export const VERIFIER_MUTATING_TOOLS = [
  "write",
  "edit",
  "bash",
  "codemode",
  "hc_spawn",
  "hc_send",
  "hc_kill",
  "hc_rm",
  "outbox_ack",
  "schedule_create",
  "schedule_update",
  "schedule_delete",
  "schedule_run",
  "schedule_report",
  "schedule_handoff",
  "schedule_no_news",
  "working_state_set",
  "working_state_clear",
  "remember",
  "propose_memory",
  "replace_memory",
  "forget",
  "review_proposals",
  "create_bot",
  "update_bot",
  "stop_bot",
  "delegate_work",
  "federation_send",
  "ask_back",
  "answer_work",
  "cancel_work",
  "note_bot",
  "task_create",
  "task_update",
  "task_delete",
  "task_comment",
  "task_issue",
  "task_dep",
  "task_finish",
  "qq_group_content",
  "qq_group_files",
  "qq_group_album",
  "qq_interact",
  "qq_group_admin",
  "qq_send_media",
  "qq_raw_action",
  "speak_voice",
] as const;

const READONLY_TOOL_NAMES = new Set([
  "read",
  "find",
  "grep",
  "find_tools",
  "read_own_chat",
  "list_bots",
  "federation_list_bots",
  "hc_list",
  "outbox_list",
  "schedule_list",
  "schedule_runs",
  "working_state_list",
  "recall",
  "task_list",
  "task_get",
  "qq_history",
  "qq_group_info",
  "web_fetch",
  "github_inspect",
]);

const KNOWN_MUTATING_TOOL_NAMES = new Set<string>([
  ...DELEGATION_DISPATCH_TOOLS,
  ...VERIFIER_MUTATING_TOOLS,
]);

export const TRUSTEE_FORBIDDEN_TOOLS: ReadonlySet<string> = new Set<string>([
  ...DELEGATION_DISPATCH_TOOLS,
  ...VERIFIER_MUTATING_TOOLS,
]);

export function isReadOnlyTool(tool: {
  name: string;
  annotations?: { readOnlyHint?: boolean };
}): boolean {
  if (KNOWN_MUTATING_TOOL_NAMES.has(tool.name)) return false;
  return tool.annotations?.readOnlyHint === true || READONLY_TOOL_NAMES.has(tool.name);
}

export function isDelegationDispatchTool(name: string): boolean {
  return (DELEGATION_DISPATCH_TOOLS as readonly string[]).includes(name);
}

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
