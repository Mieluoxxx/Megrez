---
name: megrez
description: >-
  Operate, coordinate, provision, and troubleshoot the Megrez Octopus multi-host Bot
  cluster across Control Plane, Host Daemons, and Clients (supporting both Mizar
  codemode-only and Antigravity agy ACP engines). Use when listing or messaging bots,
  adding or removing bots on any host, managing federated rooms, enrolling or revoking
  machines, changing the active personal Butler, or installing .mizar/.agy project hooks.
---

# Megrez Octopus Fleet Operations (Operator & CLI Guide)

Megrez is the single unified runtime and CLI (`megrez`) for the personal multi-host Bot cluster. Legacy `botctl`, `fleet.json`, `fleet-hub`, and `mizar-host` are retired — never use them.

> **Built-in 2-Tier Core + Koishi Plugin Extensions**: This skill is the operator/CLI manual for human terminals. Every running Megrez Bot automatically materializes its own Session Hook and Skills bundle under `~/.megrez/bots/<botId>/bundle/`:
> - **`chief`** (unique personal butler / central brain): `megrez-chief`, `megrez-collab`, `megrez-hc`, `megrez-ops` — creates & governs persistent bots across hosts, owns L1 global memory (`owner`/`fleet`) and proposal review.
> - **`bot`** (autonomous tentacle): `megrez-bot`, `megrez-collab`, `megrez-hc` — owns local host/workspace & `hc` child terminals, proposes L1 memory updates via `propose_memory`.
> - **Koishi Plugins (e.g. `koishi-plugin-snowluma`, `channel-telegram`)**: external messaging channels and extra capabilities attach via `ctx.lifeline.registerBotExtension(ctx, ...)` and `ctx.megrezMemory.registerChannelMemory(ctx, ...)` (automatically unregistered on plugin dispose).
>
> Inspect any bot's live tier, attached plugins, skills, and hook via `megrez bot inspect <bot@host>`.

## Architecture (3 Clean Boundaries)

1. **Control Plane (`megrez cp`, runs on `cp-node`)**:
   - Cloud directory (`/v1/fleet`), L1 global memory SSOT (`/v1/memory/*` for `owner` & `fleet` + proposals + journal), cross-host rooms, offline mailbox, and Raft-style single-user trust:
     - One unique Owner credential (`sk_owner_*`) for the human owner and personal Butler.
     - One independent per-machine key (`sk_machine_<host>_*`) per Computer (revoking one lost machine never disrupts the other hosts).
     - One authoritative `active_butler` (`chief@host-a` by default, movable anytime via `megrez cp butler set <bot@host>`).
2. **Host Daemon (`megrez daemon`, runs on each Computer)**:
   - Light resident gateway (`launchd` on macOS, `systemd --user` on Linux) serving HerdrBridge TCP (`:7878`) and heartbeating to Control Plane.
   - Hosts autonomous flat bots (`mizar` codemode-only or `agy` ACP with on-demand idle hibernation).
3. **Client (`megrez login` + `fleet` / `bot` / `room`)**:
   - Any machine logged in with `megrez login <cp-url> --token <tok>` immediately queries and talks to the entire cluster with zero local daemon required.

## Core Workflows

### 1. Inspect & Message Bots
- List all hosts, bots, engines, and rooms:
  ```bash
  megrez fleet
  megrez fleet --json
  ```
- Inspect any bot's live tier, built-in skills bundle, and session hook:
  ```bash
  megrez bot inspect chief@host-a
  megrez bot inspect ops@worker-1
  megrez bot inspect assistant@worker-1
  ```
- Message any bot across hosts (offline hosts automatically buffer in Control Plane mailbox):
  ```bash
  megrez bot send ops@worker-1 "Check disk usage and systemd health"
  megrez bot send worker@worker-2 "Report worker build status"
  ```
- Inside a running Megrez bot, prefer the built-in `federation_list_bots` and `federation_send` tools over shelling out.

### 2. Create, Configure & Recover Bots (`mizar` or `agy`)
- Choose the engine deliberately:
  - **`--engine mizar`** (default, codemode-only): fast, lightweight ops, general tasks, channel assistants.
  - **`--engine agy`** (Antigravity ACP, reuses the host's authenticated `agy` CLI, auto-hibernates when idle): deep multi-file coding bound to a repository.
- Add / remove / update workspace / recover:
  ```bash
  megrez bot add worker --host worker-2 --engine agy --name "Worker Dev" --cwd /home/user/project
  megrez bot set-cwd worker@worker-2 /home/user/project
  megrez bot recover worker@worker-2 --level restart        # or reset_session / full_reset
  megrez bot rm worker@worker-2
  ```

### 3. Federated Cross-Host Rooms
```bash
megrez room create "发布联调" --members chief@host-a,ops@worker-1,edge-ops@worker-3
megrez room send <room_id> "同步一下最新进度"
megrez room ls
megrez room rm <room_id>
```

### 4. Trust, Machine Enrollment, Revocation & Butler Handoff (Owner Only)
```bash
megrez cp status
megrez cp enroll host-a2                 # mints per-machine sk_machine_host-a2_* key
megrez cp butler set chief@host-a2       # designates new unique personal Butler
megrez cp revoke host-a                  # immediately revokes lost machine key & evicts it
megrez cp rotate-owner                # rotates sk_owner_*
```

### 5. Project-Level Hooks & Skills (`.mizar` & `.agy`)
Scaffold native project-level `SessionStart` hooks and skills into any workspace:
```bash
megrez hook install /path/to/project --tier bot --bot dev
```
This writes:
- `.mizar/plugins/megrez/` (`plugin.json`, `hooks.json`, `skills/megrez/SKILL.md`)
- `.agy/` (`hooks.json`, `skills/megrez/SKILL.md`)
- `.agents/` (`hooks.json`, `skills/megrez/SKILL.md` — shared discovery root for both Mizar and Agy)

Per-project custom hook overrides can be placed in `.mizar/megrez-hook.md` or `.agy/megrez-hook.md`.

See [references/commands.md](references/commands.md) for full flag reference and troubleshooting checks.
