import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  expandHomePath,
  resolveMegrezHome,
  type MegrezBotConfig,
  type MegrezBotEngine,
} from "./config.js";
import {
  renderRoleSessionHook,
  resolveDisplayedChief,
  type BotHookTier,
  type ResolveHookContext,
} from "./hooks.js";

export interface BuiltinSkillRenderContext {
  botId: string;
  hostId: string;
  address: string;
  tier: BotHookTier;
  activeChief: string;
  cwd: string;
}

export interface BuiltinTierSkill {
  name: string;
  description: string;
  tiers: readonly BotHookTier[];
  body: string | ((ctx: BuiltinSkillRenderContext) => string);
}

export interface BotExtensionSkill {
  name: string;
  description: string;
  body: string;
}

export interface BotExtensionMatchContext {
  hostId: string;
  tier: BotHookTier;
  activeChief: string;
}

/**
 * Koishi-style plugin extension contributing hooks and skills to matched Megrez bots.
 * External channel adapters (e.g. SnowLuma QQ, Telegram) and capability plugins register
 * extensions via `ctx.lifeline.registerBotExtension(ctx, spec)` — keeping `@megrez/core`
 * completely free of hardcoded channel/domain identity tiers.
 */
export interface BotExtensionSpec {
  id: string;
  match: (bot: MegrezBotConfig, ctx: BotExtensionMatchContext) => boolean;
  hook?: string | ((bot: MegrezBotConfig, ctx: BotExtensionMatchContext) => string);
  replaceBaseHook?: boolean;
  excludeBaseSkills?: readonly string[];
  skills?: readonly BotExtensionSkill[];
}

export interface MaterializedSkillEntry {
  name: string;
  description: string;
  source: "core" | string;
  path: string;
}

export interface BotBundleManifest {
  botId: string;
  hostId: string;
  address: string;
  tier: BotHookTier;
  engine: MegrezBotEngine;
  cwd: string;
  activeChief: string;
  plugins: string[];
  bundleDir: string;
  skillsDir: string;
  hookPath: string;
  skills: MaterializedSkillEntry[];
  updatedAt: string;
}

export interface MaterializedBotBundle {
  tier: BotHookTier;
  address: string;
  activeChief: string;
  plugins: string[];
  bundleDir: string;
  skillsDir: string;
  hookPath: string;
  hookText: string;
  skills: MaterializedSkillEntry[];
  skillsIndexText: string;
  signature: string;
}

