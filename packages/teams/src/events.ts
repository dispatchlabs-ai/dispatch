import type { AttachmentFile } from "@dispatch/runner";
import { validateTeamsServiceUrl, type ServiceUrlValidationOptions } from "./api.js";

export type TeamsConversationType = "personal" | "groupChat" | "channel";

export type TeamsConversationRoute = {
  /** Target Dispatch agent ID. */
  agent: string;
  /** Optional Entra tenant ID pinned to this conversation route. */
  tenantId?: string;
  /** Optional permitted conversation type(s). */
  conversationType?: TeamsConversationType | readonly TeamsConversationType[];
  /** Require an explicit @mention of the bot (default: false in personal, true in groupChat/channel). */
  requireMention?: boolean;
  /** Optional Entra AAD object ID allowlist for this specific route. */
  allowedUsers?: readonly string[];
  /** Host-authored metadata passed into agent instructions and chat origin (never user-supplied). */
  context?: Record<string, string>;
  /** Extra host-authored instructions appended to the agent prompt for this route. */
  instructions?: string;
};

export type TeamsConfig = {
  /** Azure Bot / Microsoft Entra Application (client) ID. */
  appId: string;
  /** Optional display name for the bot. */
  displayName?: string;
  /**
   * Explicit conversation ID -> agent route (matches exact conversation.id first,
   * then base channel ID with `;messageid=...` stripped for Teams channel threads).
   */
  conversations?: Record<string, string | TeamsConversationRoute>;
  /** Optional per-Entra-tenant route (e.g. map a customer's M365 tenant ID to a customer-scoped agent). */
  tenants?: Record<string, string | TeamsConversationRoute>;
  /** Optional default route for 1:1 personal chats (still subject to allowedTenants and allowedUsers). */
  personalChats?: string | TeamsConversationRoute;
  /** Optional Entra tenant ID allowlist. When set, any other tenant is rejected. */
  allowedTenants?: readonly string[];
  /** Optional Entra user AAD object ID (or fallback from.id) allowlist. */
  allowedUsers?: readonly string[];
};

export type TeamsInput = {
  /** Actual bytes supplied only by a trusted local transport binding. */
  files?: AttachmentFile[];
  transport: "teams";
  appId: string;
  tenantId: string;
  /** Full Teams conversation ID (includes `;messageid=...` for channel threads). */
  conversationId: string;
  /** Base conversation or channel ID (without `;messageid=...`). */
  channelId: string;
  conversationType: TeamsConversationType;
  serviceUrl: string;
  botId: string;
  /** Verified sender Entra AAD object ID when present, else Bot Framework from.id. */
  user: string;
  userName?: string;
  activityId: string;
  timestamp: string;
  key: string;
  text: string;
  agent: string;
  context?: Record<string, string>;
  instructions?: string;
};

export const baseConversationId = (conversationId: string): string => {
  const idx = conversationId.indexOf(";messageid=");
  return idx === -1 ? conversationId : conversationId.slice(0, idx);
};

export const teamsThreadKey = (input: Pick<TeamsInput, "appId" | "tenantId" | "conversationId">) =>
  `teams:${input.appId}:${input.tenantId}:${input.conversationId}`;

function normalizeRoute(entry: string | TeamsConversationRoute | undefined): TeamsConversationRoute | null {
  if (!entry) return null;
  if (typeof entry === "string") return entry.trim() ? { agent: entry.trim() } : null;
  if (!entry.agent?.trim()) return null;
  return { ...entry, agent: entry.agent.trim() };
}

function findConversationRoute(
  config: TeamsConfig,
  conversationId: string,
  tenantId: string,
  conversationType: TeamsConversationType,
): TeamsConversationRoute | null {
  const baseId = baseConversationId(conversationId);
  const route =
    normalizeRoute(config.conversations?.[conversationId]) ??
    normalizeRoute(config.conversations?.[baseId]) ??
    normalizeRoute(config.tenants?.[tenantId]) ??
    (conversationType === "personal" ? normalizeRoute(config.personalChats) : null);
  if (!route) return null;
  if (route.tenantId && route.tenantId !== tenantId) return null;
  if (route.conversationType) {
    const permitted = Array.isArray(route.conversationType) ? route.conversationType : [route.conversationType];
    if (!permitted.includes(conversationType)) return null;
  }
  return route;
}

