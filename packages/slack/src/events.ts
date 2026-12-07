import type { SlackConfig, SlackThreadInput } from "./index.js";

type SlackMessageEvent = {
  type?: string; subtype?: string; bot_id?: string; user?: string; channel?: string; ts?: string;
  text?: string; channel_type?: string; thread_ts?: string; parent_user_id?: string; root?: { user?: string };
  files?: { id?: string; name?: string; mimetype?: string }[];
};

/** Read only message fields needed for routing and file references; never retain event credentials or file URLs. */
export function slackEventInput(
  body: { team_id?: string; event?: SlackMessageEvent }, config: SlackConfig, bot: string,
): SlackThreadInput | undefined {
  const event = body.event;
  if (body.team_id !== config.teamId || !event || (event.type !== "message" && event.type !== "app_mention")
    || (event.subtype !== undefined && event.subtype !== "thread_broadcast" && event.subtype !== "file_share")
    || !event.channel || !event.ts || event.bot_id || !event.user || event.user === bot
    || (Array.isArray(config.allowedUsers) && !config.allowedUsers.includes(event.user))) return;

  const rawText = event.text ?? "";
  const direct = event.channel_type === "im";
  const mentioned = event.type === "app_mention" || rawText.includes(`<@${bot}>`);
  if (!direct && !mentioned && (!event.thread_ts || config.peerBotUserIds?.some(id => rawText.includes(`<@${id}>`)))) return;

  const route = direct ? config.directMessagesAgent : config.channels[event.channel] ?? config.channels["*"];
  const agent = typeof route === "string" ? route : route?.agent;
  if (!agent) return;
  const text = rawText.replaceAll(`<@${bot}>`, "").trim();
  // Slack Connect can supply only a file ID. A scoped reader can resolve it later.
  const sharedFiles = (event.files ?? []).flatMap(({ id, name, mimetype }) =>
    id ? [{ id, ...(name ? { name } : {}), ...(mimetype ? { mimetype } : {}) }] : []);
  if (!text && !sharedFiles.length) return;

  return {
    key: `slack:${config.teamId}:${event.channel}:${event.ts}`, text, channel: event.channel,
    thread: event.thread_ts ?? event.ts, user: event.user, team: config.teamId, timestamp: event.ts,
    agent, direct, mentioned, threaded: Boolean(event.thread_ts), parentUser: event.parent_user_id ?? event.root?.user ?? null,
    ...(typeof route === "object" ? { profile: structuredClone(route) } : {}),
    ...(sharedFiles.length ? { sharedFiles } : {}),
  };
}
