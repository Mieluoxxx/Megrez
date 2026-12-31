import type { FishAudioFormat, FishVoiceSearchItem } from "./types.js";

export interface SynthesizeRequest {
  text: string;
  referenceId?: string;
  model?: string;
  format?: FishAudioFormat;
  mp3Bitrate?: 64 | 128 | 192;
  speed?: number;
  volume?: number;
}

export interface SynthesizeResult {
  buffer: Buffer;
  format: FishAudioFormat;
  contentType: string;
  elapsedMs: number;
}

/**
 * Strip Markdown syntax, code blocks, and bare URLs so TTS only speaks clean natural words.
 * Preserves Fish Audio S3 inline emotion tags like `(sighing)` or `(laughing)`.
 */
export function sanitizeSpeechText(raw: string): string {
  let text = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^>\s?/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/g, "$1$2")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  // Avoid double spaces around CJK punctuation
  text = text.replace(/\s+([，。！？；：、])/g, "$1");
  return text;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export class FishAudioClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly defaultModel: string;
  private readonly timeoutMs: number;
  private readonly audioCache = new Map<
    string,
    { buffer: Buffer; format: FishAudioFormat; contentType: string; exp: number }
  >();
  private readonly inFlight = new Map<string, Promise<SynthesizeResult>>();
  private readonly voiceTitleCache = new Map<string, { title?: string; exp: number }>();

  constructor(opts: {
    apiKey?: string;
    baseUrl?: string;
    model?: string;
    timeoutMs?: number;
  }) {
    this.baseUrl = (opts.baseUrl?.trim() || "https://api.fish.audio").replace(
      /\/+$/,
      "",
    );
    this.apiKey =
      opts.apiKey?.trim() ||
      process.env.FISH_API_KEY?.trim() ||
      process.env.FISH_AUDIO_API_KEY?.trim() ||
      undefined;
    this.defaultModel = opts.model?.trim() || "s3-pro-free";
    this.timeoutMs = Math.max(5_000, opts.timeoutMs ?? 60_000);
  }

  get hasApiKey(): boolean {
    return Boolean(this.apiKey);
  }

  get model(): string {
    return this.defaultModel;
  }

  async synthesize(req: SynthesizeRequest): Promise<SynthesizeResult> {
    if (!this.apiKey) {
      throw new Error(
        "Fish Audio API Key 未配置：请在 ~/.megrez/megrez.yml 的 plugins.fish-tts.apiKey 填入 Key，或设置环境变量 FISH_API_KEY 后重启网关。",
      );
    }

    const cleanText = sanitizeSpeechText(req.text);
    if (!cleanText) {
      throw new Error("语音文本为空（过滤 Markdown/链接后无可朗读内容）。");
    }

    const model = req.model?.trim() || this.defaultModel;
    const format: FishAudioFormat = req.format ?? "mp3";
    const speed =
      typeof req.speed === "number" && Number.isFinite(req.speed)
        ? clamp(req.speed, 0.5, 2.0)
        : 1.0;
    const volume =
      typeof req.volume === "number" && Number.isFinite(req.volume)
        ? clamp(req.volume, -20, 20)
        : 0;

    const cacheKey = `${model}|${req.referenceId?.trim() || ""}|${format}|${format === "mp3" ? (req.mp3Bitrate ?? 128) : ""}|${speed}|${volume}|${cleanText}`;
    const now = Date.now();
    const cached = this.audioCache.get(cacheKey);
    if (cached && cached.exp > now) {
      this.audioCache.delete(cacheKey);
      this.audioCache.set(cacheKey, cached);
      return {
        buffer: cached.buffer,
        format: cached.format,
        contentType: cached.contentType,
        elapsedMs: 0,
      };
    }

    const existingFlight = this.inFlight.get(cacheKey);
    if (existingFlight) {
      return existingFlight;
    }

    // Note: intentionally omit `latency: "low"` so free tier `s3-pro-free` works without rejection.
    const body: Record<string, unknown> = {
      text: cleanText,
      format,
      normalize: true,
      prosody: {
        speed,
        volume,
      },
    };
    if (req.referenceId?.trim()) {
      body.reference_id = req.referenceId.trim();
    }
    if (format === "mp3") {
      body.mp3_bitrate = req.mp3Bitrate ?? 128;
    }

    const task = (async (): Promise<SynthesizeResult> => {
      const startedAt = Date.now();
      const res = await fetch(`${this.baseUrl}/v1/tts`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          model,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        const snippet = errText.trim().slice(0, 240);
        if (res.status === 401 || res.status === 403) {
          throw new Error(
            `Fish Audio 鉴权失败 (HTTP ${res.status})，请检查 FISH_API_KEY 是否有效${snippet ? `: ${snippet}` : ""}`,
          );
        }
        if (res.status === 402) {
          throw new Error(
            `Fish Audio 账户余额或套餐受限 (HTTP 402，当前模型=${model})${snippet ? `: ${snippet}` : ""}`,
          );
        }
        if (res.status === 429) {
          throw new Error(
            `Fish Audio 触发限流 (HTTP 429，模型=${model})，稍后再试${snippet ? `: ${snippet}` : ""}`,
          );
        }
        throw new Error(
          `Fish Audio TTS 请求失败 (HTTP ${res.status})${snippet ? `: ${snippet}` : ""}`,
        );
      }

      const arrayBuf = await res.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);
      if (buffer.byteLength < 128) {
        throw new Error(
          `Fish Audio 返回了异常过短的音频数据 (${buffer.byteLength} bytes)。`,
        );
      }

      const contentType = res.headers.get("content-type") || `audio/${format}`;
      // Cache compact voice clips (<= 384KB, up to 32 entries, 15-min TTL)
      if (buffer.byteLength <= 384 * 1024) {
        if (this.audioCache.size >= 32) {
          const oldest = this.audioCache.keys().next().value;
          if (oldest !== undefined) this.audioCache.delete(oldest);
        }
        this.audioCache.set(cacheKey, {
          buffer,
          format,
          contentType,
          exp: Date.now() + 15 * 60_000,
        });
      }

      return {
        buffer,
        format,
        contentType,
        elapsedMs: Date.now() - startedAt,
      };
    })().finally(() => {
      this.inFlight.delete(cacheKey);
    });

    this.inFlight.set(cacheKey, task);
    return task;
  }

  async searchVoices(query: string, limit = 8): Promise<FishVoiceSearchItem[]> {
    const url = new URL(`${this.baseUrl}/model`);
    if (query.trim()) {
      url.searchParams.set("title", query.trim());
    }
    url.searchParams.set("sort_by", "task_count");
    url.searchParams.set("page_number", "1");
    url.searchParams.set("page_size", String(clamp(limit, 1, 20)));

    const headers: Record<string, string> = {};
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const res = await fetch(url.toString(), {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(Math.min(this.timeoutMs, 15_000)),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(
        `Fish Audio 音色搜索失败 (HTTP ${res.status}): ${errText.slice(0, 160)}`,
      );
    }

    const payload = (await res.json()) as {
      items?: Array<{
        _id?: string;
        id?: string;
        title?: string;
        languages?: string[];
        task_count?: number;
        like_count?: number;
        author?: { nickname?: string };
      }>;
    };

    const items = Array.isArray(payload.items) ? payload.items : [];
    return items
      .map((item) => ({
        id: String(item._id ?? item.id ?? "").trim(),
        title: String(item.title ?? "(untitled)").trim(),
        languages: Array.isArray(item.languages)
          ? item.languages.map(String)
          : [],
        taskCount: typeof item.task_count === "number" ? item.task_count : 0,
        likeCount: typeof item.like_count === "number" ? item.like_count : 0,
        author: item.author?.nickname ? String(item.author.nickname) : undefined,
      }))
      .filter((x) => Boolean(x.id));
  }

  async getVoiceTitle(referenceId: string): Promise<string | undefined> {
    const id = referenceId.trim();
    if (!id) return undefined;
    const hit = this.voiceTitleCache.get(id);
    if (hit && hit.exp > Date.now()) return hit.title;
    try {
      const headers: Record<string, string> = {};
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }
      const res = await fetch(
        `${this.baseUrl}/model/${encodeURIComponent(id)}`,
        {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(8_000),
        },
      );
      if (!res.ok) return undefined;
      const data = (await res.json()) as { title?: string };
      const title =
        typeof data.title === "string" && data.title.trim()
          ? data.title.trim()
          : undefined;
      this.voiceTitleCache.set(id, { title, exp: Date.now() + 10 * 60_000 });
      return title;
    } catch {
      return undefined;
    }
  }
}
