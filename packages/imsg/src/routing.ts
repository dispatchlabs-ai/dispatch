import type { Chat, RpcCommand } from "./rpc.js";

export type ImsgRouteMatch = {
  /** Direct 1:1 chats, group chats, or either (default "any"). */
  chat?: "direct" | "group" | "any";
  /** Exact Messages chat GUID. */
  chatGuid?: string;
  /** Exact unordered set of remote participants (roster user IDs or raw handles). */
  participants?: string[];
  /** Subset match: every remote participant must belong to this set. */
  participantsIn?: string[];
  /** Superset match: chat must include every participant in this set. */
  includes?: string[];
};

export type ImsgRoute = {
  match: ImsgRouteMatch;
  /** Target agent on this host, or null to explicitly ignore/yield matching chats. */
  agent: string | null;
  /** Opt-in proactive outbound sending via imsg_send (defaults to options.sendEnabled ?? false). */
  sendEnabled?: boolean;
};

export type ImsgOptions = RpcCommand & {
  connection: string;
  /** Fallback agent when no route matches (optional when `routes` defines target agents). */
  agent?: string;
  /** Exact Messages handles, or "users" to require enrolled users for the target agent. */
  allowedHandles?: string[] | "users";
  /** Ordered routing rules evaluated top-to-bottom; first match wins. */
  routes?: ImsgRoute[];
  /** Default proactive outbound sending enablement for routed chats (default false). */
  sendEnabled?: boolean;
};

export type ResolvedImsgRoute = {
  agent: string;
  sendEnabled: boolean;
};

export type ParticipantResolver = (value: string) => string | undefined;

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function nonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(nonEmptyString);
}

function validRouteMatch(value: unknown): value is ImsgRouteMatch {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const match = value as ImsgRouteMatch;
  if (match.chat !== undefined && match.chat !== "direct" && match.chat !== "group" && match.chat !== "any") return false;
  if (match.chatGuid !== undefined && !nonEmptyString(match.chatGuid)) return false;
  if (match.participants !== undefined && !nonEmptyStringArray(match.participants)) return false;
  if (match.participantsIn !== undefined && !nonEmptyStringArray(match.participantsIn)) return false;
  if (match.includes !== undefined && !nonEmptyStringArray(match.includes)) return false;
  return true;
}

function validRoute(value: unknown): value is ImsgRoute {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const route = value as ImsgRoute;
  if (!validRouteMatch(route.match)) return false;
  if (route.agent !== null && !nonEmptyString(route.agent)) return false;
  if (route.sendEnabled !== undefined && typeof route.sendEnabled !== "boolean") return false;
  if (route.agent === null && route.sendEnabled === true) return false;
  return true;
}

export function targetAgents(options: ImsgOptions): string[] {
  const agents = new Set<string>();
  if (nonEmptyString(options.agent)) agents.add(options.agent.trim());
  for (const route of options.routes ?? []) {
    if (nonEmptyString(route.agent)) agents.add(route.agent.trim());
  }
  return [...agents];
}

export function inboxAgent(options: ImsgOptions): string {
  if (nonEmptyString(options.agent)) return options.agent.trim();
  const first = targetAgents(options)[0];
  if (!first) throw new Error("Configure an imsg agent or at least one non-null route agent.");
  return first;
}

export function hasSendEnabled(options: ImsgOptions): boolean {
  const defaultSend = options.sendEnabled === true;
  if (nonEmptyString(options.agent) && defaultSend) return true;
  return (options.routes ?? []).some(route => route.agent !== null && (route.sendEnabled ?? defaultSend) === true);
}

export function validateImsgOptions(options: ImsgOptions): void {
  if (!nonEmptyString(options.connection) ||
      (options.agent !== undefined && !nonEmptyString(options.agent)) ||
      (options.allowedHandles !== undefined && options.allowedHandles !== "users" &&
        (!Array.isArray(options.allowedHandles) || options.allowedHandles.some(handle => !nonEmptyString(handle)))) ||
      (options.routes !== undefined && (!Array.isArray(options.routes) || options.routes.some(route => !validRoute(route)))) ||
      (options.sendEnabled !== undefined && typeof options.sendEnabled !== "boolean") ||
      (options.command !== undefined && !nonEmptyString(options.command)) ||
      (options.args !== undefined && (!Array.isArray(options.args) || options.args.some(arg => typeof arg !== "string"))) ||
      targetAgents(options).length === 0) {
    throw new Error("Invalid imsg connection, agent, routes, allowed handles or RPC command.");
  }
}

function canonicalKey(value: string, resolveUserId?: ParticipantResolver): string {
  const trimmed = value.trim();
  const userId = resolveUserId?.(trimmed);
  return userId ? `user:${userId}` : `handle:${trimmed.toLowerCase()}`;
}

export function sameParticipants(
  actual: readonly string[],
  expected: readonly string[],
  resolveUserId?: ParticipantResolver,
): boolean {
  const members = new Set(actual.map(participant => canonicalKey(participant, resolveUserId)));
  const target = new Set(expected.map(participant => canonicalKey(participant, resolveUserId)));
  return members.size === target.size && [...target].every(key => members.has(key));
}

function matchesRoute(
  match: ImsgRouteMatch,
  chat: Pick<Chat, "guid" | "is_group" | "participants">,
  resolveUserId?: ParticipantResolver,
): boolean {
  if (match.chat === "direct" && chat.is_group) return false;
  if (match.chat === "group" && !chat.is_group) return false;
  if (match.chatGuid !== undefined && chat.guid !== match.chatGuid) return false;
  if (match.participants && !sameParticipants(chat.participants, match.participants, resolveUserId)) return false;
  if (match.participantsIn || match.includes) {
    const members = new Set(chat.participants.map(participant => canonicalKey(participant, resolveUserId)));
    if (match.participantsIn) {
      const allowed = new Set(match.participantsIn.map(participant => canonicalKey(participant, resolveUserId)));
      if (!members.size || ![...members].every(key => allowed.has(key))) return false;
    }
    if (match.includes) {
      const required = new Set(match.includes.map(participant => canonicalKey(participant, resolveUserId)));
      if (![...required].every(key => members.has(key))) return false;
    }
  }
  return true;
}

export function resolveImsgRoute(
  options: ImsgOptions,
  chat: Pick<Chat, "guid" | "is_group" | "participants">,
  resolveUserId?: ParticipantResolver,
): ResolvedImsgRoute | null {
  const defaultSend = options.sendEnabled === true;
  for (const route of options.routes ?? []) {
    if (!matchesRoute(route.match, chat, resolveUserId)) continue;
    if (route.agent === null) return null;
    return { agent: route.agent.trim(), sendEnabled: route.sendEnabled ?? defaultSend };
  }
  if (nonEmptyString(options.agent)) return { agent: options.agent.trim(), sendEnabled: defaultSend };
  return null;
}
