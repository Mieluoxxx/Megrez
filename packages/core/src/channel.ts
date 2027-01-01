/**
 * Lightweight native Cordis channel, session, middleware, and command runtime
 * replacing Koishi & Satori's Bot/Adapter/Session/Command stack.
 */

import { Context, Logger } from "cordis";
import { SessionContext } from "./agent/session-context.js";
import { bindToolPublishers } from "./agent/host.js";
import { PromptRegistry } from "./agent/prompt-registry.js";
import { ToolRegistry } from "./agent/tool-registry.js";

import { Element, h, type Fragment } from "./elements.js";

const channelLogger = new Logger("megrez:channel");

export namespace Universal {
  export enum Status {
    OFFLINE = 0,
    ONLINE = 1,
    CONNECT = 2,
    DISCONNECT = 3,
    RECONNECT = 4,
  }

  export namespace Channel {
    export enum Type {
      TEXT = 0,
      DIRECT = 1,
      CATEGORY = 2,
      VOICE = 3,
    }
  }

  export interface Channel {
    id: string;
    type: Channel.Type;
    name?: string;
  }

  export interface User {
    id: string;
    name?: string;
    nick?: string;
    avatar?: string;
    isBot?: boolean;
  }

  export interface Guild {
    id: string;
    name?: string;
    avatar?: string;
  }

  export interface GuildMember {
    user?: User;
    nick?: string;
    avatar?: string;
    joinedAt?: number;
    roles?: Array<string | { id: string; name?: string }>;
  }

  export interface Message {
    id?: string;
    content?: string;
    elements?: Element[];
    channel?: Channel;
    guild?: Guild;
    user?: User;
    member?: GuildMember;
    quote?: Message;
    timestamp?: number;
    createdAt?: number;
    updatedAt?: number;
  }

  export interface List<T> {
    data: T[];
    next?: string;
  }

  export interface SendOptions {
    session?: Session;
    [key: string]: unknown;
  }

  export interface Event {
    id?: number;
    type?: string;
    subtype?: string;
    platform?: string;
    selfId?: string;
    timestamp?: number;
    channel?: Partial<Channel>;
    guild?: Partial<Guild>;
    user?: Partial<User>;
    member?: Partial<GuildMember>;
    message?: Partial<Message>;
    operator?: Partial<User>;
    [key: string]: unknown;
  }
}

export interface StrippedContent {
  readonly originalText: string;
  content: string;
  appel: boolean;
  hasAt: boolean;
  atSelf: boolean;
  prefix: string | null;
}

export interface ReplyAddress {
  platform: string;
  accountId: string;
  channelId: string;
  threadId?: string;
  userId?: string;
  messageId?: string;
}

export interface TurnSignal {
  action: "wake" | "suppress" | "reject";
  reason: string;
  bypassMention?: boolean;
  botId?: string;
  ambient?: Array<{ id: string; sender: string; line: string }>;
  recentGroupLines?: string[];
}

export interface TurnSignalState {
  rejected: boolean;
  suppressed: boolean;
  wake?: TurnSignal;
}

export function accountRoomId(
  platform: string,
  accountId: string,
  channelId: string,
): string {
  return `${platform}:${accountId}:${channelId}`;
}

export interface SessionArgv {
  command?: Command;
  name?: string;
  args: string[];
  source: string;
}

export interface CommandArgv {
  session?: Session;
  args: string[];
  source: string;
}

export type CommandAction = (
  argv: CommandArgv,
  ...args: any[]
) => Promise<Fragment | void> | Fragment | void;

export type Next = (
  callback?: (next: Next) => Promise<Fragment | void> | Fragment | void,
) => Promise<Fragment | void>;

export type Middleware = (
  session: Session,
  next: Next,
) => Promise<Fragment | void> | Fragment | void;

export interface MegrezContextOptions {
  prefix?: string[];
  nickname?: string[];
  minSimilarity?: number;
}

interface ParsedCommandDef {
  name: string;
  variadic: boolean;
  argCount: number;
}

function parseCommandDef(def: string): ParsedCommandDef {
  const tokens = def.trim().split(/\s+/).filter(Boolean);
  const name = (tokens[0] ?? "").trim();
  const argTokens = tokens.slice(1);
  const variadic = argTokens.some((t) => t.includes("..."));
  return { name, variadic, argCount: argTokens.length };
}

