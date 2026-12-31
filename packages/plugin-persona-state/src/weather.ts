import { Logger } from "@megrez/core";

import type { PersonaStateStore } from "./store.js";
import type {
  WeatherConditionId,
  WeatherConfig,
  WeatherSnapshot,
  WeatherTransitionKind,
} from "./types.js";

const logger = new Logger("persona-state:weather");

const DEFAULT_LOCATION = "北京";
const DEFAULT_COORDS = { lat: 39.9042, lon: 116.4074 };

const BUILTIN_CITY_COORDS: Record<string, { name: string; lat: number; lon: number }> = {
  南京: { name: "南京", lat: 32.0617, lon: 118.7778 },
  nanjing: { name: "南京", lat: 32.0617, lon: 118.7778 },
  上海: { name: "上海", lat: 31.2304, lon: 121.4737 },
  shanghai: { name: "上海", lat: 31.2304, lon: 121.4737 },
  北京: { name: "北京", lat: 39.9042, lon: 116.4074 },
  beijing: { name: "北京", lat: 39.9042, lon: 116.4074 },
  杭州: { name: "杭州", lat: 30.2741, lon: 120.1551 },
  hangzhou: { name: "杭州", lat: 30.2741, lon: 120.1551 },
  苏州: { name: "苏州", lat: 31.2989, lon: 120.5853 },
  suzhou: { name: "苏州", lat: 31.2989, lon: 120.5853 },
  深圳: { name: "深圳", lat: 22.5431, lon: 114.0579 },
  shenzhen: { name: "深圳", lat: 22.5431, lon: 114.0579 },
  广州: { name: "广州", lat: 23.1291, lon: 113.2644 },
  guangzhou: { name: "广州", lat: 23.1291, lon: 113.2644 },
  成都: { name: "成都", lat: 30.5728, lon: 104.0668 },
  chengdu: { name: "成都", lat: 30.5728, lon: 104.0668 },
  tokyo: { name: "东京", lat: 35.6762, lon: 139.6503 },
  东京: { name: "东京", lat: 35.6762, lon: 139.6503 },
};

function mapWmoCode(code: number): { id: WeatherConditionId; label: string } {
  if (code === 0) return { id: "clear", label: "晴朗" };
  if (code === 1) return { id: "clear", label: "晴间少云" };
  if (code === 2) return { id: "cloudy", label: "多云" };
  if (code === 3) return { id: "cloudy", label: "阴天" };
  if (code === 45 || code === 48) return { id: "fog", label: "雾天" };
  if (code >= 51 && code <= 57) return { id: "rain", label: "毛毛雨" };
  if (code === 61 || code === 80) return { id: "rain", label: "小雨" };
  if (code === 63 || code === 81) return { id: "rain", label: "中雨" };
  if (code === 65 || code === 66 || code === 67 || code === 82) {
    return { id: "heavy_rain", label: "大雨" };
  }
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) {
    return { id: "snow", label: "降雪" };
  }
  if (code >= 95 && code <= 99) return { id: "storm", label: "雷暴" };
  return { id: "cloudy", label: "多云" };
}

function isRainy(c: WeatherConditionId): boolean {
  return c === "rain" || c === "heavy_rain" || c === "storm";
}

function normalizeConditionId(raw: string): WeatherConditionId {
  switch (raw) {
    case "clear":
    case "cloudy":
    case "fog":
    case "rain":
    case "heavy_rain":
    case "storm":
    case "snow":
      return raw;
    default:
      return "cloudy";
  }
}

function normalizeTransition(raw: string): WeatherTransitionKind {
  switch (raw) {
    case "just_rained":
    case "rain_stopped":
    case "just_snowed":
    case "temp_drop":
      return raw;
    default:
      return "steady";
  }
}

function conditionLabelFromId(id: WeatherConditionId): string {
  switch (id) {
    case "clear":
      return "晴朗";
    case "cloudy":
      return "多云/阴";
    case "fog":
      return "雾天";
    case "rain":
      return "下雨";
    case "heavy_rain":
      return "大雨";
    case "storm":
      return "雷暴";
    case "snow":
      return "下雪";
  }
}

