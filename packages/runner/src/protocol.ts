import { userInfo } from "node:os";
import { isDeepStrictEqual } from "node:util";
import type { DelegateGrant, DelegateIdentity, EnrolledUser, InboundIdentity, UserIdentity, UserRole, Users } from "./users.js";
import type { ChatService, Chat, ChatSnapshot, CreateChatOptions } from "./chat.js";
import type { AttachmentFile } from "./chat-content.js";
import type { InstanceMessage } from "./messages.js";
import type { AgentAvatar } from "./avatars.js";

export type ServiceOperations = Pick<ChatService, "list" | "create" | "snapshot" | "watch" | "submit" | "stop" | "artifact"> &
  Partial<Pick<ChatService, "chat" | "find" | "activity" | "schedules" | "scheduledProgram" | "scheduledSubmission" | "compact" | "receipt" | "wait" | "message" | "messageStatus" | "agentInstances" | "waitForAgent" | "waitForIdle">> & {
    users?: Users;
    agents: Array<{ id: string; description: string } & Partial<Pick<import("./definition.js").LoadedAgent,
      "schedules" | "programScheduleReaders" | "model" | "avatar">>>;
  };

/** Verified by the interactive client, accepted only under a matching connection grant. */
export type ClientUser = "local" | DelegateIdentity | { channel: "web"; scope: string; handle: string };

/** Authorization scope bound to one authenticated service connection (Unix socket or HTTPS bearer token). */
export type ClientGrant =
  | { kind: "operator"; allowLocal?: boolean; allowDelegates?: boolean; trustWebScopes?: readonly string[] }
  | { kind: "web-bridge"; scope: string }
  | { kind: "user"; userId: string }
  | { kind: "delegate"; handle: string };

export const LOCAL_SOCKET_GRANT: ClientGrant = {
  kind: "operator", allowLocal: true, allowDelegates: true, trustWebScopes: ["*"],
};

export type ResolvedCaller =
  | { kind: "operator"; user?: EnrolledUser; identity?: InboundIdentity }
  | { kind: "user"; user: EnrolledUser; identity: UserIdentity }
  | { kind: "delegate"; grant: DelegateGrant; owner: EnrolledUser; identity: DelegateIdentity };

export type WhoAmIResult = {
  id: string; name: string; role: UserRole; agents: string[];
} | null;

export type ServiceMetadata = { usersConfigured?: boolean; stateRoot?: string; defaultAgent?: string;
  /** Stable trusted installation identity for opaque/custom facades without one native root. */
  identity?: string;
};
export type ServiceExpectation = { stateRoot?: string; identity?: string };
export type ServiceCommand =
  | { method: "agents" | "avatars" | "chats" | "status" | "schedules" | "info" | "whoami" }
  | { method: "schedule-summary"; detail?: { agent: string; id: string } }
  | { method: "create"; agent: string; key: string; title?: string; source?: Chat["source"]; origin?: Chat["origin"] }
  | { method: "snapshot" | "stop"; id: string }
  | { method: "drain"; mode?: "idle" | "restart" }
  | { method: "find"; key: string; agent?: string }
  | { method: "compact"; id: string; instructions?: string }
  | { method: "artifact"; id: string; artifactId: string }
  | { method: "send"; id: string; text: string; requestId: string; mode?: "followUp" | "steer"; source?: Chat["source"]; files?: AttachmentFile[]; user?: ClientUser }
  | { method: "message"; from: string; message: InstanceMessage; requestId: string }
  | { method: "message-status"; from: string; taskId: number }
  | { method: "agent-instances"; from: string }
  | { method: "message-wait"; from: string; taskId: number }
  | { method: "receipt" | "wait"; id: string; submissionId: number };

export function normalizeGrant(grantOrPrivate: boolean | ClientGrant): ClientGrant {
  if (typeof grantOrPrivate === "boolean") {
    return grantOrPrivate ? LOCAL_SOCKET_GRANT : { kind: "operator", allowLocal: false, allowDelegates: false };
  }
  return grantOrPrivate;
}

