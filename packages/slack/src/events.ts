import type { SlackConfig, SlackThreadInput } from "./index.js";

type SlackBotProfile = { id?: string; name?: string; user_id?: string };
type SlackEventBlock = { type?: string; block_id?: string };
type SlackMessagePayload = {
  type?: string; subtype?: string; bot_id?: string; bot_profile?: SlackBotProfile; user?: string;
  channel?: string; ts?: string; text?: string; channel_type?: string; thread_ts?: string;
  parent_user_id?: string; root?: { user?: string }; streaming_state?: string;
  edited?: { user?: string; ts?: string };
  blocks?: SlackEventBlock[];
  files?: { id?: string; name?: string; mimetype?: string }[];
};
type SlackMessageEvent = SlackMessagePayload & {
  message?: SlackMessagePayload; previous_message?: SlackMessagePayload; event_ts?: string;
};

const SLACK_MENTION_GLOBAL = /<@([UW][A-Z0-9]+)(?:\|[^<>]*)?>/g;
const LEADING_MENTION = /^<@([UW][A-Z0-9]+)(?:\|[^<>]*)?>/;

function leadingBotSeparatorLength(text: string, start: number): number {
  let i = start;
  const len = text.length;
  // Match optional leading whitespace, optional comma, required whitespace, "and", required whitespace.
  while (i < len && /\s/.test(text[i]!)) i++;
  let hasWsBeforeAnd = i > start;
  if (i < len && text[i] === ",") {
    i++;
    const afterComma = i;
    while (i < len && /\s/.test(text[i]!)) i++;
    hasWsBeforeAnd = i > afterComma;
  }
  if (hasWsBeforeAnd && i + 3 < len && text.slice(i, i + 3).toLowerCase() === "and") {
    let j = i + 3;
    while (j < len && /\s/.test(text[j]!)) j++;
    if (j > i + 3) return j - start;
  }
  // Otherwise match one or more separator characters: [\s,&+/]+
  let k = start;
  while (k < len && /[\s,&+/]/.test(text[k]!)) k++;
  return k - start;
}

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
  editedMessageTs?: string;
  previouslyMentioned?: boolean;
  user: string;
  direct: boolean;
  threaded: boolean;
  parentUser: string | null;
  fromPeerBot: boolean;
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
    const sepLen = leadingBotSeparatorLength(rawText, pos);
    if (sepLen === 0) break;
    const nextMention = LEADING_MENTION.exec(rawText.slice(pos + sepLen));
    if (!nextMention || !knownBotIds.has(nextMention[1]!)) break;
    pos += sepLen;
  }

  return {
    leadingBotIds,
    allBotIds,
    addressedBotIds: leadingBotIds.length > 0 ? leadingBotIds : allBotIds,
  };
}

function peerWorkspaceBots(config: SlackConfig, bot: string): Set<string> {
  const ids = new Set<string>();
  for (const id of config.peerBotUserIds ?? []) if (id !== bot) ids.add(id);
  for (const id of Object.keys(config.peerBotNames ?? {})) if (id !== bot) ids.add(id);
  return ids;
}

function isStreamingBotMessage(msg: SlackMessagePayload): boolean {
  if (msg.streaming_state === "in_progress") return true;
  return Boolean(msg.blocks?.some(block =>
    block.type === "context" && typeof block.block_id === "string" && block.block_id.startsWith("response-"),
  ));
}

function formatSlackEventText(
  rawText: string,
  bot: string,
  config: SlackConfig,
  addressedBotIds: readonly string[],
): string {
  const peerBotNames = config.peerBotNames;
  const ownName = config.displayName?.trim();
  const jointSelfAddress = addressedBotIds.length > 1 && addressedBotIds.includes(bot);
  const leadingOwnRe = new RegExp(`^\\s*<@${bot}(?:\\|[^<>]*)?>\\s*(?:[:,;]\\s*)?`);

  let text = jointSelfAddress ? rawText : rawText.replace(leadingOwnRe, "");

  text = text.replace(SLACK_MENTION_GLOBAL, (full, id: string) => {
    if (id === bot) return ownName ? `@${ownName} (<@${id}>)` : full;
    const name = peerBotNames?.[id];
    return name ? `@${name} (<@${id}>)` : full;
  });
  return text.trim();
}