/**
 * Real-world weather state machine backed by Open-Meteo (free, zero API key) + SQLite.
 *
 * Tracks weather conditions, thermal/wind feel, and state transitions (`just_rained`,
 * `rain_stopped`, `just_snowed`, `temp_drop`, `steady`) with background polling so
 * live chat turns read synchronously in 0ms without ever blocking replies.
 */
export class WeatherTracker {
  readonly enabled: boolean;
  readonly harshWeatherExtraCost: number;
  private readonly defaultLocation: string;
  private readonly explicitLat?: number;
  private readonly explicitLon?: number;
  private readonly refreshIntervalMs: number;
  private readonly transitionTtlMs: number;
  private readonly timeoutMs: number;
  private readonly storeKey = "default";
  private readonly overrideKey = "override_location";
  private readonly maxStaleMs = 6 * 60 * 60 * 1000;
  private timer: ReturnType<typeof setInterval> | null = null;
  private cached: WeatherSnapshot | null = null;
  private refreshing = false;
  private stopped = false;
  private generation = 0;

  constructor(
    private readonly store: PersonaStateStore,
    cfg: WeatherConfig = {},
  ) {
    this.enabled = cfg.enabled !== false;
    this.defaultLocation = cfg.location?.trim() || DEFAULT_LOCATION;
    this.explicitLat = cfg.latitude;
    this.explicitLon = cfg.longitude;
    this.refreshIntervalMs = Math.max(5, cfg.refreshIntervalMin ?? 30) * 60_000;
    this.transitionTtlMs = Math.max(10, cfg.transitionTtlMin ?? 45) * 60_000;
    this.harshWeatherExtraCost = Math.max(0, cfg.harshWeatherExtraCost ?? 1);
    this.timeoutMs = Math.max(2000, cfg.timeoutMs ?? 8000);
  }