export class Command {
  readonly name: string;
  readonly description: string;
  readonly aliases = new Set<string>();
  private readonly variadic: boolean;
  private readonly argCount: number;
  private handler?: CommandAction;

  constructor(
    private readonly registry: CommandRegistry,
    private readonly ownerCtx: Context,
    def: string,
    description = "",
  ) {
    const parsed = parseCommandDef(def);
    this.name = parsed.name;
    this.variadic = parsed.variadic;
    this.argCount = parsed.argCount;
    this.description = description;
  }

  alias(...names: string[]): this {
    for (const raw of names) {
      const clean = raw.trim().replace(/^\/+/, "");
      if (clean) this.aliases.add(clean);
    }
    return this;
  }



  action(fn: CommandAction): this {
    this.handler = fn;
    return this;
  }

  subcommand(def: string, description = ""): Command {
    const trimmed = def.trim();
    const resolvedDef = trimmed.startsWith(".")
      ? `${this.name}${trimmed}`
      : trimmed.startsWith(`${this.name}.`) || trimmed.startsWith(`${this.name} `)
        ? trimmed
        : `${this.name}.${trimmed}`;
    return this.registry.register(this.ownerCtx, resolvedDef, description);
  }

  matchesName(candidate: string): boolean {
    const lower = candidate.toLowerCase();
    if (this.name.toLowerCase() === lower) return true;
    for (const a of this.aliases) {
      if (a.toLowerCase() === lower) return true;
    }
    return false;
  }

  parseArgs(rest: string): string[] {
    const trimmed = rest.trim();
    if (!trimmed) return [];
    if (this.variadic) {
      return trimmed.split(/\s+/).filter(Boolean);
    }
    if (this.argCount <= 1) {
      return [trimmed];
    }
    // Split up to `argCount - 1` tokens and keep the tail intact for `:text`
    const parts: string[] = [];
    let cursor = trimmed;
    for (let i = 0; i < this.argCount - 1; i += 1) {
      const m = /^(\S+)(?:\s+([\s\S]*))?$/.exec(cursor);
      if (!m) break;
      parts.push(m[1]!);
      cursor = (m[2] ?? "").trim();
      if (!cursor) break;
    }
    if (cursor) parts.push(cursor);
    return parts;
  }

  async invoke(session: Session, args: string[], source: string): Promise<Fragment | void> {
    if (!this.handler) return;
    return await this.handler(
      { session, args, source },
      ...args,
    );
  }
}

export class CommandRegistry {
  private readonly commands = new Map<string, Command>();

  register(ctx: Context, def: string, description = ""): Command {
    const cmd = new Command(this, ctx, def, description);
    this.commands.set(cmd.name.toLowerCase(), cmd);
    ctx.on("dispose", () => {
      if (this.commands.get(cmd.name.toLowerCase()) === cmd) {
        this.commands.delete(cmd.name.toLowerCase());
      }
    });
    return cmd;
  }

  list(): Command[] {
    return Array.from(this.commands.values());
  }

  resolve(
    rawText: string,
    prefixes: string[],
    requirePrefix = true,
  ): { command: Command; args: string[]; name: string; source: string } | null {
    const trimmed = rawText.trim();
    if (!trimmed) return null;

    let body = trimmed;
    let matchedPrefix = false;
    for (const p of prefixes) {
      if (p && body.startsWith(p)) {
        body = body.slice(p.length).trimStart();
        matchedPrefix = true;
        break;
      }
    }
    if (requirePrefix && prefixes.length > 0 && !matchedPrefix) {
      return null;
    }
    if (!body) return null;

    const m = /^([^\s]+)(?:\s+([\s\S]*))?$/.exec(body);
    if (!m) return null;
    const token = m[1]!;
    const rest = m[2] ?? "";

    // Prefer exact name or alias match
    for (const cmd of this.commands.values()) {
      if (cmd.matchesName(token)) {
        return {
          command: cmd,
          name: cmd.name,
          args: cmd.parseArgs(rest),
          source: trimmed,
        };
      }
    }
    return null;
  }