const BUILTIN_TIER_SKILLS: readonly BuiltinTierSkill[] = [
  {
    name: "megrez-chief",
    description:
      "Central Brain orchestration: fleet discovery, creating & governing persistent autonomous bots (mizar/agy), federated rooms, and Raft-style Control Plane administration (`megrez cp`).",
    tiers: ["chief"],
    body: `---
name: megrez-chief
description: Central Brain orchestration for the unique personal Chief — fleet discovery, creating & managing persistent bots across hosts, federated rooms, and Control Plane administration.
---

# Megrez Chief Orchestration

You are the single authoritative personal Chief (Central Brain) of this Megrez Octopus cluster.

## Core Principles

1. **Discover before acting**: use \`federation_list_bots\` (or \`megrez fleet\`) to inspect live hosts, bot addresses (\`<bot>@<host>\`), engines, and bound workspaces. Never guess topology from memory.
2. **Command persistent autonomous Bots & \`hc\` child terminals**:
   - Delegate host-specific ops or repo-heavy coding to the appropriate tentacle bot via \`federation_send\` (or \`megrez bot send <bot>@<host> "..."\`).
   - When spawning concrete child terminals directly from Chief, follow the \`megrez-hc\` skill so every child terminal is tagged with your \`owner_bot\` label and tracked live in Herdr.
3. **Create & govern bots intentionally**:
   - \`mizar\` (codemode-only): lightweight, fast default for ops, general assistants, and plugin-backed channel bots.
   - \`agy\` (Antigravity ACP): deep multi-file coding bots bound to a dedicated repository workspace.
4. **Control Plane & Lifecycle CLI** (owner credential \`sk_owner_*\` only):
   - Cluster state: \`megrez cp status\` | \`megrez fleet\`
   - Bot lifecycle:
     - \`megrez bot add <id> --host <h> --engine mizar|agy --cwd <dir> [--name "..."]\`
     - \`megrez bot rm <bot>@<host>\`
     - \`megrez bot inspect <bot>@<host>\`
     - \`megrez bot set-cwd <bot>@<host> <dir|default>\`
     - \`megrez bot recover <bot>@<host> [--level restart|reset_session|full_reset]\`
   - Computer enrollment & revocation:
     - \`megrez cp enroll <host_id>\`
     - \`megrez cp revoke <host_id>\` (immediately revokes that Computer's \`sk_machine_*\` key without impacting other hosts)
     - \`megrez cp butler set <bot>@<host>\`
   - Federated rooms:
     - \`megrez room ls\` | \`megrez room create "<name>" --members "a@h1,b@h2"\` | \`megrez room send <room_id> "<msg>"\` | \`megrez room rm <room_id>\`
5. **Octopus Neural Memory governance (Chief authority)**:
   - L1 global memory (\`owner\` personal prefs & \`fleet\` cluster truth) lives on the Control Plane and auto-syncs to every host.
   - Only Chief writes L1 directly via \`remember(scope="owner"|"fleet", tags=[...])\`, reviews tentacle proposals via \`review_proposals(action="list"|"approve"|"reject")\`, and inspects/maintains remote bots' local memory via \`recall(target_bot="<bot>@<host>")\`.
6. **Retired legacy tools**: \`botctl\`, \`fleet.json\`, \`fleet-hub\`, and \`mizar-host\` no longer exist — never invoke or recreate them.
`,
  },
  {
    name: "megrez-ops",
    description:
      "Host daemon management, recovery, and troubleshooting across macOS (launchd) and Linux (systemd --user) tentacles.",
    tiers: ["chief"],
    body: `---
name: megrez-ops
description: Host daemon lifecycle, recovery, and troubleshooting across macOS and Linux Megrez tentacles.
---

# Megrez Cluster Operations & Recovery

Use these procedures when a bot or host daemon is unhealthy, stale, or needs reconfiguration.

## Quick Diagnostics

1. Check cluster health & enrolled machines:
   \`megrez cp status\` and \`megrez fleet\`
2. Inspect a specific bot's live tier, attached plugins, hook, and skills bundle:
   \`megrez bot inspect <bot>@<host>\`
3. Check local daemon status & logs on a host:
   \`megrez daemon status\` and \`megrez daemon logs\`

## Recovery Escalation

1. **Stuck turn or hung engine**:
   \`megrez bot recover <bot>@<host> --level restart\`
2. **Corrupted or bloated session**:
   \`megrez bot recover <bot>@<host> --level reset_session\`
3. **Host daemon unhealthy or binary/PATH drift**:
   Run \`megrez daemon restart\` (or \`megrez daemon install --host <host_id>\` to relock absolute \`node\` and \`MIZAR_BIN\` paths).
4. **Compromised or lost machine**:
   Immediately run \`megrez cp revoke <host_id>\`. If the lost device held \`sk_owner_*\`, run \`megrez cp rotate-owner\` and transfer Chief via \`megrez cp butler set <bot>@<host>\`.
`,
  },
  {
    name: "megrez-collab",
    description:
      "Cross-host peer messaging, offline mailbox behavior, and federated room collaboration protocol between Megrez bots.",
    tiers: ["chief", "bot"],
    body: `---
name: megrez-collab
description: Cross-host peer messaging, offline mailbox semantics, and federated room collaboration protocol.
---

# Megrez Cross-Host Collaboration

Every Megrez bot has a canonical address \`<bot>@<host>\` across the Octopus cluster.

## How to Collaborate Cleanly

1. **Discover peers**: call \`federation_list_bots\` to confirm exact \`<bot>@<host>\` addresses and online status before messaging.
2. **Direct peer messaging**: call \`federation_send\` with a self-contained ask (goal, exact file paths/context, expected verification).
   - If the target host is temporarily offline (e.g. a sleeping laptop), the Control Plane buffers the message in its durable mailbox and delivers it automatically on the next heartbeat.
   - Do not send empty acknowledgements ("收到", "谢谢") back and forth across bots.
3. **Escalation**:
   - If a task requires cluster topology changes, creating/deleting persistent Megrez bots on other hosts, or owner approval outside your scope, report concisely to the current Chief.
4. **Room etiquette**:
   - In federated rooms, answer only when addressed or when your domain/workspace directly owns the question; keep replies concrete and verified.
`,
  },
  {
    name: "megrez-hc",
    description:
      "Spawn and supervise concrete child terminals and worker agents via `hc_spawn` / `hc_list` / `hc` with automatic `owner_bot` tracking and event push to Inbox.",
    tiers: ["chief", "bot"],
    body: (r) => `---
name: megrez-hc
description: Spawn and manage Herdr child terminals and concrete worker agents via \`hc_spawn\` / \`hc\` with automatic owner_bot tracking and Inbox notifications.
---

# Herdr Child Terminal & Worker Orchestration (\`hc\`)

Use \`hc\` whenever a task benefits from parallel execution, isolated git worktrees, long-running builds/tests, or delegating concrete execution to a fresh worker terminal.

## 1. Spawn a Child Terminal (Prefer \`hc_spawn\`)

Prefer the built-in \`hc_spawn\` tool — it automatically passes \`--no-parent\`, tags \`--label owner_bot=${r.address}\` and \`--label work_id=<W...>\`, and registers the task in \`megrez works\`:

\`\`\`js
await tools.hc_spawn({
  name: "worker-name",
  cwd: "${r.cwd}",
  goal: "Concise task summary",
  command: ["agy", "--prompt", "..."], // or string / remote \`on: "worker-1"\`
});
\`\`\`

If calling \`hc\` directly from shell instead, **always** pass \`--no-parent --label owner_bot=${r.address}\`:

\`\`\`bash
# Run on this host
hc run --bg --no-parent --label owner_bot=${r.address} --name <worker-name> --cwd ${r.cwd} --json -- <command...>

# Run on another connected Herdr machine (optional)
hc run --bg --no-parent --on <machine> --label owner_bot=${r.address} --name <worker-name> --cwd <remote-dir> --json -- <command...>
\`\`\`

- \`--bg\` returns immediately with the child terminal address (e.g. \`t2a\` or \`worker-1/t9\`).
- For isolated parallel code edits, create a git worktree first and pass its path to \`cwd\`.
- Use \`rm: true\` / \`--rm\` only for short ephemeral utility checks, not active coding workers you may inspect or follow up with.

## 2. Automatic Async Notifications & Inspection (Never Busy-Poll, Never Fake Inbox PTY)

- **Automatic event push**: \`megrez daemon\` subscribes natively to \`herdr-core\` (\`hc events\`). When any terminal tagged \`owner_bot=${r.address}\` transitions to \`done\`, \`blocked\`, \`error\`, \`finished\`, or \`lost\`, its status and output tail are automatically pushed into your Inbox — do **not** create a fake \`*-inbox\` terminal, and do **not** run \`sleep\` loops to poll for a worker's reply (end your turn after \`hc send\` and let the event wake you automatically).
- **Do NOT run \`hc wait --children any\`**: Megrez Bots run inside the gateway without \`$HC_TERMINAL_ID\`, so \`--children\` has no parent terminal to match. If you must block synchronously on one specific worker, pass its explicit address: \`hc wait <tid>\`.
- **Mid-task worker reporting**: if you instruct a child agent to report progress or ask a question mid-task, tell it to run \`megrez bot send ${r.address} "..."\` (not \`hc send <parent>\`).

\`\`\`bash
# Preferred: inspect your tracked child terminals
# await tools.hc_list({})
hc wait <tid>                   # optional explicit synchronous wait on one terminal
hc get <tid> --json             # live status: live / idle / blocked / exited
hc read --lines 80 <tid>        # inspect concrete output
hc send <tid> "<instruction>"   # send follow-up input to a live worker
\`\`\`

## 3. Cleanup & Safety Rules

- Stop a live child terminal: \`hc kill <tid>\`; remove an exited entry: \`hc rm <tid>\`.
- Never hijack, send test input to, or kill unrelated user terminals.
- If a newly launched worker enters \`blocked\`, run \`hc read --lines 0 <tid>\` first; **only** send \`hc keys <tid> enter\` if it explicitly shows \`"Trust this folder?"\` on a folder you created or designated for the task.
`,
  },
  {
    name: "megrez-bot",
    description:
      "Autonomous tentacle Bot discipline: workspace ownership, real verification, concise deliverables, and escalation boundaries to Chief.",
    tiers: ["bot"],
    body: (r) => `---
name: megrez-bot
description: Autonomous tentacle Bot execution discipline — workspace scope, real verification, concise deliverables, and escalation to Chief.
---

# Megrez Autonomous Bot Protocol

You are an autonomous tentacle Bot (\`${r.address}\`) owning your host domain and bound workspace (\`${r.cwd}\`). Keep your long-term memory clean: handle small/direct tasks inline, and read \`megrez-hc\` when spawning parallel or isolated \`hc\` child terminals/workers.

## Execution & Reporting Discipline

1. **Respect authority boundaries**: focus on your bound \`cwd\` and host; do not alter cluster topology or create/delete persistent Megrez bots on other hosts unless explicitly instructed by the owner.
2. **Verify everything with real outputs**: run real builds, tests, or live checks and report exact commands + observed results.
3. **Concise deliverables**: return (1) what changed, (2) how it was verified and the result, (3) any blocker or decision needed by the owner / \`${r.activeChief}\`.
4. **Cross-host collaboration**: coordinate with peer bots via \`federation_send\` (see \`megrez-collab\`) or report back to \`${r.activeChief}\`.
5. **Octopus Neural Memory**: save your own host/project lessons to local \`bot\` memory with \`remember(scope="bot", topic="...", tags=[...])\`; whenever you discover a durable owner preference or cluster-wide fact, submit it via \`propose_memory(scope="owner"|"fleet", ...)\` for Chief/Owner approval instead of writing global memory directly.
`,
  },
  {
    name: "megrez-automations",
    description:
      "Manage scheduled automation jobs (cron, interval, once) on this host via schedule_* tools and execute unattended <routine-run> turns cleanly.",
    tiers: ["chief", "bot"],
    body: `---
name: megrez-automations
description: Manage per-host scheduled automations (cron, interval, once) and follow unattended routine-run discipline.
---

# Megrez Scheduled Automations

Each Megrez host runs a persistent \`ScheduleService\` backed by \`~/.megrez/schedules.sqlite\` and \`croner\`, synced to NSHerdr's Automations panel and Control Plane heartbeats.

## Management Tools (activate via \`find_tools("schedule")\`)
- \`schedule_list({ all?: boolean })\` — inspect active and paused schedules on this host.
- \`schedule_create({ title, prompt, kind: "cron"|"interval"|"once", cron?, intervalSec?, runAt?, timezone?, bot?, sessionMode?: "lifeline"|"isolated", delivery?: "herdr"|"im"|"silent", misfirePolicy?: "fire_once"|"skip" })\`
- \`schedule_update({ id, ...patch })\` — pause/resume (\`enabled: false|true\`), reschedule, or edit the brief.
- \`schedule_run({ id })\` — trigger a job immediately.
- \`schedule_runs({ id, limit? })\` — inspect recent execution attempts, statuses, and errors.
- \`schedule_delete({ id })\` — delete a job and its run history.

## Unattended \`<routine-run>\` Discipline (Eta Pattern)
- Every automation runs in an isolated \`schedule:<id>\` session — never polluting human DM history.
- Never ask clarifying questions during a scheduled run; execute decisively with your tools.
- Call \`schedule_report({ title, body })\` ONCE for the user-facing summary (or IM message body when \`delivery="im"\`), OR \`schedule_no_news({ reason })\` when nothing changed — never both.
- Use \`schedule_handoff({ notes })\` to leave private context for the **next** run (pending task IDs, cursors, checks to follow up on). Never leak private handoff text into \`schedule_report\`.
`,
  },
];