export function resolveTeamsRoute(
  config: TeamsConfig,
  conversationId: string,
  tenantId: string,
  conversationType: TeamsConversationType,
  user: string,
): TeamsConversationRoute | null {
  if (config.allowedTenants && !config.allowedTenants.includes(tenantId)) return null;
  if (config.allowedUsers && !config.allowedUsers.includes(user)) return null;

  const route = findConversationRoute(config, conversationId, tenantId, conversationType);
  if (!route) return null;
  if (route.allowedUsers && !route.allowedUsers.includes(user)) return null;
  return route;
}

/**
 * Scope a Teams connection configuration down to a single assigned thread and agent.
 * Drops unrelated conversations, tenants, personal-chat routes, and tenant allowlists
 * so isolated single-agent workers only receive and validate their own route.
 */
export function teamsThreadConfig(config: TeamsConfig, thread: TeamsInput): TeamsConfig {
  const candidate = findConversationRoute(config, thread.conversationId, thread.tenantId, thread.conversationType);
  const matched = candidate?.agent === thread.agent ? candidate : null;
  const tenantAllowed = !config.allowedTenants || config.allowedTenants.includes(thread.tenantId);

  const narrowForPersonal = (users: readonly string[]) => (users.includes(thread.user) ? [thread.user] : []);
  const routeAllowedUsers = matched?.allowedUsers
    ? thread.conversationType === "personal"
      ? narrowForPersonal(matched.allowedUsers)
      : [...matched.allowedUsers]
    : undefined;
  const allowedUsers = config.allowedUsers
    ? thread.conversationType === "personal"
      ? narrowForPersonal(config.allowedUsers)
      : routeAllowedUsers
        ? routeAllowedUsers.filter(user => config.allowedUsers!.includes(user))
        : [...config.allowedUsers]
    : undefined;
  const effectiveRouteAllowedUsers =
    allowedUsers && routeAllowedUsers && thread.conversationType !== "personal" ? allowedUsers : routeAllowedUsers;

  const route: TeamsConversationRoute = {
    agent: thread.agent,
    tenantId: thread.tenantId,
    conversationType: thread.conversationType,
    ...(matched?.requireMention !== undefined ? { requireMention: matched.requireMention } : {}),
    ...(effectiveRouteAllowedUsers ? { allowedUsers: effectiveRouteAllowedUsers } : {}),
    ...(matched?.context
      ? { context: { ...matched.context } }
      : thread.context
        ? { context: { ...thread.context } }
        : {}),
    ...(matched?.instructions !== undefined
      ? { instructions: matched.instructions }
      : thread.instructions !== undefined
        ? { instructions: thread.instructions }
        : {}),
  };

  return {
    appId: config.appId,
    ...(config.displayName !== undefined ? { displayName: config.displayName } : {}),
    conversations: {
      [thread.conversationId]: route,
    },
    allowedTenants: tenantAllowed ? [thread.tenantId] : [],
    ...(allowedUsers ? { allowedUsers } : {}),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseMentionAndText(activity: Record<string, any>, botId: string, appId: string): { mentioned: boolean; text: string } {
  let text = typeof activity.text === "string" ? activity.text : "";
  let mentioned = false;
  const entities = Array.isArray(activity.entities) ? activity.entities : [];
  for (const entity of entities) {
    if (!entity || entity.type !== "mention") continue;
    const mentionedId = typeof entity.mentioned?.id === "string" ? entity.mentioned.id : "";
    const isBot =
      (botId && mentionedId === botId) ||
      mentionedId === `28:${appId}` ||
      mentionedId === appId;
    if (!isBot) continue;
    mentioned = true;
    if (typeof entity.text === "string" && entity.text.trim()) {
      text = text.replace(new RegExp(escapeRegExp(entity.text), "g"), " ");
    }
  }
  // Normalize whitespace introduced by removing `<at>Bot</at>` tags while preserving intentional line breaks.
  text = text
    .split("\n")
    .map(line => line.replace(/[ \t]{2,}/g, " ").trim())
    .join("\n")
    .trim();
  return { mentioned, text };
}

/**
 * Parse and authorize an inbound Microsoft Teams Bot Framework activity.
 * Call only after verifying the Microsoft Bot Framework Bearer JWT on the webhook request.
 */
export function interaction(
  value: unknown,
  config: TeamsConfig,
  serviceUrlOptions?: ServiceUrlValidationOptions,
): TeamsInput | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Teams activity payload.");
  }
  const activity = value as Record<string, any>;
  if (activity.type !== "message") return null;

  const conversation = activity.conversation;
  const conversationId = typeof conversation?.id === "string" ? conversation.id.trim() : "";
  const rawType = typeof conversation?.conversationType === "string" ? conversation.conversationType.trim() : "";
  if (!conversationId) throw new Error("Teams activity is missing conversation.id.");
  if (rawType !== "personal" && rawType !== "groupChat" && rawType !== "channel") {
    return null;
  }
  const conversationType: TeamsConversationType = rawType;

  const tenantId =
    (typeof activity.channelData?.tenant?.id === "string" && activity.channelData.tenant.id.trim()) ||
    (typeof conversation?.tenantId === "string" && conversation.tenantId.trim()) ||
    "";
  if (!tenantId) throw new Error("Teams activity is missing tenant ID.");

  const botId = typeof activity.recipient?.id === "string" ? activity.recipient.id.trim() : `28:${config.appId}`;
  const from = activity.from;
  const fromId = typeof from?.id === "string" ? from.id.trim() : "";
  if (!fromId) throw new Error("Teams activity is missing sender identity.");
  if (from?.role === "bot" || fromId === botId) return null;

  const user =
    (typeof from?.aadObjectId === "string" && from.aadObjectId.trim()) ||
    fromId;
  const userName = typeof from?.name === "string" && from.name.trim() ? from.name.trim() : undefined;

  const activityId = typeof activity.id === "string" ? activity.id.trim() : "";
  if (!activityId) throw new Error("Teams activity is missing id.");

  const rawTs = activity.timestamp ?? activity.localTimestamp;
  const parsedTs = typeof rawTs === "string" ? Date.parse(rawTs) : NaN;
  const timestamp = Number.isFinite(parsedTs) ? new Date(parsedTs).toISOString() : new Date().toISOString();

  const serviceUrl = validateTeamsServiceUrl(String(activity.serviceUrl ?? ""), serviceUrlOptions);

  const route = resolveTeamsRoute(config, conversationId, tenantId, conversationType, user);
  if (!route) return null;

  const { mentioned, text: strippedText } = parseMentionAndText(activity, botId, config.appId);
  const requireMention = route.requireMention ?? conversationType !== "personal";
  if (requireMention && !mentioned) return null;

  let text = strippedText;
  const rawAttachments = Array.isArray(activity.attachments) ? activity.attachments : [];
  const fileNames = rawAttachments
    .filter((att: any) => att && att.contentType !== "text/html")
    .map((att: any) => (typeof att.name === "string" && att.name.trim() ? att.name.trim() : typeof att.contentType === "string" ? att.contentType : "attachment"));
  if (fileNames.length) {
    text = `${text}${text ? "\n\n" : ""}Attached files: ${fileNames.join(", ")}. File bytes are not included in this message.`;
  }
  if (!text.trim()) return null;

  return {
    transport: "teams",
    appId: config.appId,
    tenantId,
    conversationId,
    channelId: baseConversationId(conversationId),
    conversationType,
    serviceUrl,
    botId,
    user,
    ...(userName ? { userName } : {}),
    activityId,
    timestamp,
    key: `teams:${config.appId}:${conversationId}:${activityId}`,
    text: text.trim(),
    agent: route.agent,
    ...(route.context ? { context: { ...route.context } } : {}),
    ...(route.instructions ? { instructions: route.instructions } : {}),
  };
}