  async execute(session: Session, cmdline: string): Promise<Fragment | void> {
    const resolved = this.resolve(cmdline, [], false);
    if (!resolved) return;
    return await resolved.command.invoke(session, resolved.args, resolved.source);
  }
}

interface MiddlewareEntry {
  fn: Middleware;
  prepend: boolean;
}

export class ChannelRuntime {
  readonly bots: Bot[] = [];
  readonly commands = new CommandRegistry();
  readonly prefixes: string[];
  readonly nicknames: string[];
  private readonly middlewares: MiddlewareEntry[] = [];

  constructor(options: MegrezContextOptions = {}) {
    this.prefixes = options.prefix ?? ["/"];
    this.nicknames = (options.nickname ?? []).filter(Boolean);
  }

  addMiddleware(ctx: Context, fn: Middleware, prepend = false): () => void {
    const entry: MiddlewareEntry = { fn, prepend };
    if (prepend) {
      let insertIdx = 0;
      while (
        insertIdx < this.middlewares.length &&
        this.middlewares[insertIdx]!.prepend
      ) {
        insertIdx += 1;
      }
      this.middlewares.splice(insertIdx, 0, entry);
    } else {
      this.middlewares.push(entry);
    }
    const dispose = () => {
      const idx = this.middlewares.indexOf(entry);
      if (idx >= 0) this.middlewares.splice(idx, 1);
    };
    ctx.on("dispose", dispose);
    return dispose;
  }

  prepareSession(session: Session): void {
    const elements =
      session.elements && session.elements.length > 0
        ? session.elements
        : typeof session.content === "string" && session.content
          ? h.parse(session.content)
          : [];
    session.elements = elements;

    // Compute `stripped` if not already explicitly populated by the adapter
    if (!session.stripped) {
      let hasAt = false;
      let atSelf = false;
      const textParts: string[] = [];

      for (const el of elements) {
        if (el.type === "at") {
          hasAt = true;
          if (session.selfId && String(el.attrs?.id ?? "") === String(session.selfId)) {
            atSelf = true;
            continue;
          }
          continue;
        }
        if (el.type === "text") {
          textParts.push(String(el.attrs?.content ?? ""));
        }
      }

      const originalText = textParts.join("").trim();
      let strippedText = originalText;
      let appel = atSelf;

      if (!appel && strippedText && this.nicknames.length > 0) {
        const lower = strippedText.toLowerCase();
        for (const nick of this.nicknames) {
          const nl = nick.toLowerCase();
          if (lower.startsWith(nl)) {
            const after = strippedText.slice(nick.length);
            if (!after || /^[\s,，:：、!！?？]/.test(after)) {
              appel = true;
              strippedText = after.replace(/^[\s,，:：、]+/, "").trim();
              break;
            }
          }
        }
      }

      let prefix: string | null = null;
      for (const p of this.prefixes) {
        if (p && strippedText.startsWith(p)) {
          prefix = p;
          break;
        }
      }

      session.stripped = {
        originalText,
        content: strippedText,
        appel,
        hasAt,
        atSelf,
        prefix,
      };
    } else if (session.stripped.prefix === undefined || session.stripped.prefix === null) {
      const text = session.stripped.content ?? "";
      for (const p of this.prefixes) {
        if (p && text.startsWith(p)) {
          session.stripped.prefix = p;
          break;
        }
      }
    }

    // Pre-match commands so middlewares can inspect `session.argv?.command`
    const candidateText = (session.stripped?.content ?? session.content ?? "").trim();
    const matched = this.commands.resolve(candidateText, this.prefixes, true);
    if (matched) {
      session.argv = {
        command: matched.command,
        name: matched.name,
        args: matched.args,
        source: matched.source,
      };
    }
  }