export function resolveCaller(
  service: ServiceOperations,
  grantOrPrivate: boolean | ClientGrant,
  actor?: ClientUser,
): ResolvedCaller {
  const grant = normalizeGrant(grantOrPrivate);
  if (!service.users) {
    if (actor && typeof actor === "object" && actor.channel === "delegate") {
      throw new ServiceError("Private delegates require a configured users file.", 403);
    }
    return { kind: "operator" };
  }

  if (grant.kind === "web-bridge") {
    if (!actor || typeof actor !== "object" || actor.channel !== "web" || actor.scope !== grant.scope || !actor.handle.trim()) {
      throw new ServiceError("A verified Web user identity matching this bridge scope is required.", 403);
    }
    const identity: UserIdentity = { channel: "web", scope: actor.scope, handle: actor.handle };
    const user = service.users.resolve(identity);
    if (!user) throw new ServiceError("This person is not enrolled.", 403);
    return user.role === "operator" ? { kind: "operator", user, identity } : { kind: "user", user, identity };
  }

  if (grant.kind === "user") {
    const user = service.users.get(grant.userId);
    if (!user) throw new ServiceError("This person is not enrolled.", 403);
    const identity: UserIdentity = { channel: "token", handle: user.id };
    if (actor !== undefined) {
      if (typeof actor === "object" && actor.channel === "delegate") {
        throw new ServiceError("A user token cannot act as a delegate.", 403);
      }
      const asserted = actor === "local" ? undefined : service.users.resolve(actor);
      if (!asserted || asserted.id !== user.id) throw new ServiceError("Actor does not match this user token.", 403);
    }
    return user.role === "operator" ? { kind: "operator", user, identity } : { kind: "user", user, identity };
  }

  if (grant.kind === "delegate") {
    if (!actor || typeof actor !== "object" || actor.channel !== "delegate" || actor.handle !== grant.handle || !actor.credential) {
      throw new ServiceError("A matching private delegate credential is required.", 403);
    }
    const verified = service.users.verifyDelegate(actor);
    if (!verified) throw new ServiceError("Private delegate is not authorized.", 403);
    const owner = service.users.get(verified.owner);
    if (!owner) throw new ServiceError("Private delegate owner is not enrolled.", 403);
    return { kind: "delegate", grant: verified, owner, identity: actor };
  }

  // grant.kind === "operator"
  if (!actor) return { kind: "operator" };
  if (actor === "local") {
    if (!grant.allowLocal) throw new ServiceError("Local user identity is only accepted on a local socket.", 403);
    const identity: UserIdentity = { channel: "local", handle: userInfo().username };
    const user = service.users.resolve(identity);
    if (!user) throw new ServiceError("This person is not enrolled.", 403);
    return user.role === "operator" ? { kind: "operator", user, identity } : { kind: "user", user, identity };
  }
  if (actor.channel === "web") {
    const scopes = grant.trustWebScopes ?? [];
    if (!scopes.includes("*") && !scopes.includes(actor.scope)) {
      throw new ServiceError("This connection is not authorized to assert Web user identities for that origin.", 403);
    }
    const identity: UserIdentity = { channel: "web", scope: actor.scope, handle: actor.handle };
    const user = service.users.resolve(identity);
    if (!user) throw new ServiceError("This person is not enrolled.", 403);
    return user.role === "operator" ? { kind: "operator", user, identity } : { kind: "user", user, identity };
  }
  if (actor.channel === "delegate") {
    if (!grant.allowDelegates) throw new ServiceError("This connection is not authorized for private delegates.", 403);
    const verified = service.users.verifyDelegate(actor);
    if (!verified) throw new ServiceError("Private delegate is not authorized.", 403);
    const owner = service.users.get(verified.owner);
    if (!owner) throw new ServiceError("Private delegate owner is not enrolled.", 403);
    return { kind: "delegate", grant: verified, owner, identity: actor };
  }
  throw new ServiceError("Unsupported client user identity.", 403);
}

