import type { Context } from "cordis";
import type { Session } from "../channel.js";
import type { MegrezBotConfig, MegrezSessionExtensions } from "../config.js";

type IncomingSession = Session & MegrezSessionExtensions;

function aliasPrefix(text: string, alias: string): string | undefined {
  if (!alias || !text) return;
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^@?${escaped}(?:[:,，：\\s]+|$)`, "i").exec(text)?.[0];
}

function startsWithAtOther(session: Session): boolean {
  const first = session.elements.find(
    (el) => el.type !== "quote" && !(el.type === "text" && !String(el.attrs?.content ?? "").trim()),
  );
  if (first?.type !== "at" || first.attrs?.type === "all") return false;
  const id = String(first.attrs?.id ?? "");
  return Boolean(id && session.selfId && id !== session.selfId);
}

export function resolveDefaultBot(ctx: Context, session: IncomingSession): MegrezBotConfig | null {
  const team = ctx.get("team");
  const ref = session.megrezDefaultBot?.trim();
  if (ref) return team?.findBotByRef(ref) ?? null;
  return team?.getDefaultBot() ?? null;
}

function parseRoute(ctx: Context, session: IncomingSession) {
  const rawText = (session.stripped?.content ?? session.content).trim();
  const team = ctx.get("team");
  const matches: MegrezBotConfig[] = [];
  let cleanedByAlias = rawText;
  for (const bot of team?.listBots() ?? []) {
    let matchedPrefix: string | undefined;
    for (const alias of [bot.name, bot.id, ...(bot.aliases ?? [])]) {
      const prefix = aliasPrefix(rawText, alias);
      if (!prefix) continue;
      matchedPrefix = prefix;
      break;
    }
    if (!matchedPrefix) continue;
    if (!matches.some((existing) => existing.id === bot.id)) {
      matches.push(bot);
    }
    if (matches.length === 1) {
      cleanedByAlias = rawText.slice(matchedPrefix.length).trim() || rawText;
    }
  }
  const ambiguous = matches.length > 1;
  const target = matches.length === 1 ? matches[0] : undefined;
  const cleanedText = ambiguous ? rawText : cleanedByAlias;
  const leadingAtOther = !session.isDirect && startsWithAtOther(session);
  const matchedAlias = matches.length > 0;
  const globalAliases = ctx.root.megrezAgentPolicy?.aliases ?? [];
  const matchedGlobalAlias = !session.isDirect && !leadingAtOther &&
    globalAliases.some((alias) => aliasPrefix(rawText, alias));
  return {
    rawText,
    messageText: session.isDirect && session.platform !== "cli"
      ? session.stripped?.originalText ?? rawText
      : cleanedText,
    bot: ambiguous ? null : target ?? resolveDefaultBot(ctx, session),
    ambiguous,
    defaultRef: session.megrezDefaultBot,
    matchedAlias,
    leadingAtOther,
    quotedSelf: Boolean(session.quote?.user?.id && session.quote.user.id === session.selfId),
    matchedGlobalAlias,
    addressedByName: !leadingAtOther && (matchedAlias || matchedGlobalAlias),
  };
}

const routes = new WeakMap<Session, Readonly<ReturnType<typeof parseRoute>>>();

export function resolveMessageRoute(ctx: Context, session: IncomingSession) {
  const cached = routes.get(session);
  if (cached && (cached.ambiguous || cached.matchedAlias || cached.defaultRef === session.megrezDefaultBot)) return cached;
  const route = cached
    ? { ...cached, defaultRef: session.megrezDefaultBot, bot: resolveDefaultBot(ctx, session) }
    : parseRoute(ctx, session);
  routes.set(session, route);
  return route;
}