  async dispatch(session: Session): Promise<void> {
    if (session.type && session.type !== "message") {
      return;
    }

    this.prepareSession(session);

    const prepended = this.middlewares.filter((m) => m.prepend).map((m) => m.fn);
    const normal = this.middlewares.filter((m) => !m.prepend).map((m) => m.fn);

    // Command runner sits between `prepend` middlewares (security/guards/enhancers)
    // and regular middlewares (default LLM fallback).
    const commandStep: Middleware = async (sess, next) => {
      const argv = sess.argv;
      if (argv?.command) {
        if (sess.evaluateTurnSignals().rejected) return;
        const result = await argv.command.invoke(sess, argv.args, argv.source);
        if (result !== undefined && result !== null && result !== "") {
          await sess.send(result);
        }
        return;
      }
      return next();
    };

    const chain: Middleware[] = [...prepended, commandStep, ...normal];
    const postCallbacks: Array<
      (next: Next) => Promise<Fragment | void> | Fragment | void
    > = [];

    const runAt = async (index: number): Promise<Fragment | void> => {
      if (index >= chain.length) {
        // Run any deferred callbacks registered via `next(cb)`
        let cbIdx = 0;
        const runCb = async (): Promise<Fragment | void> => {
          if (cbIdx >= postCallbacks.length) return;
          const cb = postCallbacks[cbIdx++]!;
          return await cb(runCb);
        };
        return await runCb();
      }
      const fn = chain[index]!;
      const next: Next = async (cb) => {
        if (cb) postCallbacks.push(cb);
        return await runAt(index + 1);
      };
      const out = await fn(session, next);
      if (out !== undefined && out !== null && out !== "") {
        await session.send(out);
      }
      return;
    };

    try {
      await runAt(0);
    } catch (err) {
      channelLogger.error(
        `Middleware dispatch error (${session.platform}/${session.channelId ?? "unknown"}): ${
          err instanceof Error ? err.stack ?? err.message : String(err)
        }`,
      );
    }
  }
}

export class Session {
  readonly bot: Bot;
  readonly ctx: Context;
  readonly event: Universal.Event;
  type: string;
  subtype?: string;
  platform: string;
  selfId: string;
  timestamp: number;
  userId: string;
  username: string;
  channelId: string;
  guildId?: string;
  messageId?: string;
  isDirect: boolean;
  content: string;
  elements: Element[];
  author?: Universal.User & Universal.GuildMember;
  quote?: Universal.Message;
  stripped?: StrippedContent;
  argv?: SessionArgv;
  locales?: string[];
  megrezGroupPolicy?: "mention" | "always";
  megrezDefaultBot?: string;
  verifiedOwner = false;
  threadId?: string;
  readonly turnSignals: TurnSignal[] = [];
  private turnPolicyGate?: () => boolean;

  constructor(bot: Bot, event: Universal.Event = {}) {
    this.bot = bot;
    this.ctx = bot.ctx;
    this.event = event;
    this.type = event.type ?? "message";
    this.subtype = event.subtype;
    this.platform = event.platform ?? bot.platform;
    this.selfId = event.selfId ?? bot.selfId;
    this.timestamp = event.timestamp ?? Date.now();
    this.userId = event.user?.id ?? "";
    this.username =
      event.member?.nick ?? event.user?.nick ?? event.user?.name ?? this.userId;
    this.channelId = event.channel?.id ?? "";
    this.guildId = event.guild?.id;
    this.messageId = event.message?.id;
    this.isDirect =
      event.channel?.type === Universal.Channel.Type.DIRECT || !event.guild?.id;
    this.elements = event.message?.elements ? [...event.message.elements] : [];
    this.content =
      event.message?.content ??
      this.elements.map((e) => e.toString()).join("");
    this.author = {
      ...(event.user ?? { id: this.userId }),
      ...(event.member ?? {}),
      id: event.user?.id ?? this.userId,
    };
    this.quote = event.message?.quote;
    const threadRaw = (event as { threadId?: unknown }).threadId;
    this.threadId =
      threadRaw === undefined || threadRaw === null || threadRaw === ""
        ? undefined
        : String(threadRaw);
  }

  signalTurn(signal: TurnSignal): void {
    this.turnSignals.push(signal);
  }

  setTurnPolicyGate(gate: () => boolean): void {
    this.turnPolicyGate = gate;
  }

  runTurnPolicyGate(): boolean {
    return this.turnPolicyGate ? this.turnPolicyGate() : true;
  }