export function canViewChat(caller: ResolvedCaller, chat: Chat): boolean {
  if (caller.kind === "operator") return true;
  if (caller.kind === "delegate") {
    return chat.source === "delegate"
      && chat.origin?.delegate === caller.grant.id
      && (!chat.ownerUserId || chat.ownerUserId === caller.owner.id)
      && caller.grant.agents.includes(chat.agent);
  }
  if (!caller.user.agents.includes(chat.agent)) return false;
  if (chat.ownerUserId === caller.user.id) return true;
  if (chat.visibility === "shared") {
    if (chat.participants?.length) return chat.participants.includes(caller.user.id);
    return true;
  }
  return false;
}

/** Embedded and network status must expose the same visible work and settled chat IDs. */
export async function visibleActivity(activity: Awaited<ReturnType<ChatService["activity"]>>, service: ServiceOperations,
  caller: ResolvedCaller): Promise<ServiceResults["status"]> {
  const visible = new Set((await service.list()).filter(chat => canViewChat(caller, chat)).map(chat => chat.id));
  const unanswered = activity.unanswered?.filter(id => visible.has(id));
  const hosts = activity.hosts
    .filter(host => !host.chat || visible.has(host.chat))
    .map(host => {
      const conversations = host.conversations.filter(item => visible.has(item.id));
      return { ...host, conversations, busy: conversations.length > 0,
        restartSafe: conversations.every(item => item.tasks.every(task => task.restartSafe)) };
    });
  return { hosts, adapterBusy: false, busy: hosts.some(host => host.busy), restartSafe: hosts.every(host => host.restartSafe),
    ...(unanswered?.length ? { unanswered } : {}) };
}

export function canWriteChat(caller: ResolvedCaller, chat: Chat): boolean {
  if (!canViewChat(caller, chat)) return false;
  if (caller.kind === "operator" || caller.kind === "delegate") return true;
  if (chat.visibility === "shared") return true;
  return chat.ownerUserId === caller.user.id;
}

async function lookupChat(service: ServiceOperations, id: string): Promise<Chat | undefined> {
  if (service.chat) return service.chat(id);
  return (await service.list()).find(chat => chat.id === id);
}

export async function authorizeChatAccess(
  service: ServiceOperations,
  grantOrPrivate: boolean | ClientGrant,
  id: string,
  mode: "read" | "write",
  actor?: ClientUser,
): Promise<{ caller: ResolvedCaller; chat?: Chat }> {
  const caller = resolveCaller(service, grantOrPrivate, actor);
  if (!service.users || caller.kind === "operator") return { caller };
  const chat = await lookupChat(service, id);
  if (!chat || !canViewChat(caller, chat)) throw new ServiceError("Conversation not found.", 404);
  if (mode === "write" && !canWriteChat(caller, chat)) throw new ServiceError("Conversation is read-only for this user.", 403);
  return { caller, chat };
}

type LastRun = {
  at: number; chatId?: string;
  status: "running" | "waiting" | "completed" | "stopped" | "failed" | "unknown";
};
export interface ScheduleSummary {
  agent: string; id: string; cron: string; timezone: string; nextAt: number | null;
  status: "enabled" | "paused" | "ended" | "error";
  last: LastRun | null;
  kind: "prompt" | "command";
  definition?: {
    missed: "skip" | "latest"; endAt?: string;
    input?: string; conversation?: "new" | "existing"; command?: string[];
  };
}

