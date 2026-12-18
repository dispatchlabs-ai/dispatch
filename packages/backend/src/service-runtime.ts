import { createInboxDetailReader } from "@dispatch/runner/watch-reader";
import { isAbsolute } from "node:path";
import { connectClient, type ClientConnection } from "@dispatch/runner/client";
import { ServiceError } from "@dispatch/runner/client";
import type { ServiceCommand, ServiceResults, ServiceExpectation } from "@dispatch/runner/client";
import type { Chat as NativeChat, ClientUser } from "@dispatch/runner";
import { AdmissionError } from "./config.js";
import type { Runtime } from "./runtime.js";
import type { Agent, Capabilities, Chat, InboxQuestion, Snapshot } from "./contracts.js";

export type ServiceConnection = ClientConnection & {
  inboxUser?: string;
  questions?: () => Promise<(InboxQuestion & { chatId: string })[]>;
  sourceId?: string; label?: string; expectedStateRoot?: string; expectedIdentity?: string; capabilities?: Capabilities };

const cacheKey = (user?: ClientUser) => user ? JSON.stringify(user) : "__global__";

/** Connect to the authorized local native owner; closing this client never stops it. */
export async function openServiceRuntime(config: ServiceConnection): Promise<Runtime> {
  if (!config || config.socket && !isAbsolute(config.socket)) throw new Error("Provide an absolute service socket or a service URL.");
  const keyed = config.keyedCreation;
  if (keyed !== undefined && (!keyed || typeof keyed.agent !== "string" || !/^[a-zA-Z0-9_-]+$/.test(keyed.agent) || typeof keyed.keyPrefix !== "string" || !/^[a-z][a-z0-9-]*:$/.test(keyed.keyPrefix)))
    throw new Error("Provide keyedCreation agent and keyPrefix in trusted service configuration.");
  const capabilities = config.capabilities;
  if (capabilities && (typeof capabilities !== "object" || Object.entries(capabilities).some(([key, value]) =>
    !["create", "attachments", "artifacts"].includes(key) || typeof value !== "boolean")))
    throw new Error("Service capabilities must contain boolean create, attachments or artifacts fields.");
  const requireCapability = (key: keyof Capabilities) => {
    if (capabilities?.[key] === false) throw new AdmissionError(`This installation does not support ${key}.`);
  };
  const source = config.sourceId ?? "service", label = config.label ?? "Native service";
  let closed = false;
  const watches = new Set<() => Promise<void>>();
  const expected: ServiceExpectation | undefined = (config.expectedStateRoot !== undefined || config.expectedIdentity !== undefined)
    ? { ...(config.expectedStateRoot !== undefined ? { stateRoot: config.expectedStateRoot } : {}),
      ...(config.expectedIdentity !== undefined ? { identity: config.expectedIdentity } : {}) } : undefined;
  const client = await connectClient({ ...config, expected });
  const scoped = (user?: ClientUser) => user ? client.as(user) : client;
  const call = async <C extends ServiceCommand>(command: C, user?: ClientUser): Promise<ServiceResults[C["method"]]> => {
    if (closed) throw new Error("Service connection is closed.");
    try { return await scoped(user).command(command); }
    catch (error) {
      if (error instanceof ServiceError && error.status === 409) throw new AdmissionError(error.message);
      // Transport failures remain uncertain: do not resend or change request IDs.
      throw error;
    }
  };
  const metadata = await call({ method: "info" });
  const catalog = async (user?: ClientUser): Promise<Agent[]> =>
    (await call({ method: "agents" }, user)).map(({ avatar: _avatar, ...agent }) => ({ ...agent, capabilities }));
  // A web-bridge token cannot list agents without a verified user actor; resolve per user on demand.
  let agents: Agent[] = [];
  try { agents = await catalog(); }
  catch (error) { if (!(error instanceof ServiceError && error.status === 403 && metadata.usersConfigured)) throw error; }
  const lastChatsByUser = new Map<string, Chat[]>();
  const lastAgentsByUser = new Map<string, Agent[]>();
  const rememberCache = <T>(map: Map<string, T>, key: string, value: T) => {
    if (map.size > 256 && !map.has(key)) map.delete(map.keys().next().value!);
    map.set(key, value);
  };
  // Chat.source names the configured source; the native value is the starting transport.
  const project = (chat: NativeChat): Chat => ({
    ...chat, transport: chat.source, source, sourceLabel: label, capabilities, addressable: true,
    ...(chat.source === "schedule" && typeof chat.origin?.schedule === "string"
      ? { scheduleId: chat.origin.schedule } : {}),
  });
  const inbox = config.socket && config.inboxUser && metadata.stateRoot ? createInboxDetailReader(metadata.stateRoot, config.inboxUser) : undefined;
  // A provider can supply decisions kept outside the transcript. Only join them to
  // the authenticated owner's visible private rows, never to the global catalog.
  const rowsFor = async (user?: ClientUser) => {
    const owner = inbox && user && (await call({ method: "whoami" }, user))?.id === config.inboxUser;
    const supplied = new Map<string, InboxQuestion[]>();
    if (owner && config.questions) {
      try {
        for (const { chatId, id, text, recommendation, at } of await config.questions()) {
          if (typeof chatId !== "string" || typeof id !== "string" || !id || typeof text !== "string" || !text.trim()) continue;
          const group = supplied.get(chatId) ?? [];
          group.push({
            id: "app:" + id, text,
            ...(typeof recommendation === "string" && recommendation ? { recommendation } : {}),
            ...(typeof at === "number" && Number.isSafeInteger(at) && at > 0 ? { at } : {}),
          });
          supplied.set(chatId, group);
        }
      } catch { supplied.clear(); } // Unavailable application data must not block conversations.
    }
    return async (chat: NativeChat, activity?: Chat["activity"], unanswered = false): Promise<Chat> => {
      const item = { ...project(chat), activity };
      if (!owner || !inbox || chat.ownerUserId !== config.inboxUser || chat.visibility !== "private") {
        if (activity === "idle" && unanswered) item.activity = "unanswered";
        return item;
      }
      const state = !activity || activity === "idle" ? await inbox(chat.id) : undefined;
      const questions = [...(supplied.get(chat.id) ?? []), ...(typeof state === "object" ? state.questions : [])];
      if (state === "unanswered") item.activity = "unanswered";
      if (questions.length) return { ...item, inbox: "needs_input", questions };
      if (typeof state === "object") return { ...item, inbox: "blocked" };
      return state === "archived" ? { ...item, inbox: state } : item;
    };
  };
  const snapshot = async (id: string, user?: ClientUser): Promise<Snapshot> => {
    const value = await call({ method: "snapshot", id }, user);
    return { ...value, chat: project(value.chat), messages: value.messages.map(message => ({ ...message,
      provenance: message.provenance ?? "runtime" })) };
  };
  return {
    usersConfigured: metadata.usersConfigured,
    stateRoot: metadata.stateRoot ?? config.socket ?? config.url!,
    whoami: user => call({ method: "whoami" }, user),
    catalog,
    schedules: (user, detail) => call({ method: "schedule-summary", detail }, user),
    avatars: async (user) => {
      if (!user) return call({ method: "avatars" }).catch(() => []);
      return (await call({ method: "agents" }, user)).some(agent => agent.avatar) ? call({ method: "avatars" }, user) : [];
    },
    summary: async (user) => {
      const key = cacheKey(user);
      let currentAgents, chats;
      try {
        [currentAgents, chats] = await Promise.all([catalog(user), call({ method: "chats" }, user)]);
        rememberCache(lastAgentsByUser, key, currentAgents);
        rememberCache(lastChatsByUser, key, chats.map(project));
      } catch (error) {
        if (error instanceof ServiceError && (error.status === 401 || error.status === 403)) throw error;
        return {
          agents: lastAgentsByUser.get(key) ?? agents,
          chats: (lastChatsByUser.get(key) ?? []).map(chat => ({ ...chat, activity: "unavailable" as const })),
          sources: [{ id: source, label, issues: ["Native service unavailable. Reconnect its original owner."] }],
        };
      }
      const row = await rowsFor(user);
      // A healthy service is not evidence of active work. Native task states are.
      let activity: Awaited<ReturnType<typeof call<{ method: "status" }>>> | undefined;
      try { activity = await call({ method: "status" }, user); } catch { /* Older trusted facades may not expose status. */ }
      const unanswered = new Set(activity?.unanswered);
      return { agents: currentAgents, sources: [{ id: source, label, path: config.socket ?? config.url, issues: [] }], chats: await Promise.all(chats.map(async chat => {
        const host = activity?.hosts.find(host => host.chat === chat.id || host.conversations.some(item => item.id === chat.id));
        const work = host?.conversations.find(item => item.id === chat.id);
        let state = !activity || host?.scheduling === "paused" || work?.tasks.some(task => task.state === "blocked") ? "unavailable" : work?.held ? "unavailable" : work?.tasks.some(task => ["running", "pending"].includes(task.state)) ? "working" : work?.tasks.length || work?.queued ? "waiting" : "idle";
        if (state === "working" && work?.tasks.some(task => task.kind === "pi.tool")) {
          try {
            const live = await snapshot(chat.id, user);
            const calls = live.toolCalls?.filter(call => ["running", "pending", "waiting"].includes(call.status)) ?? [];
            if (calls.length && calls.every(call => ["delegate", "clone_agent", "wait_for_agent"].includes(call.name))) state = "waiting";
          } catch { state = "unavailable"; }
        }
        return row(chat, state as Chat["activity"], unanswered.has(chat.id));
      })) };
    },
    openKeyedChat: async (key, title, installation, user) => {
      if (installation !== undefined) throw new AdmissionError("Keyed conversation links require a named installation binding.");
      if (!keyed) throw new AdmissionError("This installation does not allow keyed conversation links.");
      if (!key.startsWith(keyed.keyPrefix) || key.length === keyed.keyPrefix.length || /[\u0000-\u001f\u007f-\u009f]/.test(key))
        throw new AdmissionError("Invalid conversation link key.");
      if (!title.trim()) throw new AdmissionError("A conversation link title is required.");
      return project(await call({ method: "create", agent: keyed.agent, key, title, source: "web" }, user));
    },
    resolveChat: async (id, installation, user) => {
      if (installation !== undefined) throw new AdmissionError("Native conversation links require a named installation binding.");
      const chat = (await call({ method: "chats" }, user)).find(chat => chat.id === id);
      if (!chat) throw new AdmissionError("Linked conversation is unavailable in this installation.");
      return project(chat);
    },
    service: {
      agents,
      sources: async () => [{ id: source, label, path: config.socket ?? config.url, issues: [] }],
      list: async (user) => {
        const row = await rowsFor(user);
        return Promise.all((await call({ method: "chats" }, user)).map(chat => row(chat)));
      },
      has: async (id, user) => (await call({ method: "chats" }, user)).some(chat => chat.id === id),
      create: async (agent, transport, key, sourceId = source, user) => {
        requireCapability("create");
        if (sourceId !== source) throw new AdmissionError("Choose this service's configured source.");
        return project(await call({ method: "create", agent, source: transport, key }, user));
      },
      submit: async (id, text, requestId, _mode, transport, files = [], user) => {
        if (files.length) requireCapability("attachments");
        return call({ method: "send", id, text, requestId, mode: "steer", source: transport, files, ...(user ? { user } : {}) }, user);
      },
      stop: async (id, user) => { await call({ method: "stop", id }, user); },
      artifact: async (id, artifactId, user) => {
        requireCapability("artifacts");
        const value = await call({ method: "artifact", id, artifactId }, user);
        return { artifact: value.artifact, bytes: Buffer.from(value.dataBase64, "base64") };
      },
    },
    presentation: {
      snapshot,
      watch: async (id, listener, user) => {
        const watch = await scoped(user).watch(id, async value => listener({ ...value,
          chat: project(value.chat), messages: value.messages.map(message => ({ ...message, provenance: message.provenance ?? "runtime" })),
        }));
        const stop = async () => { watches.delete(stop); await watch.stop(); };
        watches.add(stop);
        void watch.closed.then(() => watches.delete(stop), () => watches.delete(stop));
        return { closed: watch.closed, stop };
      },
    },
    close: async () => {
      closed = true;
      await Promise.all([...watches].map(stop => stop()));
      await client.close();
    },
  };
}