  evaluateTurnSignals(): TurnSignalState {
    let rejected = false;
    let suppressed = false;
    let wake: TurnSignal | undefined;
    for (const signal of this.turnSignals) {
      if (signal.action === "reject") rejected = true;
      else if (signal.action === "suppress") suppressed = true;
      else if (!wake) wake = signal;
    }
    return {
      rejected,
      suppressed,
      ...(wake && !rejected && !suppressed ? { wake } : {}),
    };
  }

  get replyAddress(): ReplyAddress {
    return {
      platform: this.platform,
      accountId: this.selfId,
      channelId: this.channelId,
      ...(this.threadId ? { threadId: this.threadId } : {}),
      ...(this.userId ? { userId: this.userId } : {}),
      ...(this.messageId ? { messageId: this.messageId } : {}),
    };
  }

  async send(fragment: Fragment, options?: Universal.SendOptions): Promise<string[]> {
    return await this.bot.sendMessage(
      this.channelId,
      fragment,
      this.guildId,
      { ...options, session: this },
    );
  }



  async execute(cmdline: string): Promise<Fragment | void> {
    const rt = getChannelRuntime(this.ctx);
    const out = await rt.commands.execute(this, cmdline);
    if (out !== undefined && out !== null && out !== "") {
      return out;
    }
    return undefined;
  }
}

export class Bot<C extends Context = Context, T = any> {
  readonly ctx: C;
  readonly config: T;
  platform = "unknown";
  selfId = "";
  status: Universal.Status = Universal.Status.OFFLINE;
  user: Universal.User = { id: "" };
  isActive = true;

  constructor(ctx: C, config: T, platform?: string) {
    this.ctx = ctx;
    this.config = config;
    if (platform) this.platform = platform;
    const rt = getChannelRuntime(ctx);
    rt.bots.push(this as unknown as Bot);
    ctx.on("dispose", () => {
      this.isActive = false;
      this.status = Universal.Status.OFFLINE;
      const idx = rt.bots.indexOf(this as unknown as Bot);
      if (idx >= 0) rt.bots.splice(idx, 1);
    });
  }

  get isConnected(): boolean {
    return this.isActive && this.status === Universal.Status.ONLINE;
  }

  protected assertConnected(): void {
    if (!this.isConnected) {
      throw new Error(
        `Channel bot ${this.platform}:${this.selfId} is offline or disposed.`,
      );
    }
  }

  online(): void {
    if (!this.isActive) return;
    this.status = Universal.Status.ONLINE;
  }

  offline(): void {
    this.status = Universal.Status.OFFLINE;
  }

  async start(): Promise<void> {
    this.online();
  }

  async stop(): Promise<void> {
    this.offline();
  }

  async dispose(): Promise<void> {
    this.isActive = false;
    await this.stop();
    const rt = getChannelRuntime(this.ctx);
    const idx = rt.bots.indexOf(this as unknown as Bot);
    if (idx >= 0) rt.bots.splice(idx, 1);
  }

  session(event: Universal.Event = {}): Session {
    return this.createSession(event);
  }

  createSession(event: Universal.Event = {}): Session {
    return new Session(this as unknown as Bot, {
      platform: this.platform,
      selfId: this.selfId,
      ...event,
    });
  }

  dispatch(session: Session): void {
    const rt = getChannelRuntime(this.ctx);
    void rt.dispatch(session);
  }

  async sendMessage(
    _channelId: string,
    _content: Fragment,
    _guildId?: string,
    _options?: Universal.SendOptions,
  ): Promise<string[]> {
    this.assertConnected();
    throw new Error(`sendMessage is not implemented on platform "${this.platform}"`);
  }

  async sendPrivateMessage(
    userId: string,
    content: Fragment,
    _guildId?: string,
    options?: Universal.SendOptions,
  ): Promise<string[]> {
    return await this.sendMessage(`private:${userId}`, content, undefined, options);
  }

  async deleteMessage(_channelId: string, _messageId: string): Promise<void> {
    throw new Error(`deleteMessage is not implemented on platform "${this.platform}"`);
  }

  async getMessage(_channelId: string, _messageId: string): Promise<Universal.Message> {
    throw new Error(`getMessage is not implemented on platform "${this.platform}"`);
  }

  async getGuild(_guildId: string): Promise<Universal.Guild> {
    throw new Error(`getGuild is not implemented on platform "${this.platform}"`);
  }