// Project an allowlist at the host boundary. The operator inspection includes private inputs and task output.
async function scheduleSummary(service: ServiceOperations, caller: Exclude<ResolvedCaller, { kind: "delegate" }>,
  entries: Awaited<ReturnType<ChatService["schedules"]>>, detail?: { agent: string; id: string }) {
  const rows: ScheduleSummary[] = [];
  for (const { agent, id, enabled, nextAt, last, state, taskId } of entries) {
    if (detail && (detail.agent !== agent || detail.id !== id)) continue;
    const role = service.agents.find(item => item.id === agent);
    const schedule = role?.schedules?.find(item => item.id === id);
    if (!schedule) continue; // Removed timers retain historical receipts only.
    const program = "command" in schedule;
    const grant = role?.programScheduleReaders?.[id];
    const reader = program ? (typeof grant === "string" ? grant : grant?.user) : schedule.owner;
    if (caller.kind === "user" && (reader !== caller.user.id || !caller.user.agents.includes(agent))) continue;
    const status = !enabled ? "paused" : (taskId && !state) || (state?.outcome && state.outcome.status !== "completed")
      ? "error" : nextAt === null ? "ended" : "enabled";
    const row: ScheduleSummary = { agent, id, cron: schedule.cron, timezone: schedule.timezone,
      kind: program ? "command" : "prompt", status, nextAt: status === "enabled" ? nextAt : null, last: null };
    if (detail) {
      row.definition = { missed: schedule.missed, endAt: schedule.endAt };
      if (!program) {
        row.definition.input = schedule.input;
        row.definition.conversation = schedule.instance.mode;
      } else if (caller.kind === "operator" || (typeof grant === "object" && grant.showCommand === true)) {
        row.definition.command = schedule.command;
      }
    }
    rows.push(row);
    if (!last || last.id !== `schedule:${agent}:${id}:${last.at}`) continue;
    if (program && "taskId" in last) {
      const run = "state" in last ? last.state : null;
      let status: LastRun["status"] = "unknown";
      if (run?.status === "terminal") {
        const outcome = run.outcome.status;
        status = outcome === "completed" ? "completed" : outcome === "aborted" ? "stopped" : "failed";
      } else if (run) {
        const phase = await service.scheduledProgram?.(agent, last.taskId);
        if (phase) status = phase === "running" ? "running" : phase === "blocked" ? "failed" : "waiting";
      }
      row.last = { at: last.at, status };
    } else if (!program && "chat" in last) {
      const chat = await lookupChat(service, last.chat);
      if (!chat || chat.agent !== agent || !canViewChat(caller, chat)) continue;
      const receipt = await service.scheduledSubmission?.(last.chat, last.submissionId).catch(() => undefined);
      const run: LastRun = { at: last.at, chatId: chat.id, status: "unknown" };
      if (receipt?.type === "input" && receipt.requestId === last.id && receipt.conversationId === chat.conversationId) {
        switch (receipt.status) {
          case "queued": run.status = "waiting"; break;
          case "placed": run.status = "running"; break;
          case "done": run.status = "completed"; break;
          case "unanswered": run.status = receipt.reason === "aborted" ? "stopped" : "failed"; break;
        }
      }
      row.last = run;
    }
  }
  return rows.sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity) ||
    a.agent.localeCompare(b.agent) || a.id.localeCompare(b.id));
}