  start(): void {
    if (!this.enabled) return;
    this.stopped = false;
    // Hydrate from SQLite only if fresh enough AND matches active configured/overridden location
    const stored = this.store.getWeatherState(this.storeKey);
    const override = this.store.getWeatherState(this.overrideKey);
    const activeTargetLoc = override?.location || this.defaultLocation;
    if (
      stored &&
      stored.location === activeTargetLoc &&
      Date.now() - stored.updatedAt <= this.maxStaleMs
    ) {
      this.cached = this.buildSnapshot(
        stored.location,
        normalizeConditionId(stored.condition),
        conditionLabelFromId(normalizeConditionId(stored.condition)),
        stored.tempC,
        stored.apparentC,
        stored.humidity,
        stored.windKmh,
        stored.transitionUntil > Date.now()
          ? normalizeTransition(stored.transition)
          : "steady",
        stored.updatedAt,
      );
    }

    // Trigger immediate async refresh (non-blocking) + periodic polling
    void this.refresh().catch(() => undefined);
    this.timer = setInterval(() => {
      void this.refresh().catch(() => undefined);
    }, this.refreshIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Zero-latency synchronous read for hot chat path. */
  getCurrent(now = Date.now()): WeatherSnapshot | null {
    if (!this.enabled) return null;
    if (!this.cached) return null;
    if (now - this.cached.updatedAt > this.maxStaleMs) {
      return null;
    }

    // Expire transient transition flag once TTL passes
    const stored = this.store.getWeatherState(this.storeKey);
    if (
      stored &&
      this.cached.transition !== "steady" &&
      stored.transitionUntil <= now
    ) {
      this.cached = this.buildSnapshot(
        this.cached.location,
        this.cached.condition,
        this.cached.conditionLabel,
        this.cached.tempC,
        this.cached.apparentC,
        this.cached.humidity,
        this.cached.windKmh,
        "steady",
        this.cached.updatedAt,
      );
    }
    return this.cached;
  }

  private async resolveCoords(
    location: string,
  ): Promise<{ name: string; lat: number; lon: number }> {
    const clean = location.trim();
    const lower = clean.toLowerCase();
    if (BUILTIN_CITY_COORDS[clean] || BUILTIN_CITY_COORDS[lower]) {
      return BUILTIN_CITY_COORDS[clean] ?? BUILTIN_CITY_COORDS[lower]!;
    }

    const url = new URL("https://geocoding-api.open-meteo.com/v1/search");
    url.searchParams.set("name", clean);
    url.searchParams.set("count", "1");
    url.searchParams.set("language", "zh");
    const res = await fetch(url.toString(), {
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Open-Meteo geocoding HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      results?: Array<{ name?: string; latitude?: number; longitude?: number }>;
    };
    const hit = data.results?.[0];
    if (
      !hit ||
      typeof hit.latitude !== "number" ||
      typeof hit.longitude !== "number"
    ) {
      throw new Error(`未能解析城市「${clean}」的坐标。`);
    }
    return {
      name: hit.name?.trim() || clean,
      lat: hit.latitude,
      lon: hit.longitude,
    };
  }

  async setLocation(location: string): Promise<WeatherSnapshot> {
    const gen = ++this.generation;
    const coords = await this.resolveCoords(location);
    if (this.stopped || gen !== this.generation) {
      throw new Error("Weather location update superseded.");
    }
    // Persist explicit runtime override so `/persona weather <city>` survives restarts
    this.store.saveWeatherState({
      key: this.overrideKey,
      location: coords.name,
      latitude: coords.lat,
      longitude: coords.lon,
      condition: "cloudy",
      prevCondition: "cloudy",
      tempC: 0,
      apparentC: 0,
      humidity: 0,
      windKmh: 0,
      transition: "steady",
      transitionUntil: 0,
      updatedAt: Date.now(),
    });
    return this.fetchAndPersist(coords.name, coords.lat, coords.lon, true, gen);
  }

  async refresh(): Promise<WeatherSnapshot | null> {
    if (!this.enabled || this.stopped || this.refreshing) return this.cached;
    this.refreshing = true;
    const gen = this.generation;
    try {
      const override = this.store.getWeatherState(this.overrideKey);
      const stored = this.store.getWeatherState(this.storeKey);
      let name = override?.location || this.defaultLocation;
      let lat =
        override?.latitude ??
        (stored && stored.location === name ? stored.latitude : this.explicitLat);
      let lon =
        override?.longitude ??
        (stored && stored.location === name ? stored.longitude : this.explicitLon);

      if (typeof lat !== "number" || typeof lon !== "number") {
        try {
          const resolved = await this.resolveCoords(name);
          name = resolved.name;
          lat = resolved.lat;
          lon = resolved.lon;
        } catch {
          name = DEFAULT_LOCATION;
          lat = DEFAULT_COORDS.lat;
          lon = DEFAULT_COORDS.lon;
        }
      }

      if (this.stopped || gen !== this.generation) return this.cached;
      return await this.fetchAndPersist(name, lat, lon, false, gen);
    } catch (err) {
      logger.warn(
        `Weather refresh failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return this.cached;
    } finally {
      this.refreshing = false;
    }
  }

  private async fetchAndPersist(
    location: string,
    lat: number,
    lon: number,
    resetTransition: boolean,
    gen: number,
  ): Promise<WeatherSnapshot> {
    const url = new URL("https://api.open-meteo.com/v1/forecast");
    url.searchParams.set("latitude", String(lat));
    url.searchParams.set("longitude", String(lon));
    url.searchParams.set(
      "current",
      "temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day",
    );
    url.searchParams.set("timezone", "auto");

    const res = await fetch(url.toString(), {
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`Open-Meteo forecast HTTP ${res.status}`);
    }
    const data = (await res.json()) as {
      current?: {
        temperature_2m?: number;
        apparent_temperature?: number;
        relative_humidity_2m?: number;
        weather_code?: number;
        wind_speed_10m?: number;
      };
    };
    const cur = data.current;
    if (!cur || typeof cur.temperature_2m !== "number") {
      throw new Error("Open-Meteo returned empty current weather");
    }

    const mapped = mapWmoCode(cur.weather_code ?? 2);
    const tempC = Number(cur.temperature_2m.toFixed(1));
    const apparentC = Number((cur.apparent_temperature ?? tempC).toFixed(1));
    const humidity = Math.round(cur.relative_humidity_2m ?? 50);
    const windKmh = Number((cur.wind_speed_10m ?? 0).toFixed(1));
    const now = Date.now();

    const prev = resetTransition ? null : this.store.getWeatherState(this.storeKey);
    const prevCond = prev ? normalizeConditionId(prev.condition) : mapped.id;

    // Detect meaningful weather transitions (only when city didn't change)
    let transition: WeatherTransitionKind = "steady";
    let transitionUntil = 0;

    if (prev && prev.location === location) {
      if (!isRainy(prevCond) && isRainy(mapped.id)) {
        transition = "just_rained";
        transitionUntil = now + this.transitionTtlMs;
      } else if (isRainy(prevCond) && !isRainy(mapped.id)) {
        transition = "rain_stopped";
        transitionUntil = now + this.transitionTtlMs;
      } else if (prevCond !== "snow" && mapped.id === "snow") {
        transition = "just_snowed";
        transitionUntil = now + this.transitionTtlMs;
      } else if (prev.tempC - tempC >= 5) {
        transition = "temp_drop";
        transitionUntil = now + this.transitionTtlMs;
      } else if (prev.transitionUntil > now && prev.transition !== "steady") {
        // Keep active transition until TTL expires
        transition = normalizeTransition(prev.transition);
        transitionUntil = prev.transitionUntil;
      }
    }

    if (this.stopped || gen !== this.generation) {
      return (
        this.cached ??
        this.buildSnapshot(
          location,
          mapped.id,
          mapped.label,
          tempC,
          apparentC,
          humidity,
          windKmh,
          transition,
          now,
        )
      );
    }

    this.store.saveWeatherState({
      key: this.storeKey,
      location,
      latitude: lat,
      longitude: lon,
      condition: mapped.id,
      prevCondition: prevCond,
      tempC,
      apparentC,
      humidity,
      windKmh,
      transition,
      transitionUntil,
      updatedAt: now,
    });

    this.cached = this.buildSnapshot(
      location,
      mapped.id,
      mapped.label,
      tempC,
      apparentC,
      humidity,
      windKmh,
      transition,
      now,
    );
    return this.cached;
  }

  private buildSnapshot(
    location: string,
    condition: WeatherConditionId,
    conditionLabel: string,
    tempC: number,
    apparentC: number,
    humidity: number,
    windKmh: number,
    transition: WeatherTransitionKind,
    updatedAt: number,
  ): WeatherSnapshot {
    const thermalTag: "cold" | "hot" | undefined =
      apparentC <= 6 ? "cold" : apparentC >= 32 ? "hot" : undefined;
    const windy = windKmh >= 28;
    const isHarsh =
      condition === "heavy_rain" ||
      condition === "storm" ||
      condition === "snow" ||
      apparentC <= 2 ||
      apparentC >= 35;

    const extras: string[] = [];
    if (thermalTag === "cold") extras.push("天偏冷");
    if (thermalTag === "hot") extras.push("闷热");
    if (windy) extras.push("风挺大");
    const extraStr = extras.length > 0 ? `（${extras.join("、")}）` : "";

    let transitionNote = "";
    if (transition === "just_rained") {
      transitionNote = " 刚起雨不久，跟主管聊到出门或日常时可自然顺嘴提一句带伞/关窗。";
    } else if (transition === "rain_stopped") {
      transitionNote = " 刚才的雨刚停，气氛稍微清爽些。";
    } else if (transition === "just_snowed") {
      transitionNote = " 窗外刚飘起雪，难得一见，可自然轻带一笔。";
    } else if (transition === "temp_drop") {
      transitionNote = " 降温挺明显的，跟主管顺嘴可提醒加件外套或喝热的。";
    }

    const steadyRule = transitionNote
      ? transitionNote
      : " 平稳天气仅作自然背景感知，切勿每句话都像天气预报一样硬提天气，只在聊到出门、穿衣、喝热饮或窗外时自然带过。";

    const ownerHint = `${location}当前${conditionLabel} ${Math.round(tempC)}°C（体感 ${Math.round(apparentC)}°C）${extraStr}。${steadyRule}`;

    const memberHint = isHarsh
      ? `你这边（${location}）外面${conditionLabel}${extraStr}，语气可带一点点真实的天气体感氛围，但不要假装和群友在同一座城市，也别主动播报天气。`
      : undefined;

    return {
      location,
      condition,
      conditionLabel,
      tempC,
      apparentC,
      humidity,
      windKmh,
      isHarsh,
      thermalTag,
      windy,
      transition,
      updatedAt,
      ownerHint,
      memberHint,
    };
  }
}
