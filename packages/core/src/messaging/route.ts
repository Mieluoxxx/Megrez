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
  return (ref ? team?.findBotByRef(ref) : undefined) ?? team?.getDefaultBot() ?? null;
}

function parseRoute(ctx: Context, session: IncomingSession) {
  const rawText = (session.stripped?.content ?? session.content).trim();
  const team = ctx.get("team");
  let target: MegrezBotConfig | undefined;
  let cleanedText = rawText;
  for (const bot of team?.listBots() ?? []) {
    for (const alias of [bot.name, bot.id, ...(bot.aliases ?? [])]) {
      const prefix = aliasPrefix(rawText, alias);
      if (!prefix) continue;
      target = bot;
      cleanedText = rawText.slice(prefix.length).trim() || rawText;
      break;
    }
    if (target) break;
  }
  const leadingAtOther = !session.isDirect && startsWithAtOther(session);
  const matchedAlias = Boolean(target);
  const globalAliases = ctx.root.megrezAgentPolicy?.aliases ?? [];
  const matchedGlobalAlias = !session.isDirect && !leadingAtOther &&
    globalAliases.some((alias) => aliasPrefix(rawText, alias));
  return {
    rawText,
    messageText: session.isDirect && session.platform !== "cli"
      ? session.stripped?.originalText ?? rawText
      : cleanedText,
    bot: target ?? resolveDefaultBot(ctx, session),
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
  if (cached && (cached.matchedAlias || cached.defaultRef === session.megrezDefaultBot)) return cached;
  const route = cached
    ? { ...cached, defaultRef: session.megrezDefaultBot, bot: resolveDefaultBot(ctx, session) }
    : parseRoute(ctx, session);
  routes.set(session, route);
  return route;
}
