import type { SlackConfig, SlackThreadInput } from "./index.js";

type SlackMessageEvent = {
  type?: string; subtype?: string; bot_id?: string; user?: string; channel?: string; ts?: string;
  text?: string; channel_type?: string; thread_ts?: string; parent_user_id?: string; root?: { user?: string };
  files?: { id?: string; name?: string; mimetype?: string }[];
};

const SLACK_MENTION_GLOBAL = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;
const LEADING_MENTION = /^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/;
const LEADING_BOT_SEPARATOR = /^(?:[\s,&+/]+|\s+and\s+)/i;

export type ParsedSlackBotMentions = {
  leadingBotIds: string[];
  allBotIds: string[];
  addressedBotIds: string[];
};

export type SlackEventInspection = {
  team: string;
  channel: string;
  thread: string;
  timestamp: string;
  user: string;
  direct: boolean;
  threaded: boolean;
  parentUser: string | null;
  addressedBotIds: string[];
  mentioned: boolean;
  input?: SlackThreadInput;
};

/** Parse Slack bot mentions: a leading group identifies addressees; later mentions are references.
 * Without a leading bot address, ordinary in-sentence bot mentions apply. */
export function parseSlackBotMentions(rawText: string, knownBotIds: ReadonlySet<string>): ParsedSlackBotMentions {
  const allBotIds: string[] = [];
  const allSeen = new Set<string>();
  for (const match of rawText.matchAll(SLACK_MENTION_GLOBAL)) {
    const id = match[1]!;
    if (knownBotIds.has(id) && !allSeen.has(id)) {
      allSeen.add(id);
      allBotIds.push(id);
    }
  }

  const leadingBotIds: string[] = [];
  const leadingSeen = new Set<string>();
  let pos = 0;
  while (pos < rawText.length && /\s/.test(rawText[pos]!)) pos++;
  while (pos < rawText.length) {
    const match = LEADING_MENTION.exec(rawText.slice(pos));
    if (!match) break;
    const id = match[1]!;
    if (!knownBotIds.has(id)) break;
    if (!leadingSeen.has(id)) {
      leadingSeen.add(id);
      leadingBotIds.push(id);
    }
    pos += match[0].length;
    const rest = rawText.slice(pos);
    const sep = LEADING_BOT_SEPARATOR.exec(rest);
    if (!sep) break;
    const afterSep = rest.slice(sep[0].length);
    const nextMention = LEADING_MENTION.exec(afterSep);
    if (!nextMention || !knownBotIds.has(nextMention[1]!)) break;
    pos += sep[0].length;
  }

  return {
    leadingBotIds,
    allBotIds,
    addressedBotIds: leadingBotIds.length > 0 ? leadingBotIds : allBotIds,
  };
}

function knownWorkspaceBots(config: SlackConfig, bot: string): Set<string> {
  const ids = new Set<string>([bot]);
  for (const id of config.peerBotUserIds ?? []) ids.add(id);
  for (const id of Object.keys(config.peerBotNames ?? {})) ids.add(id);
  return ids;
}

function formatSlackEventText(rawText: string, bot: string, peerBotNames?: Record<string, string>): string {
  const ownMentionRe = new RegExp(`<@${bot}(?:\\|[^>]*)?>`, "g");
  const leadingOwnWithPunctRe = new RegExp(`^\\s*<@${bot}(?:\\|[^>]*)?>\\s*[:,;]\\s*`);
  let text = leadingOwnWithPunctRe.test(rawText)
    ? rawText.replace(leadingOwnWithPunctRe, "").replace(ownMentionRe, "")
    : rawText.replace(ownMentionRe, "");
  if (peerBotNames) {
    text = text.replace(SLACK_MENTION_GLOBAL, (full, id: string) => {
      const name = peerBotNames[id];
      return name ? `@${name} (<@${id}>)` : full;
    });
  }
  return text.trim();
}

/** Inspect a Slack message/app_mention event for workspace routing before admitting a turn. */
export function inspectSlackEvent(
  body: { team_id?: string; event?: SlackMessageEvent }, config: SlackConfig, bot: string,
): SlackEventInspection | undefined {
  const event = body.event;
  if (body.team_id !== config.teamId || !event || (event.type !== "message" && event.type !== "app_mention")
    || (event.subtype !== undefined && event.subtype !== "thread_broadcast" && event.subtype !== "file_share")
    || !event.channel || !event.ts || event.bot_id || !event.user || event.user === bot
    || (Array.isArray(config.allowedUsers) && !config.allowedUsers.includes(event.user))) return;

  const knownBots = knownWorkspaceBots(config, bot);
  if (knownBots.has(event.user)) return;

  const direct = event.channel_type === "im";
  const route = direct ? config.directMessagesAgent : config.channels[event.channel] ?? config.channels["*"];
  const agent = typeof route === "string" ? route : route?.agent;
  if (!agent) return;

  const rawText = event.text ?? "";
  const parsed = parseSlackBotMentions(rawText, knownBots);
  const addressedBotIds = parsed.addressedBotIds.length > 0
    ? parsed.addressedBotIds
    : (event.type === "app_mention" ? [bot] : []);
  const mentioned = addressedBotIds.includes(bot);
  const threaded = Boolean(event.thread_ts);
  const thread = event.thread_ts ?? event.ts;
  const parentUser = event.parent_user_id ?? event.root?.user ?? null;

  const text = formatSlackEventText(rawText, bot, config.peerBotNames);
  // Slack Connect can supply only a file ID. A scoped reader can resolve it later.
  const sharedFiles = (event.files ?? []).flatMap(({ id, name, mimetype }) =>
    id ? [{ id, ...(name ? { name } : {}), ...(mimetype ? { mimetype } : {}) }] : []);
  const input: SlackThreadInput | undefined = (text || sharedFiles.length)
    ? {
        key: `slack:${config.teamId}:${event.channel}:${event.ts}`, text, channel: event.channel,
        thread, user: event.user, team: config.teamId, timestamp: event.ts,
        agent, direct, mentioned, threaded, parentUser,
        ...(typeof route === "object" ? { profile: structuredClone(route) } : {}),
        ...(sharedFiles.length ? { sharedFiles } : {}),
      }
    : undefined;

  return {
    team: config.teamId,
    channel: event.channel,
    thread,
    timestamp: event.ts,
    user: event.user,
    direct,
    threaded,
    parentUser,
    addressedBotIds,
    mentioned,
    ...(input ? { input } : {}),
  };
}

/** Read only message fields needed for routing and file references; never retain event credentials or file URLs. */
export function slackEventInput(
  body: { team_id?: string; event?: SlackMessageEvent }, config: SlackConfig, bot: string,
): SlackThreadInput | undefined {
  const inspected = inspectSlackEvent(body, config, bot);
  if (!inspected?.input) return;
  if (!inspected.direct && !inspected.mentioned && (!inspected.threaded || inspected.addressedBotIds.length > 0)) return;
  return inspected.input;
}
