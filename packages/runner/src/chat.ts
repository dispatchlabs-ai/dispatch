import { savedSummaryModel } from "./compaction.js";
import { leaveResources } from "./coordination.js";
import type { Users, UserIdentity, InboundIdentity } from "./users.js";
import { prepareContent, ContentError, type AttachmentFile } from "./chat-content.js";
import { projectChatTurns, type ChatTurn } from "./chat-turns.js";
import { projectChatTools, type ChatToolCall } from "./chat-tools.js";
import { unavailableGatewayAlias } from "./gateway.js";
export type ChatMessage = { provenance?: "user" | "agent" | "runtime"; id: string; role: string; text: string; at?: number; commentary?: string; thinking?: string; author?: string; userId?: string; delegateId?: string; delegatedFor?: string; background?: boolean;
  /** A background reply's supporting material (publishReply details), shown collapsed. */
  details?: { label: string; text: string }; error?: string; attachments?: AttachmentFile[]; artifacts?: Artifact[] };
export type ChatSnapshot = {
  chat: Chat; messages: ChatMessage[]; turns?: ChatTurn[]; toolCalls?: ChatToolCall[]; running: boolean; queued: number;
  partial: string; partialThinking?: string; tools: string[]; error: string | null; demo: boolean;
  background: boolean;
  /** Native pending retry; at is an epoch-millisecond deadline. */
  retry?: { attempt: number; at: number; error: string };
  compactions?: LiveState["compactions"];
  compactionFailure?: LiveState["compactionFailure"];
};

export type ChatInitializer = (tx: Tx, chat: Chat, host: Pick<AgentHost, "configuration">) => Promise<void>;
import { isDeepStrictEqual } from "node:util";
import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import {
  AgentDoc, defineDoc, LiveDoc, ROOT_CONVERSATION_ID, type CompactionCheckpoint, type GenerationCheckpoint, type ModelRef, type ConversationId, type ConversationView, type Cursor, type HarnessInspection, type TaskInspection,
  type SubmissionDraft, type SubmissionRecord, type EntryRecord, type TaskRecord, type Extension, type LiveState, type SubmissionId, type Tx, type JsonObject,
} from "@earendil-works/pi-durable";
import { catalog, enabledAgents, loadAgent, type LoadedAgent } from "./definition.js";
import type { Models } from "@earendil-works/pi-ai/models";
import { createRuntime, type AgentHost, type StorageFactory, type OpenOptions } from "./runtime.js";
import type { ReplySink } from "./replies.js";
import { createHandoffs } from "./handoff.js";
import { privateStateDirectory } from "./private-state.js";
import { dormantStatus } from "./store-status.js";
import { reportError } from "./terminal-output.js";
import { publicCommentary } from "./commentary.js";
import { recordRequestCancellation } from "./request-completion.js";
import { exclusiveDelegations } from "./delegation-workers.js";
import { createInstanceMessaging, instanceMessagingExtension, savedSelfMessage, selectMessageTools, type InstanceMessage } from "./messages.js";
import { sleepingReminder } from "./reminders.js";
import { createSchedules, scheduleTaskKind } from "./schedules.js";
import { WAIT_WAKE_TASK_KIND } from "./wait-until.js";
import type { Artifact, ArtifactRecord, ArtifactOptions, createArtifacts } from "./artifacts.js";
import { chatIdentity } from "./chat-identity.js";
import { workflowState } from "./workflow-state.js";
import { sharedWorkflowDoc } from "./shared-workflows.js";
import { prepareHostRepository, type HostRepositoryConfig, type PreparedRepository } from "./workflow-repository.js";

export const context = BACKGROUND_CONTEXT;
export async function cancelStores(hosts: AgentHost[]) {
  const record = (host: AgentHost) => recordRequestCancellation(host.harness, host.conversation.id, context);
  await Promise.all(hosts.map(record));
  await abortStores(hosts);
  await Promise.all(hosts.map(record));
}

/** Conversation.abort starts scheduling. Mark suspended work first, across all stores. */
async function abortStores(hosts: AgentHost[]) {
  await Promise.all(hosts.map(async ({ harness }) => {
    const state = await harness.inspect(context);
    if (state.scheduling === "paused") {
      for (const { record } of state.tasks) await harness.abortTask(record.id, context);
    }
  }));
  await Promise.all(hosts.map(async host => {
    await host.conversation.abort(context, { background: true });
    await host.workflowsStopped();
  }));
}

export type ChatVisibility = "private" | "shared";
export type CreateChatOptions = {
  ownerUserId?: string;
  visibility?: ChatVisibility;
  participants?: string[];
};
export type Chat = {
  id: string; agent: string; conversationId: number; title: string;
  source: string; createdAt: string; origin?: JsonObject;
  ownerUserId?: string; visibility?: ChatVisibility; participants?: string[];
};
function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
}

/** Provider-visible thinking text only; opaque replay signatures and redacted blocks stay native. */
function messageThinking(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content.flatMap(part => part.type === "thinking" && !part.redacted && part.thinking.trim() ? [part.thinking] : []).join("\n\n");
}

export function projectChatMessages(namespace: string, entries: readonly EntryRecord[]): ChatMessage[] {
  return entries.flatMap<ChatMessage>(entry => {
    if (entry.kind === `${namespace}.artifact`) {
      const { deliveries: _initialDeliveryTasks, ...artifact } = entry.data as ArtifactRecord;
      return [{ provenance: "agent", id: `${entry.id}:artifact`, role: "assistant", text: "", artifacts: [artifact] }];
    }
    if (entry.kind === `${namespace}.background-reply`) {
      const data = entry.data as { author?: string; text: string; at?: number; details?: { label: string; text: string } };
      const at = data.at ?? entry.model?.[0]?.timestamp;
      return [{ provenance: "agent", id: `${entry.id}:background`, role: "assistant", text: data.text, ...(data.author ? { author: data.author } : {}), background: true,
        ...(typeof at === "number" ? { at } : {}), ...(data.details ? { details: data.details } : {}) }];
    }
    return (entry.model ?? []).flatMap((message, index) => {
      if (message.role !== "user" && message.role !== "assistant") return [];
      const text = messageText(message.content);
      const thinking = message.role === "assistant" ? messageThinking(message.content) : "";
      const error = message.role === "assistant" ? message.errorMessage : undefined;
      const at = message.timestamp + (message.role === "assistant" ? message.durationMs ?? 0 : 0);
      const data = entry.data as { source?: string; author?: string; userId?: string; delegateId?: string; delegatedFor?: string; actor?: "user" | "agent" | "runtime"; text?: string; attachments?: AttachmentFile[] } | undefined;
      const attached = message.role === "user" && entry.kind === `${namespace}.message` && data?.attachments?.length ? data.attachments : undefined;
      const hasTools = message.role === "assistant" && Array.isArray(message.content) && message.content.some(part => part.type === "toolCall");
      const provenance = message.role !== "user" ? "agent" as const
        : entry.kind === `${namespace}.message` && data?.actor ? data.actor
        : entry.kind === `${namespace}.message` && data?.source && !["agent", "schedule"].includes(data.source) ? "user" as const
          : entry.kind === `${namespace}.instance-message` ? "agent" as const : "runtime" as const;
      return text || thinking || error || attached || hasTools ? [{ provenance, ...(entry.kind === `${namespace}.instance-message` ? {author: (entry.data as {from?: string})?.from} : {}), id: `${entry.id}:${index}`, role: message.role, text: attached || (message.role === "user" && data?.userId) ? data?.text ?? "" : text, at,
        ...(message.role === "user" && data?.userId ? { author: data.author, userId: data.userId } : {}),
        ...(message.role === "user" && data?.delegateId ? { author: data.author, delegateId: data.delegateId, delegatedFor: data.delegatedFor } : {}),
        ...(attached ? { attachments: attached } : {}),
        ...(thinking ? { thinking } : {}),
        ...(message.role === "assistant" ? { commentary: publicCommentary(message) } : {}), ...(error ? { error } : {}) }] : [];
    });
  });
}

