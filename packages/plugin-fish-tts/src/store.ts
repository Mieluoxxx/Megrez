import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { expandHomePath, resolveMegrezHome } from "@megrez/core";

import type {
  FishTtsPersistedState,
  PersistedBotVoiceOverride,
} from "./types.js";

export class FishTtsStateStore {
  readonly filePath: string;
  private state: FishTtsPersistedState;

  constructor(customPath?: string) {
    this.filePath = customPath?.trim()
      ? expandHomePath(customPath.trim())
      : path.join(resolveMegrezHome(), "fish-tts-state.json");
    this.state = this.load();
  }

  private load(): FishTtsPersistedState {
    if (!existsSync(this.filePath)) {
      return { bots: {} };
    }
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<FishTtsPersistedState>;
      const bots =
        raw && raw.bots && typeof raw.bots === "object" ? raw.bots : {};
      const sanitized: Record<string, PersistedBotVoiceOverride> = {};
      for (const [botId, value] of Object.entries(bots)) {
        if (!value || typeof value !== "object") continue;
        const src = value as Record<string, unknown>;
        const next: PersistedBotVoiceOverride = {};
        if (typeof src.referenceId === "string") next.referenceId = src.referenceId;
        if (typeof src.label === "string") next.label = src.label;
        if (typeof src.speed === "number") next.speed = src.speed;
        if (typeof src.volume === "number") next.volume = src.volume;
        if (
          src.mode === "off" ||
          src.mode === "manual" ||
          src.mode === "smart" ||
          src.mode === "always"
        ) {
          next.mode = src.mode;
        }
        sanitized[botId] = next;
      }
      return { bots: sanitized };
    } catch {
      return { bots: {} };
    }
  }

  private save(): void {
    const dir = path.dirname(this.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), "utf8");
  }

  getBot(botId: string): PersistedBotVoiceOverride {
    return this.state.bots[botId] ?? {};
  }

  patchBot(botId: string, patch: Partial<PersistedBotVoiceOverride>): PersistedBotVoiceOverride {
    const next: PersistedBotVoiceOverride = {
      ...this.getBot(botId),
      ...patch,
    };
    this.state.bots[botId] = next;
    this.save();
    return next;
  }
}