export async function dispatchCommand(
  service: ServiceOperations,
  command: ServiceCommand,
  signal?: AbortSignal,
  grantOrPrivate: boolean | ClientGrant = false,
  actor?: ClientUser,
  isAdapterBusy?: () => Promise<boolean>,
) {
  const grant = normalizeGrant(grantOrPrivate);
  const effectiveActor = command.method === "send" && command.user !== undefined
    ? (actor !== undefined && !isDeepStrictEqual(actor, command.user)
      ? (() => { throw new ServiceError("Conflicting actor and send.user identities.", 400); })()
      : command.user)
    : actor;

  // Startup avatar cache read for a Web bridge before a specific user connects.
  if (command.method === "avatars" && grant.kind === "web-bridge" && !effectiveActor) {
    return service.agents.flatMap(({ id, avatar }) => avatar ? [{ id, ...avatar }] : []);
  }

  const caller = resolveCaller(service, grant, effectiveActor);

  switch (command.method) {
    case "whoami":
      if (caller.kind === "user" || (caller.kind === "operator" && caller.user)) {
        const u = caller.user!;
        return { id: u.id, name: u.name, role: u.role, agents: [...u.agents] } satisfies WhoAmIResult;
      }
      return null;
    case "agents": {
      const allowed = caller.kind === "user" ? caller.user.agents
        : caller.kind === "delegate" ? caller.grant.agents : undefined;
      return service.agents
        .filter(agent => !allowed || allowed.includes(agent.id))
        .map(({ id, description, model, avatar }) => ({ id, description, model, ...(avatar ? { avatar: true } : {}) }));
    }
    case "avatars": {
      const allowed = caller.kind === "user" ? caller.user.agents
        : caller.kind === "delegate" ? caller.grant.agents : undefined;
      return service.agents
        .filter(agent => !allowed || allowed.includes(agent.id))
        .flatMap(({ id, avatar }) => avatar ? [{ id, ...avatar }] : []);
    }
    case "chats": {
      const chats = await service.list();
      return caller.kind === "operator" ? chats : chats.filter(chat => canViewChat(caller, chat));
    }
    case "schedule-summary":
      if (caller.kind === "delegate" || !caller.user) throw new ServiceError("An enrolled person is required.", 403);
      if (!service.schedules) throw new ServiceError("Schedules unavailable.", 409);
      return scheduleSummary(service, caller, await service.schedules(), command.detail);
    case "schedules":
      if (service.users && caller.kind !== "operator") throw new ServiceError("Operator authority is required.", 403);
      return service.schedules?.() ?? [];
    case "create": {
      if (typeof command.key !== "string" || !command.key.trim()) throw new Error("A stable conversation key is required.");
      if (command.source === "schedule" || command.key.startsWith("schedule:"))
        throw new ServiceError("Schedule occurrences are created by the agent calendar.", 403);
      const source = command.source ?? "cli";
      let ownership: CreateChatOptions | undefined;
      if (service.users) {
        if (caller.kind === "user") {
          if (!caller.user.agents.includes(command.agent)) throw new ServiceError("This person is not enrolled for this agent.", 403);
          ownership = { ownerUserId: caller.user.id, visibility: "private" };
        } else if (caller.kind === "delegate") {
          if (!caller.grant.agents.includes(command.agent) || source !== "delegate" || command.origin?.delegate !== caller.grant.id) {
            throw new ServiceError("Private delegate is not authorized for this conversation.", 403);
          }
          ownership = { ownerUserId: caller.owner.id, visibility: "private" };
        } else if (caller.user && ["web", "cli", "terminal"].includes(source)) {
          ownership = { ownerUserId: caller.user.id, visibility: "private" };
        }
      }
      const created = await service.create(command.agent, source, command.key, command.title, command.origin, ownership);
      if (service.users && !canViewChat(caller, created)) {
        throw new ServiceError("Conversation key is not accessible to this user.", 403);
      }
      return created;
    }
    case "find": {
      if (!service.find) throw new ServiceError("This service does not support key lookup.", 409);
      if (command.agent) {
        const found = await service.find(command.agent, command.key);
        return found && canViewChat(caller, found) ? found : null;
      }
      const allowed = caller.kind === "user" ? caller.user.agents
        : caller.kind === "delegate" ? caller.grant.agents : undefined;
      const agents = service.agents.filter(agent => !allowed || allowed.includes(agent.id));
      const found = (await Promise.all(agents.map(agent => service.find!(agent.id, command.key))))
        .filter((chat): chat is Chat => chat !== undefined && canViewChat(caller, chat));
      if (found.length > 1) throw new Error("This session key selects multiple agents. Supply its original agent.");
      return found[0] ?? null;
    }
    case "snapshot":
      await authorizeChatAccess(service, grant, command.id, "read", effectiveActor);
      return service.snapshot(command.id);
    case "compact":
      if (!service.compact) throw new ServiceError("Unsupported service operation.", 409);
      await authorizeChatAccess(service, grant, command.id, "write", effectiveActor);
      return service.compact(command.id, command.instructions);
    case "artifact": {
      await authorizeChatAccess(service, grant, command.id, "read", effectiveActor);
      const { artifact, bytes } = await service.artifact(command.id, command.artifactId);
      return { artifact, dataBase64: Buffer.from(bytes).toString("base64") };
    }
    case "drain":
      if (service.users && caller.kind !== "operator") throw new ServiceError("Operator authority is required.", 403);
      if (!service.waitForIdle) throw new ServiceError("This owner does not support drain.", 409);
      if (command.mode !== undefined && command.mode !== "idle" && command.mode !== "restart") {
        throw new ServiceError("Drain mode must be 'idle' or 'restart'.", 400);
      }
      while (true) {
        await service.waitForIdle(signal, command.mode);
        if (command.mode !== "restart" || !isAdapterBusy || !await isAdapterBusy()) return {};
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, 100);
          const abort = () => { clearTimeout(timer); reject(signal?.reason); };
          signal?.addEventListener("abort", abort, { once: true });
          if (signal?.aborted) abort();
        });
      }
    case "stop":
      await authorizeChatAccess(service, grant, command.id, "write", effectiveActor);
      await service.stop(command.id);
      return {};
    case "send": {
      const source = command.source ?? "cli";
      if (source === "schedule") throw new ServiceError("Scheduled input is admitted by the agent calendar.", 403);
      await authorizeChatAccess(service, grant, command.id, "write", effectiveActor);
      const mode = source === "agent" ? command.mode ?? "followUp" : "steer";
      let identity: InboundIdentity | undefined;
      if (service.users) {
        if (source === "delegate") {
          if (caller.kind !== "delegate") throw new ServiceError("A credentialed private adapter is required.", 403);
          identity = caller.identity;
        } else if (caller.kind === "user") {
          identity = caller.identity;
        } else if (caller.kind === "operator" && caller.identity) {
          identity = caller.identity;
        }
      } else if (source === "delegate") {
        throw new ServiceError("A credentialed private adapter is required.", 403);
      }
      return service.submit(command.id, command.text, command.requestId, mode, source, command.files, identity);
    }
    case "wait":
      if (!service.wait) throw new ServiceError("Unsupported service operation.", 409);
      await authorizeChatAccess(service, grant, command.id, "read", effectiveActor);
      return service.wait(command.id, command.submissionId, signal);
    case "receipt":
      if (!service.receipt) throw new ServiceError("Unsupported service operation.", 409);
      await authorizeChatAccess(service, grant, command.id, "read", effectiveActor);
      return service.receipt(command.id, command.submissionId);
    case "message":
      if (service.users && caller.kind !== "operator") throw new ServiceError("Operator authority is required.", 403);
      if (!service.message) throw new ServiceError("Unsupported service operation.", 409);
      return service.message(command.from, command.message, command.requestId);
    case "message-status":
      if (service.users && caller.kind !== "operator") throw new ServiceError("Operator authority is required.", 403);
      if (!service.messageStatus) throw new ServiceError("Unsupported service operation.", 409);
      return service.messageStatus(command.from, command.taskId);
    case "agent-instances":
      if (service.users && caller.kind !== "operator") throw new ServiceError("Operator authority is required.", 403);
      if (!service.agentInstances) throw new ServiceError("Unsupported service operation.", 409);
      return service.agentInstances(command.from);
    case "message-wait":
      if (service.users && caller.kind !== "operator") throw new ServiceError("Operator authority is required.", 403);
      if (!service.waitForAgent) throw new ServiceError("Unsupported service operation.", 409);
      return service.waitForAgent(command.from, command.taskId, signal);
    default: throw new Error("Unknown service command.");
  }
}

