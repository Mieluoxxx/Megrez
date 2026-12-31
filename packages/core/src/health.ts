import type { Context } from "cordis";

import { Service } from "./runtime.js";

export interface HealthEntry {
  name: string;
  status: "ok" | "error";
  detail?: string;
  updatedAtMs: number;
}

export interface HealthReporter {
  ok(detail?: string): void;
  error(detail: string): void;
}

/**
 * Zero-noise HealthBoard (inspired by dsh-superagent-prototype):
 * Each plugin/adapter claims its own entry via `ctx.health.claim(name)`
 * and automatically releases it when the owning Cordis scope disposes.
 */
export class HealthService extends Service {
  private readonly entries = new Map<string, HealthEntry>();

  constructor(ctx: Context) {
    super(ctx, "health", true);
  }

  claim(name: string, caller?: Context): HealthReporter {
    const owner = caller ?? this.ctx;
    if (this.entries.has(name)) {
      throw new Error(`Health entry "${name}" is already claimed.`);
    }
    this.entries.set(name, {
      name,
      status: "ok",
      updatedAtMs: Date.now(),
    });
    let active = true;
    owner.effect(() => () => {
      active = false;
      this.entries.delete(name);
    });
    return {
      ok: (detail?: string) => {
        if (!active) return;
        this.entries.set(name, {
          name,
          status: "ok",
          ...(detail ? { detail } : {}),
          updatedAtMs: Date.now(),
        });
      },
      error: (detail: string) => {
        if (!active) return;
        this.entries.set(name, {
          name,
          status: "error",
          detail,
          updatedAtMs: Date.now(),
        });
      },
    };
  }

  list(): HealthEntry[] {
    return Array.from(this.entries.values());
  }

  problems(): HealthEntry[] {
    return this.list().filter((e) => e.status === "error");
  }

  /** Zero-noise summary: healthy entries stay compact; problems stand out. */
  formatSummary(): string {
    const all = this.list();
    const errs = all.filter((e) => e.status === "error");
    if (errs.length === 0) {
      const okNames = all.map((e) => e.name).join(", ");
      return `All systems healthy (${all.length} active${okNames ? `: ${okNames}` : ""}).`;
    }
    const lines = [
      `Problems detected (${errs.length}/${all.length}):`,
      ...errs.map((e) => `- [ERROR] ${e.name}: ${e.detail ?? "unhealthy"}`),
    ];
    const okList = all.filter((e) => e.status === "ok").map((e) => e.name);
    if (okList.length > 0) {
      lines.push(`Healthy: ${okList.join(", ")}`);
    }
    return lines.join("\n");
  }
}
