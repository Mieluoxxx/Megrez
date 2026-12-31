/**
 * Lightweight Cordis HTTP service built on `undici` (`fetch` + `ProxyAgent`),
 * replacing `@koishijs/plugin-http` and `@koishijs/plugin-proxy-agent`.
 */

import { Context, Service, symbols } from "cordis";
import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";

export interface HttpServiceConfig {
  proxyAgent?: string;
  timeout?: number;
  headers?: Record<string, string>;
}

export interface HttpRequestOptions {
  headers?: Record<string, string>;
  timeout?: number;
  responseType?: "arraybuffer" | "text" | "json" | "buffer";
  redirect?: "follow" | "manual" | "error";
  validateStatus?: (status: number) => boolean;
  params?: Record<string, string | number | boolean | undefined | null>;
  data?: unknown;
  proxyAgent?: string;
}

export interface HttpResponse<T = any> {
  status: number;
  statusText: string;
  headers: Headers;
  data: T;
  url: string;
}

export interface HttpCallable {
  <T = any>(
    method: string,
    url: string,
    options?: HttpRequestOptions,
  ): Promise<HttpResponse<T>>;
  get<T = any>(url: string, options?: HttpRequestOptions): Promise<T>;
  post<T = any>(
    url: string,
    data?: unknown,
    options?: HttpRequestOptions,
  ): Promise<T>;
  head(url: string, options?: HttpRequestOptions): Promise<Headers>;
}

declare module "cordis" {
  interface Context {
    http: HttpService;
  }
}

function appendParams(
  rawUrl: string,
  params?: Record<string, string | number | boolean | undefined | null>,
): string {
  if (!params) return rawUrl;
  const parsed = new URL(rawUrl);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    parsed.searchParams.set(k, String(v));
  }
  return parsed.toString();
}

export interface HttpService extends HttpCallable {}

export class HttpService extends Service<HttpServiceConfig> {
  private defaultDispatcher?: Dispatcher;

  constructor(ctx: Context, config: HttpServiceConfig = {}) {
    super(ctx, "http", true);
    this.config = config;
    const proxy = config.proxyAgent?.trim();
    if (proxy) {
      this.defaultDispatcher = new ProxyAgent(proxy);
    }
  }

  [symbols.invoke]<T = any>(
    method: string,
    url: string,
    options?: HttpRequestOptions,
  ): Promise<HttpResponse<T>> {
    return this.request<T>(method, url, options);
  }

  protected override async stop(): Promise<void> {
    if (this.defaultDispatcher && "close" in this.defaultDispatcher) {
      await (this.defaultDispatcher as ProxyAgent).close().catch(() => undefined);
    }
  }

  async request<T = any>(
    method: string,
    url: string,
    options: HttpRequestOptions = {},
  ): Promise<HttpResponse<T>> {
    const finalUrl = appendParams(url, options.params);
    const timeoutMs = options.timeout ?? this.config.timeout ?? 30_000;
    const controller = new AbortController();
    const timer =
      timeoutMs > 0
        ? setTimeout(() => controller.abort(), timeoutMs)
        : undefined;

    const headers: Record<string, string> = {
      ...(this.config.headers ?? {}),
      ...(options.headers ?? {}),
    };

    let body: any = undefined;
    if (
      options.data !== undefined &&
      method.toUpperCase() !== "GET" &&
      method.toUpperCase() !== "HEAD"
    ) {
      if (
        typeof options.data === "string" ||
        options.data instanceof Buffer ||
        options.data instanceof Uint8Array
      ) {
        body = options.data;
      } else {
        body = JSON.stringify(options.data);
        if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
          headers["content-type"] = "application/json";
        }
      }
    }

    let customDispatcher: ProxyAgent | undefined;
    const proxyOverride = options.proxyAgent?.trim();
    if (proxyOverride) {
      customDispatcher = new ProxyAgent(proxyOverride);
    }

    try {
      const res = await undiciFetch(finalUrl, {
        method: method.toUpperCase(),
        headers,
        body,
        redirect: options.redirect ?? "follow",
        signal: controller.signal,
        ...(customDispatcher
          ? { dispatcher: customDispatcher }
          : this.defaultDispatcher
            ? { dispatcher: this.defaultDispatcher }
            : {}),
      });

      const isValid = options.validateStatus
        ? options.validateStatus(res.status)
        : res.status >= 200 && res.status < 300;
      if (!isValid) {
        const err: any = new Error(
          `HTTP ${res.status} ${res.statusText} for ${method.toUpperCase()} ${finalUrl}`,
        );
        err.response = {
          status: res.status,
          statusText: res.statusText,
          headers: res.headers,
        };
        throw err;
      }

      let data: any;
      if (method.toUpperCase() === "HEAD") {
        data = undefined;
      } else if (options.responseType === "arraybuffer") {
        data = await res.arrayBuffer();
      } else if (options.responseType === "buffer") {
        data = Buffer.from(await res.arrayBuffer());
      } else if (options.responseType === "text") {
        data = await res.text();
      } else if (options.responseType === "json") {
        data = await res.json();
      } else {
        const ct = (res.headers.get("content-type") ?? "").toLowerCase();
        if (ct.includes("application/json") || ct.includes("+json")) {
          data = await res.json();
        } else {
          data = await res.text();
        }
      }

      return {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers as unknown as Headers,
        data: data as T,
        url: res.url || finalUrl,
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (customDispatcher) {
        await customDispatcher.close().catch(() => undefined);
      }
    }
  }

  async get<T = any>(url: string, options?: HttpRequestOptions): Promise<T> {
    const res = await this.request<T>("GET", url, options);
    return res.data;
  }

  async post<T = any>(
    url: string,
    data?: unknown,
    options?: HttpRequestOptions,
  ): Promise<T> {
    const res = await this.request<T>("POST", url, { ...options, data });
    return res.data;
  }

  async head(url: string, options?: HttpRequestOptions): Promise<Headers> {
    const res = await this.request("HEAD", url, options);
    return res.headers;
  }
}