export function createChats(namespace: string, openAgent: ReturnType<typeof createRuntime>["openAgent"], Handoffs: ReturnType<typeof createHandoffs>["Handoffs"], Artifacts: ReturnType<typeof createArtifacts>["Artifacts"]) {
  // An agent's own store lists its chats. Each chat's conversation and work live in that chat's store.
  // `open` names the chats whose stores may hold unsettled work, so a restarted host reopens exactly those.
  const Chats = defineDoc<{
    byId: Record<string, Chat>; keys: Record<string, string>; next?: number; open?: Record<string, true>; layout?: 2;
    initializing?: string;
  }>({
    kind: `${namespace}.chats`, version: 1, scope: "session",
    checkpointWhen: () => false,
    initial: () => ({ byId: {}, keys: {} }),
  });
  const Identity = chatIdentity(namespace);
  const chatNumber = (id: string) => id.slice(id.lastIndexOf(":") + 1);
  // A settled chat store closes after this long without use.
  const idleCloseMs = 60_000;

  function messaging(service: ChatService, from: string) {
    const agent = service.agents.find(candidate => candidate.id === from.split(":")[0]);
    if (!agent?.messages?.length) throw new Error("The sender has no instance messaging capability.");
    return createInstanceMessaging(namespace, agent, service);
  }

  const admissions = new WeakMap<object, Map<string, Promise<unknown>>>();
  const modelCatalogs = new WeakMap<object, Models>();
  async function admit<T>(service: object, id: string, operation: () => Promise<T>): Promise<T> {
    const pending = admissions.get(service) ?? new Map<string, Promise<unknown>>();
    admissions.set(service, pending);
    const next = (pending.get(id) ?? Promise.resolve()).catch(() => {}).then(operation);
    pending.set(id, next);
    try { return await next; }
    finally { if (pending.get(id) === next) pending.delete(id); }
  }

  // Open chat stores, kept beside the service because its exported class type cannot carry private members.
  type Owner = { demo: boolean; agents: LoadedAgent[]; initialize?: ChatInitializer; host(agent: string): AgentHost };
  type SingleChat = { agent: string; source: string; key: string; ingress?: AbortSignal };
  type Recovery = NonNullable<OpenOptions["parked"]> & { signal: AbortSignal; beforeResume(): void };
  type OpenStores = {
    singleChat?: SingleChat;
    recovery?: Recovery;
    chats: Map<string, Promise<AgentHost>>; closing: Map<string, Promise<void>>;
    used: Map<string, number>; watched: Map<string, number>;
    open?: (agent: LoadedAgent, chat: Chat) => Promise<AgentHost>; started: boolean; sweep?: ReturnType<typeof setInterval>;
    sqliteRoot?: string; shuttingDown?: boolean;
    // Counts only, never execution authority. An unreadable store prevents an idle verdict.
    dormant: Map<string, { id: string; queued: number }[] | undefined>;
    unanswered: Set<string>;
    refusal?: string;
    opened: Set<(chat: Chat, host: AgentHost) => void | Promise<void>>;
  };
  const openStores = new WeakMap<object, OpenStores>();
  const storesOf = (service: object) => {
    let stores = openStores.get(service);
    if (!stores) openStores.set(service, stores = { chats: new Map(), closing: new Map(), used: new Map(), watched: new Map(),
      dormant: new Map(), unanswered: new Set(), started: false, opened: new Set() });
    return stores;
  };

  // A catalog can return a provider but omit the required model. Pi would
  // settle this as no_model instead of leaving the request recoverable.
  function checkDefinition(service: Owner, agent: LoadedAgent) {
    const models = modelCatalogs.get(service);
    if (service.demo || !models) return;
    if (!models.getModel(agent.model.provider, agent.model.id))
      throw new Error(`Model unavailable for ${agent.id}. Work is still suspended.`);
    agent.delegateAgents?.forEach(child => checkDefinition(service, child));
    if (agent.handoffAgent) checkDefinition(service, agent.handoffAgent);
  }

  function hasSharedWorkflows(agent: LoadedAgent): boolean {
    if (agent.sharedWorkflowDefinitions?.length || agent.workflowPlans) return true;
    return !!(agent.handoffAgent && hasSharedWorkflows(agent.handoffAgent)
      || agent.delegateAgents?.some(hasSharedWorkflows));
  }

  function hasLegacyWorkflows(agent: LoadedAgent): boolean {
    if (agent.workflowDefinitions?.length) return true;
    return !!(agent.handoffAgent && hasLegacyWorkflows(agent.handoffAgent)
      || agent.delegateAgents?.some(hasLegacyWorkflows));
  }

  function handoffTool(agent: LoadedAgent, name: string): boolean {
    return !!(agent.handoff && name === `ask_${agent.handoff.target}`
      || agent.handoffAgent && handoffTool(agent.handoffAgent, name)
      || agent.delegateAgents?.some(child => handoffTool(child, name)));
  }

  async function checkSavedModels(service: Owner, host: AgentHost, seen = new Set<AgentHost>()) {
    const models = modelCatalogs.get(service);
    if (service.demo || !models || seen.has(host)) return;
    seen.add(host);
    const state = await host.harness.inspect(context);
    // A held self-message can outlive its delivery tracker and survive Stop.
    // Verify its content and the current grant before releasing a suspended
    // isolated service, even if the tracker is no longer runnable.
    const route = storesOf(service).singleChat;
    if (route && !storesOf(service).started) {
      const id = `${route.agent}:1`;
      const agent = service.agents[0];
      const permitted = host !== service.host(route.agent) && agent.messages?.includes(route.agent) && !agent.privateAssignments;
      const prefix = `${namespace}:message:`;
      for (const item of state.submissions) {
        if (item.conversationId === ROOT_CONVERSATION_ID && item.requestId?.startsWith(prefix) &&
            (!permitted || !await savedSelfMessage(host.storage, namespace, id, item, context)))
          throw new Error("Cannot authorize pending instance message.");
      }
      for (const { record } of state.tasks) {
        if (record.kind !== `${namespace}.instance-message`) continue;
        const message = record.input as { from?: string; to?: string; reply?: boolean; assignedFor?: string; resourcePeer?: boolean };
        if (!permitted || record.conversationId !== ROOT_CONVERSATION_ID || message.from !== id || message.to !== id ||
            message.reply !== false || message.assignedFor !== undefined || message.resourcePeer !== undefined)
          throw new Error("Cannot authorize pending instance delivery.");
      }
    }
    const ids = new Set([ROOT_CONVERSATION_ID, ...state.submissions.map(item => item.conversationId)]);
    for (const { record } of state.tasks) {
      if (record.state.status === "terminal" || record.state.status === "completing") continue;
      ids.add(record.conversationId);
      let model: ModelRef | undefined;
      if (record.kind === "pi.generation") {
        const saved = record.state.checkpoint as GenerationCheckpoint;
        model = saved.phase === "retry" ? saved.poll?.model : "model" in saved ? saved.model : undefined;
      } else if (record.kind === "pi.compaction") {
        const saved = record.state.checkpoint as CompactionCheckpoint;
        if (saved.phase !== "select") model = saved.model;
      } else if (record.kind === `${namespace}.compaction-summary`) {
        model = await savedSummaryModel(record, host.harness, context);
      } else if (record.kind === `${namespace}.instance-message`) {
        // A sender can resume before the rest of the service. Check the
        // delivery chain without activating any recipient, including cycles.
        const { to } = record.input as { to: string };
        const agent = to.split(":")[0];
        const recipient = (await service.host(agent).harness.snapshot(Chats, context))?.byId[to];
        if (recipient) {
          checkDefinition(service, service.agents.find(item => item.id === agent)!);
          await checkSavedModels(service, await chatStore(service, recipient), seen);
        }
      } else if (record.kind === `${namespace}.handoff-worker`) {
        // This child belongs to a separate anchor. A worker may not have submitted yet.
        ids.add((record.input as { child: ConversationId }).child);
      } else if (record.kind === `${namespace}.handoff-monitor`) {
        const { narrator } = record.state.checkpoint as { narrator: ConversationId | null };
        if (narrator !== null) ids.add(narrator);
      } else if (record.kind.startsWith("dispatch.delegation.") && record.kind.endsWith(".worker")) {
        model = (record.input as { model?: ModelRef }).model;
      }
      if (model && !models.getModel(model.provider, model.modelId))
        throw new Error("A saved task's model is unavailable. Work is still suspended.");
    }
    for (const id of ids) {
      // A recovered ask can reuse a child before its worker even exists.
      const live = await host.harness.snapshot(LiveDoc, id, context);
      if ([...(live?.tools ?? []), ...(live?.nestedTools ?? [])].some(call =>
        call.status !== "done" && !("unoffered" in call && call.unoffered) && service.agents.some(agent => handoffTool(agent, call.name)))) {
        const handoff = await host.harness.snapshot(Handoffs, id, context);
        if (handoff?.child) ids.add(handoff.child as ConversationId);
      }
      const model = (await host.harness.snapshot(AgentDoc, id, context))?.model;
      if (model && !models.getModel(model.provider, model.modelId))
        throw new Error("A saved conversation's model is unavailable. Work is still suspended.");
    }
  }

  function requireVerifiedStore(service: Owner, id: string) {
    const { dormant } = storesOf(service);
    if (dormant.has(id) && dormant.get(id) === undefined) throw new Error("Cannot verify all dormant chat stores.");
  }

  // Keep only the latest root turn's outcome through idle close. An older
  // submission can settle after a newer one; passive writes aren't turns.
  async function observeTurns(host: AgentHost, chat: string, unanswered: Set<string>) {
    let latest = 0;
    const record = (turn: SubmissionRecord) => {
      if (turn.conversationId !== ROOT_CONVERSATION_ID || turn.type === "write" || turn.id < latest) return;
      latest = turn.id;
      if (turn.status === "unanswered") unanswered.add(chat);
      else unanswered.delete(chat);
    };
    unanswered.delete(chat);
    let cursor: Cursor | undefined;
    do {
      const page = await host.storage.scanSubmissions({ conversationId: ROOT_CONVERSATION_ID, order: "descending" }, 16, cursor, context);
      const turn = page.items.find(item => item.type !== "write");
      if (turn) { record(turn); break; }
      cursor = page.next;
    } while (cursor);
    host.harness.observeCommits({
      advance: ({ changes }) => {
        for (const change of changes) if (change.type === "submission") record(change.value);
      },
      end() {}, // Closing an idle store retains its last committed outcome.
    });
  }

  /** Open a chat's store, or share the one already open. */
  function chatStore(service: Owner, chat: Chat): Promise<AgentHost> {
    requireVerifiedStore(service, chat.id);
    const stores = storesOf(service);
    stores.used.set(chat.id, Date.now());
    const opened = stores.chats.get(chat.id);
    if (opened) return opened;
    if (stores.shuttingDown) throw new Error("The service is closing.");
    const open = stores.open;
    if (!open) throw new Error("This service was attached to stores it did not open and cannot open a chat's store.");
    const agent = service.agents.find(agent => agent.id === chat.agent)!;
    const pending: Promise<AgentHost> = (async () => {
      await stores.closing.get(chat.id);
      // Mark first: a host that dies while this store holds work finds the mark and reopens the store.
      let markedHere = false, initializing = false;
      await service.host(chat.agent).harness.commit(async tx => {
        const index = await tx.doc(Chats);
        initializing = index.initializing === chat.id;
        if (!index.open?.[chat.id]) {
          index.open = { ...index.open, [chat.id]: true };
          markedHere = true;
        }
      }, context);
      const clearMark = async () => {
        if (!markedHere) return;
        await service.host(chat.agent).harness.commit(async tx => {
          const index = await tx.doc(Chats);
          if (!index.open?.[chat.id]) return;
          const open = { ...index.open };
          delete open[chat.id];
          index.open = open;
        }, context).catch(() => {});
      };
      let host: AgentHost;
      try { host = await open(agent, chat); }
      catch (error) { await clearMark(); throw error; }
      try {
        await host.harness.commit(async tx => {
          // Clients watch this from their first frame, before any run exists.
          if (hasLegacyWorkflows(agent)) await tx.doc(workflowState(namespace));
          if (hasSharedWorkflows(agent)) await tx.doc(sharedWorkflowDoc(namespace));
          const identity = await tx.doc(Identity);
          if (identity.id) return;
          identity.id = chat.id;
          identity.source = chat.source;
          if (chat.origin) identity.origin = chat.origin;
          if (chat.ownerUserId) identity.ownerUserId = chat.ownerUserId;
          if (chat.visibility) identity.visibility = chat.visibility;
          if (agent.handoff) await tx.doc(Handoffs, ROOT_CONVERSATION_ID);
          await service.initialize?.(tx, chat, host);
        }, context);
        // Keep first-open evidence across a second interruption, even if
        // cancellation has already retired the incoming adapter task.
        if (initializing) await service.host(chat.agent).harness.commit(async tx => {
          const index = await tx.doc(Chats);
          if (index.initializing !== chat.id) throw new Error("Changed chat initialization.");
          delete index.initializing;
        }, context);
        // Seed before the suspended host is shared. Presentation must not gate recovery.
        if (stores.sqliteRoot) await observeTurns(host, chat.id, stores.unanswered).catch(() => {
          stores.unanswered.delete(chat.id);
          reportError("Could not observe the last chat turn:", chat.id);
        });
        stores.dormant.delete(chat.id);
        return host;
      } catch (error) { await host.close().catch(() => {}); await clearMark(); throw error; }
    })();
    stores.chats.set(chat.id, pending);
    pending.catch(() => { if (stores.chats.get(chat.id) === pending) stores.chats.delete(chat.id); });
    return pending;
  }

  // Opening for inspection or cancellation never invokes execution-capable listeners.
  const active = new WeakMap<AgentHost, Promise<void>>();
  function activate(service: Owner, chat: Chat, host: AgentHost) {
    const prior = active.get(host);
    if (prior) return prior;
    const pending = (async () => {
      checkDefinition(service, service.agents.find(agent => agent.id === chat.agent)!);
      await checkSavedModels(service, host);
      const { singleChat, recovery } = storesOf(service);
      recovery?.beforeResume();
      const ingress = singleChat?.ingress ?? recovery?.signal;
      ingress?.throwIfAborted();
      host.harness.resume();
      for (const listener of storesOf(service).opened) {
        ingress?.throwIfAborted();
        try { await listener(chat, host); }
        catch (error) { reportError(`[${chat.id}] A chat-open listener failed:`, error); }
      }
    })();
    active.set(host, pending);
    pending.catch(() => active.delete(host));
    return pending;
  }

  async function openChat(service: Owner, chat: Chat) {
    const host = await chatStore(service, chat);
    if (storesOf(service).started) await activate(service, chat, host);
    return host;
  }

  // wake() describes demand for a process, not completion. Held inbox items,
  // blocked tasks and signal-only sleeps must remain discoverable for Stop.
  async function settledChat(host: AgentHost) {
    try {
      const wake = host.harness.wake();
      if (wake.active || wake.at !== undefined) return false;
      const state = await host.harness.inspect(context);
      return !state.tasks.length && !state.submissions.length;
    } catch (error) {
      reportError("Could not verify chat settlement; retaining its reopen mark:", error);
      return false;
    }
  }

  async function closeIdle(service: Owner) {
    const stores = storesOf(service);
    const quiet = (id: string) => !stores.watched.get(id) && Date.now() - (stores.used.get(id) ?? 0) >= idleCloseMs;
    for (const [id, opened] of stores.chats) {
      if (!quiet(id)) continue;
      const host = await opened.catch(() => undefined);
      // The chat may have been used, watched or replaced while its store finished opening.
      if (!host || !await settledChat(host) || stores.shuttingDown || stores.chats.get(id) !== opened || !quiet(id)) continue;
      stores.chats.delete(id);
      stores.used.delete(id);
      const closed: Promise<void> = (async () => {
        await host.close();
        await service.host(id.split(":")[0]).harness.commit(async tx => {
          const index = await tx.doc(Chats);
          if (index.open?.[id]) { const { [id]: _settled, ...open } = index.open; index.open = open; }
        }, context);
      })().catch(error => reportError(`[${id}] Could not close an idle chat store:`, error))
        .finally(() => { if (stores.closing.get(id) === closed) stores.closing.delete(id); });
      stores.closing.set(id, closed);
      await closed;
    }
  }

  const foregroundWork = (task: TaskInspection) =>
    !sleepingReminder(namespace, task) && (task.record.kind !== scheduleTaskKind(namespace) || task.state.kind !== "sleeping");
  /** Pi's own answer to whether anything here can run or fall due. Held input and blocked tasks still need an operator. */
  const awaitsMessage = (host: AgentHost, state: HarnessInspection) => {
    const wake = host.harness.wake();
    return !wake.active && wake.at === undefined && state.tasks.length > 0 && state.tasks.every(task => task.state.kind !== "blocked")
      && state.submissions.every(input => state.tasks.some(task => task.record.conversationId === input.conversationId));
  };
  const unfinished = (state: HarnessInspection) => state.submissions.length > 0 || state.tasks.some(foregroundWork);
  const onlyAwaitsMessages = (stores: { host: AgentHost; state: HarnessInspection }[]) => {
    const open = stores.filter(({ state }) => unfinished(state));
    return open.length > 0 && open.every(({ host, state }) => awaitsMessage(host, state));
  };
  const toolReplay = (task: TaskInspection): "safe" | "unsafe" | undefined => {
    if (task.record.kind !== "pi.tool" || task.record.state.status === "terminal") return undefined;
    const replay = (task.record.state.checkpoint as { replay?: unknown } | undefined)?.replay;
    return replay === "safe" || replay === "unsafe" ? replay : undefined;
  };
  /** In-flight commands and replay-unsafe tools cannot safely repeat after restart. */
  const isRestartUnsafe = (task: TaskInspection) => {
    if (task.record.kind === `${scheduleTaskKind(namespace)}.program`) return true;
    if (task.state.kind !== "running" || task.record.kind !== "pi.tool" || task.record.state.status === "terminal") return false;
    const checkpoint = task.record.state.checkpoint as { phase?: unknown; replay?: unknown } | undefined;
    return checkpoint?.phase === "execute" && checkpoint.replay !== "safe";
  };
  class ChatService {
    users?: Users;
    readonly hosts = new Map<string, AgentHost>();
    readonly agents: LoadedAgent[];
    readonly demo: boolean;
    readonly calendars = new Map<string, ReturnType<typeof createSchedules>>();
    readonly enabled = new Set<string>();
    private constructor(agents: LoadedAgent[], demo: boolean, readonly initialize?: ChatInitializer) { this.agents = agents; this.demo = demo; }

    static attach(options: { agents: LoadedAgent[]; hosts: Map<string, AgentHost>; demo?: boolean; initialize?: ChatInitializer; models?: Models }) {
      const service = new ChatService(options.agents, options.demo ?? false, options.initialize);
      if (options.models) modelCatalogs.set(service, options.models);
      for (const [id, host] of options.hosts) service.hosts.set(id, host);
      return service;
    }

    static async open(options: {
      root: string; stateRoot: string; demo: boolean; names?: string[]; extensions?: Extension[];
      /** Definitions already loaded by this host, including explicit preview tool bindings. */
      agents?: LoadedAgent[];
      replySink?: ReplySink; updateDefinitions?: boolean | "when-idle" | "live"; models: Models; initialize?: ChatInitializer;
      resume?: boolean;
      /** The host starts recovery after its adapters and bindings are ready. */
      deferResume?: boolean;
      /** Keep the reopen set stable until the parked owner starts recovery. */
      parked?: Recovery;
      /** Isolated worker: only this key may own a chat. Refuse a shared index before activation. */
      singleChat?: SingleChat;
      /** Calendar policy only; native admitted tasks still recover. */
      schedules?: boolean;
      cwd?: string;
      env?: OpenOptions["env"];
      workspace?: OpenOptions["workspace"];
      repository?: HostRepositoryConfig | PreparedRepository;
      definitionResources?: OpenOptions["definitionResources"];
      reviewActions?: OpenOptions["reviewActions"];
      storage?: StorageFactory;
      settings?: OpenOptions["settings"];
      /** Trusted host binding, applied recursively to primaries and their private children before opening stores. */
      prepareAgent?: (agent: LoadedAgent) => LoadedAgent | Promise<LoadedAgent>;
      artifacts?: ArtifactOptions;
    }) {
      const stateRoot = resolve(options.stateRoot);
      const repository = options.repository
        ? await prepareHostRepository(options.repository, { workingDirs: options.cwd ? [options.cwd] : [] })
        : undefined;
      const prepare = async (definition: LoadedAgent): Promise<LoadedAgent> => {
        const agent = options.prepareAgent ? await options.prepareAgent(definition) : definition;
        return { ...agent,
          ...(agent.delegateAgents ? { delegateAgents: await Promise.all(agent.delegateAgents.map(prepare)) } : {}),
          ...(agent.handoffAgent ? { handoffAgent: await prepare(agent.handoffAgent) } : {}),
        };
      };
      const definitions = options.agents ?? await Promise.all((options.names?.length ? options.names :
        (await catalog(options.root)).filter(entry => entry.runnable).map(entry => entry.id)).map(name => loadAgent(options.root, name)));
      const agents = await Promise.all(definitions.map(prepare));
      const service = new ChatService(agents, options.demo, options.initialize);
      if (options.parked) {
        if (options.resume !== false || options.singleChat) throw new Error("Expected a suspended shared host.");
        storesOf(service).recovery = options.parked;
      }
      const single = options.singleChat && { ...options.singleChat };
      if (single) {
        if (agents.length !== 1 || agents[0].id !== single.agent || !single.source || !single.key ||
            Object.hasOwn(Object.prototype, single.key) || options.schedules !== false || options.resume !== false)
          throw new Error("A single-chat worker requires one suspended agent and an exact route.");
        storesOf(service).singleChat = single;
      }
      const enabled = options.schedules === false ? [] : await enabledAgents(options.root);
      for (const id of enabled) service.enabled.add(id);
      for (const agent of agents) for (const recipient of agent.messages ?? []) {
        if (!agents.some(candidate => candidate.id === recipient)) {
          throw new Error(`${agent.id} messages ${recipient}; include both agents in this service's names.`);
        }
      }
      const models = options.models;
      modelCatalogs.set(service, models);
      if (!options.demo && options.resume !== false) {
        const missing = agents.find(agent => !models.getProvider(agent.model.provider));
        if (missing) {
          const detail = unavailableGatewayAlias(models, missing.model.provider);
          throw new Error(detail ? `${detail.reason} (needed by ${missing.id})` : "Register every agent's provider in the supplied Models catalog.");
        }
      }
      if (options.resume !== false) agents.forEach(agent => checkDefinition(service, agent));
      try {
        if (!options.storage || options.workspace) await privateStateDirectory(stateRoot);
        if (!options.storage) storesOf(service).sqliteRoot = await realpath(stateRoot);
        // An agent's own store and each of its chats' stores open the same way, with the same capabilities.
        const openStore = (agent: LoadedAgent, directory: string, chat?: Chat) => openAgent({
          agent, directory, chat: chat?.id, models,
          execution: options.demo ? "demo" : "live",
          extensions: [...(options.extensions ?? []),
            ...(agent.messages?.length ? [instanceMessagingExtension(namespace, agent, service)] : [])],
          replySink: options.replySink, updateDefinitions: options.updateDefinitions,
          registryExtensions: [service.calendars.get(agent.id)!.extension], parked: options.parked,
          cwd: options.cwd, env: options.env, repository, storage: options.storage, settings: options.settings,
          // The host's record of running workspaces sits beside its stores.
          workspace: options.workspace && { ...options.workspace, ledger: join(stateRoot, "workspaces.json") },
          definitionResources: options.definitionResources, reviewActions: options.reviewActions,
          artifacts: options.artifacts,
        }, chat);
        storesOf(service).open = (agent, chat) => openStore(agent, join(stateRoot, agent.id, "chats", chatNumber(chat.id)), chat);
        storesOf(service).refusal = options.storage?.refusesChats;
        const results = await Promise.allSettled(agents.map(async agent => {
          service.calendars.set(agent.id, createSchedules(namespace, agent, service, options.resume !== false));
          service.hosts.set(agent.id, await openStore(agent, join(stateRoot, agent.id)));
        }));
        const failure = results.find(result => result.status === "rejected");
        if (failure?.status === "rejected") throw failure.reason;
        for (const [agent, host] of service.hosts) {
          const index = await host.harness.snapshot(Chats, context);
          if (index && index.layout !== 2 && Object.keys(index.byId).length) {
            throw new Error(`${join(stateRoot, agent)} holds chats saved by an earlier Dispatch. Each chat now has its own store, and earlier chats are not converted. Move ${stateRoot} aside or choose a new stateRoot to start fresh.`);
          }
          if (options.parked && index) {
            const keys = Object.values(index.keys);
            const count = Object.keys(index.byId).length;
            if ((index.next ?? 0) !== count || keys.length !== count || new Set(keys).size !== count ||
                keys.some(id => !Object.hasOwn(index.byId, id))) throw new Error("Invalid shared chat keys.");
            for (const [id, chat] of Object.entries(index.byId)) {
              const number = chatNumber(id);
              if (id !== `${agent}:${number}` || !/^[1-9]\d*$/.test(number) || Number(number) > count || chat.id !== id || chat.agent !== agent ||
                  chat.conversationId !== ROOT_CONVERSATION_ID) throw new Error("Invalid shared chat index.");
            }
            for (const [id, mark] of Object.entries(index.open ?? {})) {
              if (mark !== true || !Object.hasOwn(index.byId, id)) throw new Error("Invalid chat reopen mark.");
              const file = join(stateRoot, agent, "chats", chatNumber(id), "session.sqlite");
              if (!(await lstat(file)).isFile() || await realpath(file) !== file) throw new Error("Expected an existing chat store.");
            }
          }
          if (single && index) {
            const id = `${agent}:1`;
            const chat = index.byId[id];
            const count = chat ? 1 : 0;
            if ((index.initializing !== undefined && (!chat || index.initializing !== id || !index.open?.[id])) ||
                (index.next ?? 0) !== count || Object.keys(index.byId).length !== count || Object.keys(index.keys).length !== count ||
                Object.keys(index.open ?? {}).some(key => !chat || key !== id || index.open![key] !== true) ||
                (chat && (index.keys[single.key] !== id || chat.id !== id || chat.agent !== agent ||
                  chat.conversationId !== ROOT_CONVERSATION_ID || chat.source !== single.source)))
              throw new Error("Cannot verify a single isolated conversation. Reconcile the saved index.");
          }
          const { sqliteRoot, dormant, unanswered } = storesOf(service);
          if (!sqliteRoot || !index) continue;
          for (const [id, chat] of Object.entries(index.byId)) {
            if (index.open?.[id]) continue;
            try {
              if (chat.id !== id || chat.agent !== agent) throw new Error("Invalid indexed chat.");
              const status = await dormantStatus(sqliteRoot, namespace, chat, !!options.parked);
              if (status.holds.length) dormant.set(id, status.holds);
              if (status.unanswered) unanswered.add(id);
            } catch {
              reportError("Could not verify dormant chat store:", id);
              dormant.set(id, undefined);
            }
          }
        }
        const sweep = storesOf(service).sweep = setInterval(() => {
          const stores = storesOf(service);
          if (!stores.recovery || stores.started) void closeIdle(service);
        }, idleCloseMs / 2);
        sweep.unref();
        if (options.resume !== false) {
          for (const agent of agents) await service.calendars.get(agent.id)!.reconcile(service.host(agent.id), enabled.includes(agent.id));
        }
        if (options.resume !== false && !options.deferResume) await service.start();
        return service;
      } catch (error) { await service.close(); throw error; }
    }

    host(agent: string) {
      const host = this.hosts.get(agent);
      if (!host) throw new Error(`Agent not served: ${agent}`);
      return host;
    }

    async start() {
      await this.resume();
      for (const agent of this.agents) {
        if (!this.enabled.has(agent.id) || agent.trigger.mode === "manual") continue;
        // resume() already scheduled any live loop. Only bootstrap a new store:
        // replacing a paused, cancelled or failed loop needs an explicit start.
        const host = this.host(agent.id);
        if (!(await host.state()).loopId) await host.start();
      }
    }

    /** Enable scheduling in every agent's own store, in the chats left with unsettled work, and in chat stores opened later. */
    async resume() {
      this.agents.forEach(agent => checkDefinition(this, agent));
      await this.restoreOpenChats();
      const stores = await this.stores();
      const seen = new Set<AgentHost>();
      for (const { host } of stores) await checkSavedModels(this, host, seen);
      storesOf(this).recovery?.beforeResume();
      storesOf(this).recovery?.signal.throwIfAborted();
      storesOf(this).singleChat?.ingress?.throwIfAborted();
      storesOf(this).started = true;
      for (const host of this.hosts.values()) host.harness.resume();
      for (const [id, opened] of storesOf(this).chats) await activate(this, (await this.chat(id))!, await opened);
    }

    /** Reopen the recorded chat stores without changing whether scheduling is enabled. */
    async restoreOpenChats(cancellation?: { chat?: string }) {
      // Never claim service-wide cancellation with an unverified target.
      if (cancellation && [...storesOf(this).dormant.values()].includes(undefined))
        throw new Error("Cannot verify all dormant chat stores.");
      if (cancellation?.chat) {
        const chat = await this.chat(cancellation.chat);
        if (!chat) throw new Error("Unknown conversation.");
        await chatStore(this, chat);
      }
      for (const host of this.hosts.values()) {
        const index = await host.harness.snapshot(Chats, context);
        if (!index) continue;
        const ids = Object.keys(index.open ?? {});
        // Only an explicit service-wide Stop also owns dormant queues.
        if (cancellation) for (const [id, holds] of storesOf(this).dormant) {
          if (holds && index.byId[id] && !index.open?.[id]) ids.push(id);
        }
        for (const id of ids) {
          const chat = index.byId[id];
          if (chat) await (cancellation ? chatStore : openChat)(this, chat);
        }
      }
    }

    /** Stop ingress before looking up the chat. An in-flight transfer can still create it. */
    async cancelSingleChat() {
      const route = storesOf(this).singleChat;
      if (!route) throw new Error("Not an isolated conversation.");
      const ingress = this.host(route.agent);
      await cancelStores([ingress]);
      const chat = await this.find(route.agent, route.key);
      if (chat) await this.stop(chat.id);
      for (const { host, chat: id } of await this.stores()) {
        const state = await host.harness.inspect(context);
        if (state.tasks.length) throw new Error("Conversation cancellation still pending.");
        for (const item of state.submissions) {
          if (!id || id !== chat?.id || item.status !== "queued" ||
              !await savedSelfMessage(host.storage, namespace, id, item, context))
            throw new Error("Conversation cancellation still pending.");
        }
      }
    }

    /** Withdraw exclusive work in a suspended, single-chat service. Not a user Stop. */
    async withdrawInput(agent: string, chat: string, key: string) {
      if (storesOf(this).started || !key) throw new Error("Withdrawal requires a suspended service and input key.");
      await this.restoreOpenChats({ chat });
      const stores = await this.stores();
      const target = stores.find(store => store.chat === chat)?.host;
      if (!target || stores.length !== 2 || stores.some(store => store.agent !== agent || (store.chat && store.chat !== chat)))
        throw new Error("Withdrawal requires one isolated chat.");
      const input = await target.storage.submissionByRequest(target.conversation.id, key, context);
      if (input && (input.type !== "input" || !input.entry)) throw new Error("Unexpected withdrawal receipt.");
      const adapter = `${namespace}.${(await this.chat(chat))!.source}`;
      let requests: SubmissionRecord[] = [];
      for (const { host } of stores) {
        const state = await host.harness.inspect(context);
        if (state.scheduling !== "paused" || state.tasks.some(task => task.state.kind === "blocked"))
          throw new Error("Withdrawal requires suspended stores without blocked tasks.");
        // The host verifies its own wake and route before calling, even if the
        // transfer from the index hasn't yet placed the input in the chat.
        const transfer = `${adapter}-${host === target ? "turn" : "incoming"}`;
        const tasks = state.tasks.filter(({ record }) => {
          const wake = record.input as { key?: string; runtimeWake?: boolean } | null;
          return !(record.conversationId === host.conversation.id && record.background && record.kind === transfer &&
            wake?.runtimeWake === true && wake.key === key);
        });
        const wakes = state.tasks.length - tasks.length;
        if (wakes && (wakes !== 1 || !(await host.state()).hostExtensions?.includes(adapter)))
          throw new Error("Cannot prove adapter wake ownership.");
        if (host !== target || !input) {
          if (tasks.length || state.submissions.length) throw new Error("Cannot prove exclusive input ownership.");
          continue;
        }
        const exclusive = await host.harness.commit(tx =>
          exclusiveDelegations(tx, host.conversation.id, agent, input, state.submissions, tasks), context);
        if (!exclusive) throw new Error("Cannot prove exclusive input ownership.");
        requests = exclusive;
      }
      // A transferred message may not have reached the chat yet. Even after
      // placement, it need not own the saved request or its open question.
      await abortStores(stores.map(store => store.host));
      for (const request of requests)
        await recordRequestCancellation(target.harness, request.conversationId, context, request.id);
      for (const { host } of stores) {
        const state = await host.harness.inspect(context);
        if (state.tasks.length || state.submissions.length) throw new Error("Withdrawal still pending.");
      }
    }

    /** Call `listener` on chat activation, not suspended inspection. Returns a function that stops the calls. */
    onChatOpen(listener: (chat: Chat, host: AgentHost) => void | Promise<void>) {
      const { opened } = storesOf(this);
      opened.add(listener);
      return () => { opened.delete(listener); };
    }

    /** Every open store: each agent's own, then each open chat's. A closed chat store holds no runnable work. */
    async stores() {
      const chats = await Promise.all([...storesOf(this).chats].map(async ([id, opened]) => {
        const host = await opened.catch(() => undefined);
        return host ? [{ agent: id.split(":")[0], chat: id, host }] : [];
      }));
      return [...[...this.hosts].map(([agent, host]) => ({ agent, chat: undefined as string | undefined, host })), ...chats.flat()];
    }

    async schedules() {
      return (await Promise.all([...this.calendars].map(([id, calendar]) => calendar.inspect(this.host(id))))).flat();
    }

    async scheduledProgram(agent: string, taskId: number) {
      const { tasks } = await this.host(agent).harness.inspect(context);
      return tasks.find(task => task.record.id === taskId)?.state.kind;
    }

    /** Unlike receipt(), this observation must never open or resume a conversation. */
    async scheduledSubmission(id: string, submissionId: number) {
      requireVerifiedStore(this, id);
      const { chats, sqliteRoot } = storesOf(this);
      const opened = chats.get(id);
      if (opened) return (await opened).storage.submission(submissionId as SubmissionId, context);
      if (sqliteRoot) {
        const { readScheduledSubmission } = await import("./watch-reader.js");
        const chat = await this.chat(id);
        if (chat) return readScheduledSubmission(sqliteRoot, id, submissionId, namespace, chat);
      }
    }

    /** Whether work here needs this process. Work that waits for a person does not: their message reopens it. */
    async busy() {
      if (storesOf(this).dormant.size) return true;
      return (await Promise.all((await this.stores()).map(async ({ host }) => {
        const state = await host.harness.inspect(context);
        return unfinished(state) && !awaitsMessage(host, state);
      }))).some(Boolean);
    }

    /** Whether all unfinished work waits for a message that has not come. */
    async awaitingPeople() {
      return onlyAwaitsMessages(await Promise.all((await this.stores()).map(async ({ host }) =>
        ({ host, state: await host.harness.inspect(context) }))));
    }

    /** Drain admitted native work: `"idle"` waits for all foreground work; `"restart"` waits only for restart-unsafe tools. */
    async waitForIdle(signal?: AbortSignal, mode: "idle" | "restart" = "idle") {
      let revision = 0;
      let wake: (() => void) | undefined;
      const observed = new Map<AgentHost, { detach(): void }>();
      const unsubscribe = { [Symbol.iterator]: () => observed.values() };
      try {
        while (true) {
          signal?.throwIfAborted();
          // A delivery can open another chat's store while this waits; its opening commit advances a watched store.
          const dormant = [...storesOf(this).dormant.values()];
          const hosts = (await this.stores()).map(store => store.host);
          for (const host of hosts) if (!observed.has(host)) observed.set(host, host.harness.observeCommits({ advance: () => {
            revision++; wake?.();
          }, end: () => { revision++; wake?.(); } }));
          const seen = revision;
          const states = await Promise.all(hosts.map(host => host.harness.inspect(context)));
          if (revision !== seen) continue;
          const tasks = states.flatMap(state => state.tasks).filter(foregroundWork);
          const submissions = states.flatMap(state => state.submissions);
          if (dormant.includes(undefined)) throw new Error("Cannot verify all dormant chat stores.");
          if (mode === "restart") {
            if (!tasks.some(isRestartUnsafe)) return;
          } else {
            if (!tasks.length && !submissions.length && !dormant.length) return;
            const blocked = tasks.find(task => task.state.kind === "blocked");
            if (blocked) throw new Error(`Native task ${blocked.record.id} is blocked; inspect saved session activity before resuming.`);
            if (!tasks.length) throw new Error("Saved input is held without an active task; inspect session history before resuming.");
            if (onlyAwaitsMessages(hosts.map((host, index) => ({ host, state: states[index] }))))
              throw new Error("The remaining work waits for a person's reply in its conversation.");
          }
          await new Promise<void>((resolve, reject) => {
            const finish = () => { signal?.removeEventListener("abort", abort); wake = undefined; resolve(); };
            const abort = () => { wake = undefined; reject(signal?.reason); };
            wake = finish;
            signal?.addEventListener("abort", abort, { once: true });
            if (signal?.aborted) abort();
            else if (revision !== seen) finish();
          });
        }
      } finally { for (const observation of unsubscribe) observation.detach(); }
    }

    /** Unfinished is not necessarily executing: failed runs may retain queued input. */
    async activity() {
      const stores = storesOf(this);
      const dormant = new Map(stores.dormant);
      const unsettled = new Set<string>();
      const hosts = await Promise.all((await this.stores()).map(async ({ agent, chat, host }) => {
        if (chat) dormant.delete(chat);
        const state = await host.harness.inspect(context);
        if (chat && (state.scheduling !== "running" || state.tasks.length || state.submissions.length)) unsettled.add(chat);
        const tasks = state.tasks.filter(foregroundWork);
        const ids = new Set([...tasks.map(task => task.record.conversationId), ...state.submissions.map(item => item.conversationId)]);
        const conversations = await Promise.all([...ids].map(async id => {
          const live = await host.harness.snapshot(LiveDoc, id, context);
          const pending = state.submissions.filter(item => item.conversationId === id);
          const work = tasks.filter(task => task.record.conversationId === id);
          // Other conversations are private children of a chat, or an agent's own scheduled work.
          return { id: chat && id === ROOT_CONVERSATION_ID ? chat : `${chat ?? agent}/${id}`,
            queued: pending.filter(item => item.status === "queued").length,
            held: pending.length > 0 && work.length === 0,
            tasks: work.map(task => {
              const replay = toolReplay(task);
              return { id: task.record.id, kind: task.record.kind, state: task.state.kind,
                ...(replay ? { replay } : {}), restartSafe: !isRestartUnsafe(task) };
            }),
            ...(live?.compactions?.length ? { compactions: live.compactions } : {}),
            ...(live?.compactionFailure ? { compactionFailure: live.compactionFailure } : {}) };
        }));
        return { agent, ...(chat ? { chat } : {}), scheduling: state.scheduling, conversations,
          busy: tasks.length > 0 || state.submissions.length > 0, restartSafe: !tasks.some(isRestartUnsafe) };
      }));
      for (const [chat, holds] of dormant) {
        if (!holds) throw new Error("Cannot verify all dormant chat stores.");
        hosts.push({ agent: chat.split(":")[0], chat, scheduling: "paused", busy: true, restartSafe: true,
          conversations: holds.map(item => ({ ...item, held: true, tasks: [] })) });
      }
      const unanswered = stores.started ? [...stores.unanswered].filter(id => !unsettled.has(id)) : [];
      return { busy: hosts.some(host => host.busy), restartSafe: hosts.every(host => host.restartSafe), hosts,
        ...(unanswered.length ? { unanswered } : {}) };
    }

    async list(): Promise<Chat[]> {
      const lists = await Promise.all([...this.hosts.values()].map(async host =>
        Object.values((await host.harness.snapshot(Chats, context))?.byId ?? {})));
      return lists.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }

    async watchList(listener: (chats: Chat[]) => Promise<void>) {
      const watches = await Promise.all([...this.hosts.values()].map(async host => {
        await host.harness.commit(async tx => { await tx.doc(Chats); }, context);
        return host.harness.watchDoc(Chats, context);
      }));
      let pending = Promise.resolve();
      const changed = () => pending = pending.then(async () => listener(await this.list()));
      for (const watch of watches) watch?.start(changed);
      await changed();
      return { stop: async () => { await Promise.all(watches.map(watch => watch?.stop())); await pending; } };
    }

    /** Read-only index lookup that never opens a chat's store. */
    async chat(id: string): Promise<Chat | undefined> {
      const agent = id.split(":")[0];
      const host = this.hosts.get(agent);
      if (!host) return undefined;
      return (await host.harness.snapshot(Chats, context))?.byId[id];
    }

    async create(agent: string, source: Chat["source"], key: string, title = "New chat", origin?: JsonObject, ownership?: CreateChatOptions): Promise<Chat> {
      // A host that could never open the chat's store saves nothing for it: no list entry and no reopen mark.
      const { open, refusal, singleChat, recovery } = storesOf(this);
      const ingress = singleChat?.ingress ?? recovery?.signal;
      ingress?.throwIfAborted();
      if (singleChat && (agent !== singleChat.agent || key !== singleChat.key || source !== singleChat.source))
        throw new Error("An isolated conversation cannot create an independent recipient.");
      if (refusal || !open) throw new Error(refusal ?? "This service was attached to stores it did not open and cannot create a chat.");
      const owner = this.host(agent).harness;
      const chat = await owner.commit(async tx => {
        const index = await tx.doc(Chats);
        ingress?.throwIfAborted();
        const existing = index.keys[key];
        if (existing) {
          const chat = index.byId[existing];
          if (origin && chat.origin && !isDeepStrictEqual(origin, chat.origin)) throw new Error("Conversation already has a different origin.");
          if (ownership?.ownerUserId && chat.visibility !== "shared") {
            if (chat.ownerUserId && chat.ownerUserId !== ownership.ownerUserId) {
              throw Object.assign(new Error("Conversation key is not accessible to this user."), { status: 403 });
            }
          }
          requireVerifiedStore(this, existing);
          return JSON.parse(JSON.stringify(chat)) as Chat;
        }
        const number = (index.next ?? 0) + 1;
        const chat: Chat = {
          id: `${agent}:${number}`, agent, conversationId: ROOT_CONVERSATION_ID,
          source, ...(origin ? { origin } : {}),
          ...(ownership?.ownerUserId ? { ownerUserId: ownership.ownerUserId } : {}),
          ...(ownership?.visibility ? { visibility: ownership.visibility } : {}),
          ...(ownership?.participants?.length ? { participants: [...new Set(ownership.participants)] } : {}),
          title: title.trim().slice(0, 120) || "New chat", createdAt: new Date().toISOString(),
        };
        index.next = number;
        index.layout = 2;
        index.byId[chat.id] = chat;
        index.keys[key] = chat.id;
        // A crash before first open must not look like a missing, settled SQLite store.
        if (storesOf(this).sqliteRoot || singleChat) index.open = { ...index.open, [chat.id]: true };
        if (singleChat) index.initializing = chat.id;
        return chat;
      }, context);
      // Verify the old binding before adopting an origin in either store.
      const host = await chatStore(this, chat);
      if (origin && !chat.origin) {
        const adopted = await owner.commit(async tx => {
          const current = (await tx.doc(Chats)).byId[chat.id];
          if (current.origin) {
            if (!isDeepStrictEqual(origin, current.origin)) throw new Error("Conversation already has a different origin.");
            return false;
          }
          current.origin = origin;
          return true;
        }, context);
        chat.origin = origin;
        if (adopted) await host.harness.commit(async tx => {
          (await tx.doc(Identity)).origin = origin;
          await this.initialize?.(tx, chat, host);
        }, context);
      }
      if (storesOf(this).started) await activate(this, chat, host);
      return chat;
    }

    async find(agent: string, key: string) {
      const index = await this.host(agent).harness.snapshot(Chats, context);
      const id = index?.keys[key];
      return id ? index!.byId[id] : undefined;
    }

    /** The chat's entry, its open store and its conversation. Use the store for this operation; an idle one closes later. */
    async resolve(id: string) {
      const chat = (await this.host(id.split(":")[0]).harness.snapshot(Chats, context))?.byId[id];
      if (!chat) throw new Error("Unknown conversation.");
      const host = await openChat(this, chat);
      return { host, chat, conversation: host.conversation };
    }

    /** Native submit, wait and compact can start scheduling before the host resumes. */
    async resolveForExecution(id: string) {
      const resolved = await this.resolve(id);
      if (!active.has(resolved.host)) {
        checkDefinition(this, this.agents.find(agent => agent.id === resolved.chat.agent)!);
        await checkSavedModels(this, resolved.host);
      }
      return resolved;
    }

    /** Commit in the chat's own store. `conversationId` is the chat's conversation there. */
    async inChat<T>(id: string, change: (tx: Tx, conversationId: ConversationId) => T | Promise<T>): Promise<T> {
      const ingress = storesOf(this).singleChat?.ingress ?? storesOf(this).recovery?.signal;
      ingress?.throwIfAborted();
      const { conversation } = await this.resolve(id);
      if (!ingress) return conversation.commit(tx => change(tx, conversation.id), context);
      return conversation.commit(async tx => {
        ingress.throwIfAborted();
        const result = await change(tx, conversation.id);
        ingress.throwIfAborted();
        return result;
      }, context);
    }

    async rename(id: string, title: string) {
      await this.host(id.split(":")[0]).harness.commit(async tx => {
        const chat = (await tx.doc(Chats)).byId[id];
        if (!chat) throw new Error("Unknown conversation.");
        chat.title = title.trim().slice(0, 120) || "New chat";
      }, context);
    }

    /** Shared validation for client commands and host-side durable channel tasks.
     * Tasks can commit the resulting draft with their delivery receipt in one native transaction. */
    async prepareInput(id: string, text: string, requestId: string, options: {
      source?: string; mode?: "followUp" | "steer"; files?: AttachmentFile[];
      metadata?: JsonObject; continuation?: boolean; identity?: InboundIdentity; audience?: UserIdentity[];
      actor?: "user" | "agent" | "runtime";
    } = {}): Promise<SubmissionDraft> {
      const { source = "web", mode = "followUp", files = [], metadata = {}, continuation = false } = options;
      const original = prepareContent(text, files);
      if (typeof requestId !== "string" || !requestId.trim()) throw new Error("A request ID is required.");
      if (typeof source !== "string" || !source.trim()) throw new Error("A source is required.");
      const { chat } = await this.resolveForExecution(id);
      if (files.some(file => file.mimeType.startsWith("image/"))) {
        const agent = this.agents.find(agent => agent.id === chat.agent)!;
        if (!modelCatalogs.get(this)?.getModel(agent.model.provider, agent.model.id)?.input.includes("image"))
          throw new ContentError("This authored model does not accept images. Remove the image or choose an image-capable agent.");
      }
      if (source === "delegate" && (!this.users || continuation || chat.source !== "delegate" ||
          !options.identity || chat.origin?.delegate !== options.identity.handle)) {
        throw new ContentError("A delegate requires its own enrolled conversation.");
      }
      const actor = continuation || source === "schedule" ? "runtime"
        : source === "agent" || source === "delegate" || options.actor === "agent" ? "agent"
        : options.actor === "runtime" ? "runtime" : "user";
      const sender = !continuation && (source === "delegate" || actor !== "agent")
        ? this.users?.attribution(chat.agent, source, options.identity, options.audience)
        : undefined;
      if (sender && chat.visibility === "private" && chat.ownerUserId) {
        const actorOwner = (sender.data.userId ?? sender.data.delegatedFor ?? sender.data.scheduledFor) as string | undefined;
        if (actorOwner && actorOwner !== chat.ownerUserId) {
          throw new ContentError("This conversation belongs to another enrolled user.");
        }
      }
      const content = !sender ? original : typeof original === "string" ? `${sender.label}:\n${original}`
        : [{ type: "text" as const, text: sender.label + ":" }, ...original];
      const internal = source === "agent" || source === "schedule";
      return {
        type: "input", content, requestId, whenBusy: continuation ? "reject" : internal ? mode : "steer",
        entry: { kind: `${namespace}.message`, data: { ...metadata, ...(sender ? { ...sender.data, text: metadata.text ?? text } : {}), source,
          actor,
          ...(files.length ? { text: metadata.text ?? text, attachments: files } : {}) } },
      };
    }

    async submit(id: string, text: string, requestId: string, mode: "followUp" | "steer" = "followUp", source: Chat["source"] = "web", files: AttachmentFile[] = [], identity?: InboundIdentity) {
      return admit(this, id, async () => {
        const draft = await this.prepareInput(id, text, requestId, { mode, source, files, identity });
        const { chat, conversation } = await this.resolveForExecution(id);
        const submission = await conversation.submit(draft, context);
        if (chat.title === "New chat") await this.rename(id, text || files[0]?.name || "Attachment");
        return { submissionId: submission.id };
      });
    }

    async receipt(id: string, submissionId: number) {
      const { host, conversation } = await this.resolve(id);
      const submission = await host.harness.submission(submissionId as SubmissionId, context);
      const record = await submission?.status(context);
      if (!record || record.conversationId !== conversation.id) throw new Error("Unknown submission.");
      return record;
    }

    async wait(id: string, submissionId: number, signal?: AbortSignal) {
      const { host, conversation } = await this.resolve(id);
      const ctx = signal ? withAbortSignal(signal, context) : context;
      const submission = await host.harness.submission(submissionId as SubmissionId, ctx);
      const record = await submission?.status(ctx);
      if (!record || record.conversationId !== conversation.id) throw new Error("Unknown submission.");
      if (record.status === "done" || record.status === "unanswered") return record;
      await this.resolveForExecution(id);
      return submission!.wait(ctx);
    }

    async message(from: string, message: InstanceMessage, requestId: string) {
      return messaging(this, from).send(from, message, requestId, context);
    }

    async messageStatus(from: string, taskId: number) {
      return messaging(this, from).status(from, taskId, context);
    }

    async agentInstances(from: string) {
      return messaging(this, from).instances(from);
    }

    async waitForAgent(from: string, taskId: number, signal?: AbortSignal) {
      return messaging(this, from).wait(from, taskId, signal ? withAbortSignal(signal, context) : context);
    }

    async stop(id: string) {
      await admit(this, id, async () => {
        const chat = await this.chat(id);
        if (!chat) throw new Error("Unknown conversation.");
        await cancelStores([await chatStore(this, chat)]);
        await leaveResources(this, namespace, id);
      });
    }

    async compact(id: string, instructions?: string) {
      if (instructions !== undefined && typeof instructions !== "string") throw new Error("Compaction instructions must be text.");
      const { conversation } = await this.resolveForExecution(id);
      return { taskId: await conversation.compact(instructions, context) };
    }

    async watch(id: string, listener: (snapshot: ChatSnapshot) => Promise<void>) {
      const { host } = await this.resolve(id);
      const { watched, used } = storesOf(this);
      watched.set(id, (watched.get(id) ?? 0) + 1);
      let watching = true;
      const unwatch = () => {
        if (!watching) return;
        watching = false;
        const others = watched.get(id)! - 1;
        if (others) watched.set(id, others); else watched.delete(id);
        used.set(id, Date.now());
      };
      return watchChat(this, id, host, listener, unwatch);
    }

    /** Poll the exact open host without resolving, activating or extending its idle lifetime. */
    async observeOpen(id: string): Promise<ChatSnapshot | "idle" | false | null> {
      const stores = storesOf(this);
      const opened = stores.chats.get(id);
      const current = () => !stores.shuttingDown && !stores.closing.has(id) && stores.chats.get(id) === opened;
      if (!current()) return null;
      if (!opened) return false;
      const host = await opened;
      if (!current()) return null;
      if ((await host.harness.snapshot(Identity, context))?.id !== id) return null;
      const state = await host.harness.inspect(context);
      if (!current() || state.scheduling === "closing") return null;
      if (state.scheduling === "paused") return false;
      if (!state.tasks.length && !state.submissions.length) return "idle";
      let value!: ChatSnapshot;
      const watch = await watchChat(this, id, host, async snapshot => { value = snapshot; });
      await watch.stop();
      return current() ? value : null;
    }

    async snapshot(id: string) {
      let value!: ChatSnapshot;
      const watch = await this.watch(id, async snapshot => { value = snapshot; });
      await watch.stop();
      return value;
    }

    async artifact(id: string, artifactId: string) {
      const { host, conversation } = await this.resolve(id);
      const record = (await host.harness.snapshot(Artifacts, conversation.id, context))?.records[artifactId];
      if (!record) throw new Error("Unknown artifact in this conversation.");
      return { artifact: record, bytes: await host.artifacts.read(conversation.id, record) };
    }

    async close() {
      const open = storesOf(this);
      clearInterval(open.sweep);
      // Keep writers usable until every open store can be sealed together.
      // An admission may have opened another store while we awaited the last.
      const ready = new Map<Promise<AgentHost>, AgentHost>();
      while (true) {
        const pending = [...open.chats.values()].filter(item => !ready.has(item));
        if (!pending.length && !open.closing.size) break;
        await Promise.allSettled([...open.closing.values(), ...pending.map(async item => ready.set(item, await item))]);
      }
      open.shuttingDown = true;
      // No await before all native writers have entered close(). Retain every
      // mark: the last calendar or peer admission may have just committed.
      const hosts = [...this.hosts.values(), ...[...open.chats.values()].map(item => ready.get(item)!)];
      const results = await Promise.allSettled(hosts.map(host => host.close()));
      open.chats.clear();
      open.dormant.clear();
      open.unanswered.clear();
      this.hosts.clear();
      const failure = results.find(result => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    }
  }

  async function watchChat(service: ChatService, id: string, host: AgentHost,
    listener: (snapshot: ChatSnapshot) => Promise<void>, unwatch?: () => void) {
    const { conversation } = host;
    const watches: { stop(): Promise<unknown> }[] = [];
    let pending = Promise.resolve();
    const stop = async () => {
      try {
        await Promise.all(watches.map(watch => watch.stop()));
        await pending;
      } finally { unwatch?.(); }
    };
    try {
      // Attach before loading history so commits during history reads are not lost.
      const watch = await conversation.watch(context);
      watches.push(watch);
      const handoffWatch = await host.harness.watchDoc(Handoffs, conversation.id, context);
      if (handoffWatch) watches.push(handoffWatch);
      const workflowWatch = await host.harness.watchDoc(workflowState(namespace), context);
      if (workflowWatch) watches.push(workflowWatch);
      const sharedWorkflowWatch = await host.harness.watchDoc(sharedWorkflowDoc(namespace), context);
      if (sharedWorkflowWatch) watches.push(sharedWorkflowWatch);
      const saved = new Map<number, EntryRecord>();
      let cursor: Cursor | undefined;
      do {
        const page = await conversation.entries({}, 250, cursor, context);
        for (const entry of page.items) saved.set(entry.id, entry);
        cursor = page.next;
      } while (cursor);
      let cachedEntriesKey = "";
      let cachedSortedEntries: EntryRecord[] = [];
      let cachedMessages: ChatMessage[] = [];
      let cachedStateKey = "";
      let cachedToolTasks: TaskRecord<unknown, unknown, unknown>[] = [];
      let cachedSubmissions: SubmissionRecord[] = [];
      let cachedDeliveries = false;
      const project = async (view: ConversationView) => {
        // Coalesced watch calls can skip past the transcript window. Fill that
        // gap from native history before combining it with the newest frame.
        if (view.before !== undefined && !saved.has(view.before)) {
          let cursor: Cursor | undefined;
          do {
            const page = await conversation.entries({ maxEntryId: view.before }, 250, cursor, context);
            for (const entry of page.items) saved.set(entry.id, entry);
            cursor = page.next;
          } while (cursor);
        }
        for (const entry of view.entries) saved.set(entry.id, entry);
        const chat = await service.chat(id);
        if (!chat || chat.id !== id || chat.conversationId !== conversation.id) throw new Error("Unknown conversation.");
        const live = view.docs["pi.live"] as unknown as LiveState | undefined;
        const inbox = view.docs["pi.inbox"] as { items?: unknown[] } | undefined;
        // Pi's structural view mounts only its built-in documents.
        const handoffs = handoffWatch?.value;
        const lastEntryId = view.entries.at(-1)?.id ?? 0;
        const entriesKey = `${saved.size}:${lastEntryId}`;
        if (entriesKey !== cachedEntriesKey) {
          cachedSortedEntries = [...saved.values()].sort((a, b) => a.id - b.id);
          cachedMessages = projectChatMessages(namespace, cachedSortedEntries);
          cachedEntriesKey = entriesKey;
        }
        const toolSig = (live?.tools ?? []).map(t => `${t.callId}:${t.status}`).join(",");
        const nestedSig = (live?.nestedTools ?? []).map(t => `${t.callId}:${t.status}`).join(",");
        const stateKey = `${entriesKey}|${live?.run?.taskId ?? ""}|${(live?.run?.inputs ?? []).join(",")}|${inbox?.items?.length ?? 0}|${toolSig}|${nestedSig}|${live?.runFailure?.reason ?? ""}|${Object.keys(handoffs?.jobs ?? {}).length}`;
        if (stateKey !== cachedStateKey) {
          const inspection = await host.harness.inspect(context);
          const toolTasks: TaskRecord<unknown, unknown, unknown>[] = [];
          let toolCursor: Cursor | undefined;
          do {
            const page = await host.storage.scanTasks({conversationId: conversation.id, kind:"pi.tool"}, 250, toolCursor, context);
            toolTasks.push(...page.items); toolCursor = page.next;
          } while (toolCursor);
          const submissions: SubmissionRecord[] = [];
          let submissionCursor: Cursor | undefined;
          do {
            const page = await host.storage.scanSubmissions({ conversationId: conversation.id }, 250, submissionCursor, context);
            submissions.push(...page.items); submissionCursor = page.next;
          } while (submissionCursor);
          cachedToolTasks = toolTasks;
          cachedSubmissions = submissions;
          cachedDeliveries = inspection.tasks.some(({ record }) =>
            record.conversationId === conversation.id && (record.kind === `${namespace}.instance-message` || record.kind === WAIT_WAKE_TASK_KIND));
          cachedStateKey = stateKey;
        }
        return {
          chat, messages: cachedMessages,
          toolCalls: projectChatTools(cachedSortedEntries, live, cachedToolTasks),
          turns: projectChatTurns(cachedSubmissions),
          running: !!live?.run, queued: inbox?.items?.length ?? 0,
          partial: messageText(live?.generation?.message?.content),
          partialThinking: messageThinking(live?.generation?.message?.content),
          tools: live?.tools?.filter(tool => tool.status !== "done").map(tool => tool.name) ?? [],
          error: live?.generation?.retry?.error ?? live?.compactionFailure?.error ?? null, demo: service.demo,
          ...(live?.compactions?.length ? { compactions: live.compactions } : {}),
          ...(live?.compactionFailure ? { compactionFailure: live.compactionFailure } : {}),
          ...(live?.generation?.retry ? { retry: { attempt: live.generation.attempt, ...live.generation.retry } } : {}),
          background: cachedDeliveries || Object.values(handoffs?.jobs ?? {}).some(job => job.status === "working")
            // A run that waits for a person is not working.
            || Object.values(workflowWatch?.value?.runs ?? {}).some(run => run.status === "running")
            || Object.values(sharedWorkflowWatch?.value?.runs ?? {}).some(saved =>
              saved.run.status === "running" || saved.run.status === "stopping"
              || ((saved.run.status === "finished" || saved.run.status === "stopped") && saved.released?.done !== true)),
        } satisfies ChatSnapshot;
      };
      const notify = (view: ConversationView) => {
        pending = pending.then(async () => { await listener(await project(view)); });
        return pending;
      };
      await notify(watch.value);
      // A poll only needs the acquired frame, never subscription callbacks.
      if (unwatch) {
        watch.start(async call => { if (call.kind === "value") await notify(call.value); });
        for (const work of [handoffWatch, workflowWatch, sharedWorkflowWatch]) work?.start(() => notify(watch.value));
      }
      return { stop, closed: watch.closed };
    } catch (error) { await stop(); throw error; }
  }

  return { Chats, ChatIdentity: Identity, ChatService };
}

export type ChatService = ReturnType<ReturnType<typeof createChats>["ChatService"]["attach"]>;