const bundleSignatureCache = new Map<string, MaterializedBotBundle>();

export function getBuiltinSkillsForTier(tier: BotHookTier): BuiltinTierSkill[] {
  return BUILTIN_TIER_SKILLS.filter((s) => s.tiers.includes(tier));
}

export function resolveBotBundleDir(botId: string): string {
  return path.join(resolveMegrezHome(), "bots", botId, "bundle");
}

export function renderTierSkillsIndex(opts: {
  tier: BotHookTier;
  plugins: string[];
  bundleDir: string;
  skills: MaterializedSkillEntry[];
}): string {
  if (opts.skills.length === 0) return "";
  const pluginAttr = opts.plugins.length > 0 ? ` plugins="${opts.plugins.join(",")}"` : "";
  const lines = [
    `<megrez_skills tier="${opts.tier}"${pluginAttr} bundle="${opts.bundleDir}">`,
    "Built-in & plugin-contributed skills assigned to this Bot (read the linked SKILL.md on demand when needed):",
    ...opts.skills.map((s) => `- ${s.name} [${s.source}]: ${s.description} -> ${s.path}`),
    "</megrez_skills>",
  ];
  return lines.join("\n");
}

export function clearBotBundleCache(botId?: string): void {
  if (botId) bundleSignatureCache.delete(botId);
  else bundleSignatureCache.clear();
}