  async getGuildList(): Promise<Universal.List<Universal.Guild>> {
    return { data: [] };
  }

  async getGuildMember(
    _guildId: string,
    _userId: string,
  ): Promise<Universal.GuildMember> {
    throw new Error(`getGuildMember is not implemented on platform "${this.platform}"`);
  }

  async getGuildMemberList(
    _guildId: string,
  ): Promise<Universal.List<Universal.GuildMember>> {
    return { data: [] };
  }

  async muteGuildMember(
    _guildId: string,
    _userId: string,
    _duration: number,
    _reason?: string,
  ): Promise<void> {
    throw new Error(`muteGuildMember is not implemented on platform "${this.platform}"`);
  }

  async kickGuildMember(
    _guildId: string,
    _userId: string,
    _permanent?: boolean,
  ): Promise<void> {
    throw new Error(`kickGuildMember is not implemented on platform "${this.platform}"`);
  }

  async createReaction(
    _channelId: string,
    _messageId: string,
    _emoji: string,
  ): Promise<void> {
    throw new Error(`createReaction is not implemented on platform "${this.platform}"`);
  }

  async deleteReaction(
    _channelId: string,
    _messageId: string,
    _emoji: string,
    _userId?: string,
  ): Promise<void> {
    throw new Error(`deleteReaction is not implemented on platform "${this.platform}"`);
  }

  async handleFriendRequest(
    _messageId: string,
    _approve: boolean,
    _comment?: string,
  ): Promise<void> {
    throw new Error(`handleFriendRequest is not implemented on platform "${this.platform}"`);
  }

  async handleGuildRequest(
    _messageId: string,
    _approve: boolean,
    _comment?: string,
  ): Promise<void> {
    throw new Error(`handleGuildRequest is not implemented on platform "${this.platform}"`);
  }
}

export abstract class Adapter<
  C extends Context = Context,
  B extends Bot<C> = Bot<C>,
> {
  readonly bots: B[] = [];
  readonly ctx: C;

  constructor(ctx: C) {
    this.ctx = ctx;
    ctx.on("ready", async () => {
      for (const bot of this.bots) {
        await this.connect(bot);
      }
    });
    ctx.on("dispose", async () => {
      for (const bot of this.bots) {
        await this.disconnect(bot);
      }
    });
  }

  fork(_ctx: C, bot: B): void {
    this.bots.push(bot);
  }

  async connect(bot: B): Promise<void> {
    await bot.start();
  }

  async disconnect(bot: B): Promise<void> {
    await bot.stop();
  }
}

const RUNTIME_SYMBOL = Symbol.for("megrez.channelRuntime");

export function getChannelRuntime(ctx: Context): ChannelRuntime {
  const root = ctx.root as Context & { [RUNTIME_SYMBOL]?: ChannelRuntime };
  if (!root[RUNTIME_SYMBOL]) {
    root[RUNTIME_SYMBOL] = new ChannelRuntime();
  }
  return root[RUNTIME_SYMBOL];
}

export class MegrezContext extends Context {
  readonly sessionContext = new SessionContext();
  readonly agentPrompts = new PromptRegistry();
  readonly agentTools = new ToolRegistry(this.sessionContext);

  constructor(options: MegrezContextOptions = {}) {
    super(options);
    (this as unknown as Record<symbol, ChannelRuntime>)[RUNTIME_SYMBOL] =
      new ChannelRuntime(options);
    bindToolPublishers(this);
  }

  get bots(): Bot[] {
    return getChannelRuntime(this).bots;
  }

  middleware(fn: Middleware, prepend = false): () => void {
    return getChannelRuntime(this).addMiddleware(this, fn, prepend);
  }

  command(def: string, description = ""): Command {
    return getChannelRuntime(this).commands.register(this, def, description);
  }
}

declare module "cordis" {
  interface Context {
    readonly agentTools: ToolRegistry;
    readonly agentPrompts: PromptRegistry;
    readonly sessionContext: SessionContext;
    readonly bots: Bot[];
    middleware(fn: Middleware, prepend?: boolean): () => void;
    command(def: string, description?: string): Command;
  }
}