/** Inspect a Slack message/app_mention event for workspace routing before admitting a turn. */
export function inspectSlackEvent(
  body: { team_id?: string; event?: SlackMessageEvent }, config: SlackConfig, bot: string,
): SlackEventInspection | undefined {
  const event = body.event;
  if (body.team_id !== config.teamId || !event || (event.type !== "message" && event.type !== "app_mention")
    || !event.channel) return;

  const peerBots = peerWorkspaceBots(config, bot);
  const knownBots = new Set<string>([bot, ...peerBots]);

  let payload: SlackMessagePayload = event;
  let fromPeerBot = false;
  let editTs: string | undefined;

  if (event.subtype === "message_changed") {
    const changed = event.message;
    const author = changed?.user ?? changed?.bot_profile?.user_id;
    if (!changed?.ts || !author || author === bot) return;
    fromPeerBot = peerBots.has(author);
    if (fromPeerBot) {
      if (isStreamingBotMessage(changed)) return;
    } else {
      // Slack also sends message_changed for automatic link unfurls and other metadata.
      if (changed.bot_id || changed.bot_profile || changed.subtype === "bot_message" ||
          changed.edited?.user !== author || !changed.edited.ts ||
          (event.previous_message && event.previous_message.text === changed.text)) return;
      editTs = event.event_ts ?? event.ts ?? changed.edited.ts;
    }
    payload = changed;
  } else {
    if (event.subtype !== undefined
      && event.subtype !== "thread_broadcast"
      && event.subtype !== "file_share"
      && event.subtype !== "bot_message") return;
    const sender = event.user ?? event.bot_profile?.user_id;
    if (!event.ts || !sender || sender === bot) return;
    const isBotAuthor = Boolean(event.bot_id || event.subtype === "bot_message" || peerBots.has(sender));
    if (isBotAuthor) {
      if (!peerBots.has(sender)) return;
      if (isStreamingBotMessage(event)) return;
      fromPeerBot = true;
    }
  }

  const senderUser = payload.user ?? payload.bot_profile?.user_id;
  const ts = payload.ts;
  if (!senderUser || senderUser === bot || !ts) return;
  if (Array.isArray(config.allowedUsers) && !config.allowedUsers.includes(senderUser)) return;

  const direct = (event.channel_type ?? payload.channel_type) === "im";
  if (fromPeerBot && direct) return;

  const route = direct ? config.directMessagesAgent : config.channels[event.channel] ?? config.channels["*"];
  const agent = typeof route === "string" ? route : route?.agent;
  if (!agent) return;

  const rawText = payload.text ?? "";
  const parsed = parseSlackBotMentions(rawText, knownBots);
  const rawAddressed = parsed.addressedBotIds.length > 0
    ? parsed.addressedBotIds
    : (!fromPeerBot && event.type === "app_mention" ? [bot] : []);
  const addressedBotIds = fromPeerBot ? rawAddressed.filter(id => id !== senderUser) : rawAddressed;

  // A known peer agent starts a turn only with a direct @mention; ordinary posts stay thread context.
  if (fromPeerBot && addressedBotIds.length === 0) return;

  const mentioned = addressedBotIds.includes(bot);
  const threadTs = payload.thread_ts ?? event.thread_ts;
  const threaded = Boolean(threadTs);
  const thread = threadTs ?? ts;
  const parentUser = payload.parent_user_id ?? payload.root?.user ?? event.parent_user_id ?? event.root?.user ?? null;

  const text = formatSlackEventText(rawText, bot, config, addressedBotIds);
  // Slack Connect can supply only a file ID. A scoped reader can resolve it later.
  const sharedFiles = (payload.files ?? []).flatMap(({ id, name, mimetype }) =>
    id ? [{ id, ...(name ? { name } : {}), ...(mimetype ? { mimetype } : {}) }] : []);
  const previouslyMentioned = editTs && event.previous_message?.text
    ? parseSlackBotMentions(event.previous_message.text, knownBots).addressedBotIds.includes(bot) : false;
  const timestamp = editTs ?? ts;
  const edit = editTs ? { editedMessageTs: ts } : {};
  const input: SlackThreadInput | undefined = (editTs || text || sharedFiles.length)
    ? {
        key: `slack:${config.teamId}:${event.channel}:${ts}${editTs ? `:edit:${editTs}` : ""}`, text, channel: event.channel,
        thread, user: senderUser, team: config.teamId, timestamp, ...edit,
        agent, direct, mentioned, threaded, parentUser,
        ...(typeof route === "object" ? { profile: structuredClone(route) } : {}),
        ...(sharedFiles.length ? { sharedFiles } : {}),
      }
    : undefined;

  return {
    team: config.teamId,
    channel: event.channel,
    thread,
    timestamp, ...edit, ...(previouslyMentioned ? { previouslyMentioned } : {}),
    user: senderUser,
    direct,
    threaded,
    parentUser,
    fromPeerBot,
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
  if (inspected.fromPeerBot) return inspected.mentioned ? inspected.input : undefined;
  if (!inspected.direct && !inspected.mentioned &&
      ((!inspected.threaded && !inspected.editedMessageTs) || inspected.addressedBotIds.length > 0)) return;
  return inspected.previouslyMentioned && inspected.addressedBotIds.length === 0
    ? { ...inspected.input, mentioned: true } : inspected.input;
}