export function removeBotBundle(botId: string): void {
  if (!botId || botId === "." || botId === ".." || /[\\/]/.test(botId)) return;
  bundleSignatureCache.delete(botId);
  rmSync(resolveBotBundleDir(botId), { recursive: true, force: true });
}

/**
 * Materializes a bot's tier-scoped + plugin-contributed Session Hook and Skills bundle
 * under `~/.megrez/bots/<botId>/bundle/`, pruning any stale skills that no longer apply
 * (e.g. after Chief transfer or plugin unload).
 */
export function materializeBotBundle(
  ctx: ResolveHookContext & {
    bot?: MegrezBotConfig;
    extensions?: readonly BotExtensionSpec[];
  },
): MaterializedBotBundle {
  const cwd = path.resolve(expandHomePath(ctx.cwd));
  const roleHook = renderRoleSessionHook({ ...ctx, cwd });
  const tier = roleHook.tier;
  const address = `${ctx.botId}@${ctx.hostId}`;
  const activeChief = resolveDisplayedChief(ctx) ?? "vacant";
  const bundleDir = resolveBotBundleDir(ctx.botId);
  const skillsDir = path.join(bundleDir, "skills");
  const hookPath = path.join(bundleDir, "hook.md");

  const botCfg: MegrezBotConfig = ctx.bot ?? {
    id: ctx.botId,
    name: ctx.botName || ctx.botId,
    engine: ctx.engine,
    cwd,
  };
  const matchCtx: BotExtensionMatchContext = {
    hostId: ctx.hostId,
    tier,
    activeChief,
  };

  const matchedExtensions = (ctx.extensions ?? []).filter((ext) => {
    try {
      return ext.match(botCfg, matchCtx);
    } catch {
      return false;
    }
  });

  // Merge Hook: base tier hook + matched plugin extensions
  const excludeBaseSkills = new Set<string>();
  let replaceBaseHook = false;
  const pluginHooks: string[] = [];

  for (const ext of matchedExtensions) {
    for (const s of ext.excludeBaseSkills ?? []) excludeBaseSkills.add(s);
    if (ext.replaceBaseHook) replaceBaseHook = true;
    if (ext.hook) {
      const rendered =
        typeof ext.hook === "function" ? ext.hook(botCfg, matchCtx) : ext.hook;
      const trimmed = rendered.trim();
      if (trimmed) pluginHooks.push(trimmed);
    }
  }

  const finalHookText = (
    replaceBaseHook && pluginHooks.length > 0
      ? pluginHooks
      : [roleHook.text, ...pluginHooks]
  ).join("\n\n");

  // Merge Skills: base tier skills (minus plugin exclusions) + plugin-contributed skills
  const renderCtx: BuiltinSkillRenderContext = {
    botId: ctx.botId,
    hostId: ctx.hostId,
    address,
    tier,
    activeChief,
    cwd,
  };
  const mergedSkills = new Map<
    string,
    { name: string; description: string; source: string; body: string }
  >();
  for (const s of getBuiltinSkillsForTier(tier)) {
    if (excludeBaseSkills.has(s.name)) continue;
    mergedSkills.set(s.name, {
      name: s.name,
      description: s.description,
      source: "core",
      body: typeof s.body === "function" ? s.body(renderCtx) : s.body,
    });
  }
  for (const ext of matchedExtensions) {
    for (const s of ext.skills ?? []) {
      mergedSkills.set(s.name, {
        name: s.name,
        description: s.description,
        source: `plugin:${ext.id}`,
        body: s.body,
      });
    }
  }

  const skillList = Array.from(mergedSkills.values());
  const skillEntries: MaterializedSkillEntry[] = skillList.map((s) => ({
    name: s.name,
    description: s.description,
    source: s.source,
    path: path.join(skillsDir, s.name, "SKILL.md"),
  }));
  const pluginIds = matchedExtensions.map((e) => e.id);
  const skillsIndexText = renderTierSkillsIndex({
    tier,
    plugins: pluginIds,
    bundleDir,
    skills: skillEntries,
  });

  const signature = JSON.stringify({
    botId: ctx.botId,
    hostId: ctx.hostId,
    tier,
    engine: ctx.engine,
    cwd,
    activeChief,
    plugins: pluginIds,
    hookText: finalHookText,
    skills: skillList.map((s) => ({
      name: s.name,
      description: s.description,
      source: s.source,
      body: s.body,
    })),
  });

  const cached = bundleSignatureCache.get(ctx.botId);
  if (
    cached &&
    cached.signature === signature &&
    existsSync(cached.hookPath) &&
    readFileSync(cached.hookPath, "utf8") === `${finalHookText}\n` &&
    skillList.every((s) => {
      try {
        return (
          readFileSync(path.join(skillsDir, s.name, "SKILL.md"), "utf8") ===
          s.body
        );
      } catch {
        return false;
      }
    })
  ) {
    return cached;
  }

  mkdirSync(skillsDir, { recursive: true });

  // Prune skill directories not belonging to the merged set.
  const allowedNames = new Set(skillList.map((s) => s.name));
  try {
    for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
      if (!allowedNames.has(entry.name)) {
        rmSync(path.join(skillsDir, entry.name), { recursive: true, force: true });
      }
    }
  } catch {
    // non-fatal cleanup
  }

  for (const skill of skillList) {
    const dir = path.join(skillsDir, skill.name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "SKILL.md"), skill.body, "utf8");
  }

  writeFileSync(hookPath, `${finalHookText}\n`, "utf8");

  const manifest: BotBundleManifest = {
    botId: ctx.botId,
    hostId: ctx.hostId,
    address,
    tier,
    engine: ctx.engine,
    cwd,
    activeChief,
    plugins: pluginIds,
    bundleDir,
    skillsDir,
    hookPath,
    skills: skillEntries,
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(
    path.join(bundleDir, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );

  const result: MaterializedBotBundle = {
    tier,
    address,
    activeChief,
    plugins: pluginIds,
    bundleDir,
    skillsDir,
    hookPath,
    hookText: finalHookText,
    skills: skillEntries,
    skillsIndexText,
    signature,
  };
  bundleSignatureCache.set(ctx.botId, result);
  return result;
}