export type ServiceResults = {
  info: ServiceMetadata;
  whoami: WhoAmIResult;
  drain: Record<string, never>;
  agents: { id: string; description: string; model?: import("./definition.js").LoadedAgent["model"]; avatar?: boolean }[];
  avatars: (AgentAvatar & { id: string })[];
  chats: Chat[];
  find: Chat | null;
  create: Chat;
  snapshot: ChatSnapshot;
  send: { submissionId: number };
  stop: Record<string, never>;
  receipt: Awaited<ReturnType<ChatService["receipt"]>>;
  wait: Awaited<ReturnType<ChatService["wait"]>>;
  artifact: { artifact: import("./artifacts.js").Artifact; dataBase64: string };
  status: Awaited<ReturnType<ChatService["activity"]>> & { adapterBusy: boolean };
  "schedule-summary": ScheduleSummary[];
  schedules: Awaited<ReturnType<ChatService["schedules"]>>;
  compact: Awaited<ReturnType<ChatService["compact"]>>;
  message: Awaited<ReturnType<ChatService["message"]>>;
  "message-status": Awaited<ReturnType<ChatService["messageStatus"]>>;
  "agent-instances": Awaited<ReturnType<ChatService["agentInstances"]>>;
  "message-wait": Awaited<ReturnType<ChatService["waitForAgent"]>>;
};

export class ServiceError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
