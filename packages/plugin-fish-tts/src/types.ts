export type FishAudioFormat = "mp3" | "opus" | "wav";

export type FishVoiceMode = "off" | "manual" | "smart" | "always";

export interface BotVoicePreset {
  /** Fish Audio voice model reference_id */
  referenceId: string;
  /** Optional human-readable label for `/voice status` */
  label?: string;
  /** Optional per-bot speech speed multiplier (0.5 - 2.0, default 1.0) */
  speed?: number;
  /** Optional per-bot volume adjustment in dB (-20 to 20, default 0) */
  volume?: number;
}

export interface FishTtsPluginConfig {
  /** Fish Audio API key (also falls back to env `FISH_API_KEY` or `FISH_AUDIO_API_KEY`) */
  apiKey?: string;
  /** Fish Audio API base URL (default `https://api.fish.audio`) */
  baseUrl?: string;
  /** Fish Audio TTS model header (default `s3-pro-free`) */
  model?: string;
  /** Default fallback voice reference_id when no per-bot voice is matched */
  defaultVoiceId?: string;
  /** Per-bot voice mapping keyed by botId / name / alias (e.g. `{ saki: { referenceId: "..." } }`) */
  voices?: Record<string, string | BotVoicePreset>;
  /** Restrict `speak_voice` to these bots (empty = bots present in `voices`, or all bots if `defaultVoiceId` is set) */
  bots?: string[];
  /** Output audio container format (default `mp3`, natively transcoded by SnowLuma/QQ) */
  format?: FishAudioFormat;
  /** MP3 bitrate in kbps when format === "mp3" (64 | 128 | 192, default 128) */
  mp3Bitrate?: 64 | 128 | 192;
  /** Default speech speed multiplier (0.5 - 2.0, default 1.0) */
  speed?: number;
  /** Default volume adjustment in dB (-20 to 20, default 0) */
  volume?: number;
  /** Maximum characters per voice synthesis request (default 220) */
  maxChars?: number;
  /** Default output modality routing mode (`smart` recommended; `off` | `manual` | `smart` | `always`) */
  mode?: FishVoiceMode;
  /** Max characters for automatic short-chat voice conversion in `smart` mode (default 70) */
  smartMaxChars?: number;
  /** Probability (0..1) that an eligible short casual reply converts to voice in `smart` mode (default 0.65) */
  smartVoiceRatio?: number;
  /** Restrict voice synthesis (`speak_voice` tool & `/voice` commands) strictly to Owner (`role:owner`, default true) */
  ownerOnly?: boolean;
  /** Per-room cooldown in seconds for non-Owner voice triggers when ownerOnly=false (default 30; Owner exempt) */
  nonOwnerCooldownSec?: number;
  /** HTTP request timeout in milliseconds (default 30000) */
  timeoutMs?: number;
  /** Allow non-Owner users to run `/voice <text>` directly (default false, Owner-only) */
  allowNonOwnerCommand?: boolean;
  /** Optional JSON file to persist runtime `/voice set` & `/voice auto` overrides (default `~/.megrez/fish-tts-state.json`) */
  stateFile?: string;
}

export interface PersistedBotVoiceOverride {
  referenceId?: string;
  label?: string;
  speed?: number;
  volume?: number;
  mode?: FishVoiceMode;
  /** @deprecated Migrated seamlessly to `mode: "always" | "smart"` */
  autoVoice?: boolean;
}

export interface FishTtsPersistedState {
  bots: Record<string, PersistedBotVoiceOverride>;
}

export interface FishVoiceSearchItem {
  id: string;
  title: string;
  languages: string[];
  taskCount: number;
  likeCount: number;
  author?: string;
}
