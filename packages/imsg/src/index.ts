import { createHash } from "node:crypto";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Type } from "typebox";
import { defineDoc, defineExtension, defineSignal, defineTask, defineTool,
  type ConversationId, type DocumentReader, type TaskId, type TaskRuntime, type Tx } from "@earendil-works/pi-durable";
import { ContentError, context, requestReply, savedTimedReply,
  type Adapter, type ParkedAdapter, type ChatService, type ReplyDestination, type Runner } from "@dispatch/runner";
import { matchesPart, MessagesRpc, RpcError, scan, type Chat, type Message } from "./rpc.js";
import { incomingImages, stageTable } from "./attachments.js";
import { messageParts, type MessagePart } from "./text.js";
import {
  hasSendEnabled, inboxAgent, resolveImsgRoute, sameParticipants, targetAgents, validateImsgOptions,
  type ImsgOptions, type ImsgRoute, type ImsgRouteMatch, type ResolvedImsgRoute,
} from "./routing.js";

export { resolveImsgRoute, type ImsgOptions, type ImsgRoute, type ImsgRouteMatch, type ResolvedImsgRoute };

type Destination = ReplyDestination & { chatId: number };
type Delivery = { destination: Destination; key: string; text: string; previous?: number; agent?: string };
type SendState = { phase: "deliver"; parts?: MessagePart[]; index?: number; since?: number; attemptedAt?: number; sentText?: string };
type OutboxEntry = { bodyHash: string; guid?: string; chatGuid?: string; to?: string; attemptedAt: number };
type HistoryMessage = Message & { created_at?: string };

const aborted = { status: "terminal", outcome: { status: "aborted" } } as const;
const done = { status: "terminal", outcome: { status: "completed", result: null } } as const;
const failed = (message: string) => ({ status: "terminal", outcome: { status: "failed", error: { message } } }) as const;
const retryMs = 5_000;

export function createAdapter(options: ImsgOptions): Adapter {
  validateImsgOptions(options);
  return {
    prepare: async ({ runner }) => prepare(runner, options),
    prepareParked: async ({ runner }) => prepare(runner, structuredClone(options)).parked(),
  };
}

function prepare(runner: Runner, options: ImsgOptions) {
  const { connection } = options;
  const primaryAgent = inboxAgent(options);
  const configuredAgents = targetAgents(options);
  const name = `${runner.namespace}.imsg.${createHash("sha256").update(connection).digest("hex")}`;
  const handles = Array.isArray(options.allowedHandles) ? new Set(options.allowedHandles.map(handle => handle.trim().toLowerCase())) : undefined;
  const identity = (handle: string) => ({ channel: "imsg", handle });
  const resolveUserId = (value: string) => {
    if (!service?.users) return undefined;
    return service.users.get(value)?.id ?? service.users.resolve(identity(value))?.id;
  };
  const allowed = (handle: string, agent: string) => !!handle && (!handles || handles.has(handle.toLowerCase())) &&
    (!service.users || !!service.users.find(identity(handle), agent));
  const allowedAny = (handle: string) => configuredAgents.some(agent => allowed(handle, agent));
  const membersAllowed = (chat: Pick<Chat, "participants">, agent: string) =>
    (!handles && !service.users) || (chat.participants.length > 0 && chat.participants.every(handle => allowed(handle, agent)));
  const Inbox = defineDoc<{ cursor?: number; seen: Record<string, boolean> }>({
    kind: name + ".inbox", version: 1, scope: "session", initial: () => ({ seen: {} as Record<string, boolean> }),
    checkpointWhen: () => false,
  });
  const Identity = defineDoc<{ agent: string }>({
    kind: name + ".identity", version: 1, scope: "session", initial: () => ({ agent: "" }),
    checkpointWhen: () => false,
  });
  const Thread = defineDoc<{ destination?: Destination; lastDelivery?: number; deliveries: Record<string, number>; receipts: Record<string, string>; admitted?: Record<string, true> }>({
    kind: name + ".thread", version: 1, scope: "conversation", history: "latest", fork: "initial",
    initial: () => ({ deliveries: {}, receipts: {} }), checkpointWhen: () => false,
  });
  const Outbox = defineDoc<{ sends: Record<string, OutboxEntry> }>({
    kind: name + ".outbox", version: 1, scope: "conversation", history: "latest", fork: "initial",
    initial: () => ({ sends: {} }), checkpointWhen: () => false,
  });
  const owner = async (reader: { snapshot: DocumentReader["snapshot"] }, ctx: typeof context) =>
    (await reader.snapshot(runner.ChatIdentity, ctx))?.id.split(":")[0] || (await reader.snapshot(Identity, ctx))?.agent;
  let service: ChatService;
  let active: MessagesRpc | undefined;
  let child: MessagesRpc | undefined;
  let intake: Promise<void> | undefined;
  const stop = new AbortController();
  const requireRoute = (destination: ReplyDestination, agent: string) => {
    if (destination.transport !== "imsg" || destination.channel !== connection || !allowed(destination.user, agent))
      throw new Error("Unconfigured Messages destination.");
  };
  const conflict = defineSignal({ name: name + ".conflicting-replies", version: 1, schema: Type.Null() });
  type SendRuntime = TaskRuntime<Delivery, SendState, null, object>;
  async function conflictingReply(runtime: SendRuntime, key: string, ctx: typeof context) {
    const [channel, reply] = JSON.parse(key) as [string, string];
    const timed = reply.startsWith("wait-until-reply:");
    if (!timed && !reply.startsWith("answer:")) return false;
    const thread = await runtime.snapshot(Thread, runtime.conversationId, ctx);
    if (channel !== connection || thread?.deliveries[key] !== runtime.taskId) return true;
    // Pi mints entry and task IDs in order. Only a send created after this
    // answer can carry it. Thread retains even terminal deliveries.
    const answer = timed ? 0 : Number(reply.slice("answer:".length));
    const timers = timed ? [reply] : Object.entries(thread.deliveries).flatMap(([saved, id]) => {
      if (id <= answer || saved === key) return [];
      const [source, sibling] = JSON.parse(saved) as [string, string];
      return source === connection && sibling.startsWith("wait-until-reply:") ? [sibling] : [];
    });
    if (!timers.length) return false;
    const chat = await runtime.snapshot(runner.ChatIdentity, ctx);
    if (!chat?.id) return true;
    const { host } = await service.resolve(chat.id);
    for (const timer of timers) {
      const wake = await savedTimedReply(host.storage, runner.namespace, runtime, timer, "imsg", ctx);
      if (!wake) return true;
      if (timed) return wake.shared || thread.deliveries[JSON.stringify([connection, `answer:${wake.answer}`])] !== undefined;
      if (answer === wake.answer) return true;
    }
    return false;
  }
  // Waiting for a terminal result alone would strand every later delivery
  // behind a hold. Preserve the chain until each predecessor settles or parks.
  async function waitForPrevious(runtime: SendRuntime, previous: TaskId, ctx: typeof context) {
    const prior = await runtime.getTask(previous, ctx);
    if (prior?.state.status === "terminal") return;
    const chat = await runtime.snapshot(runner.ChatIdentity, ctx);
    if (!prior || !chat?.id) throw new Error("Missing Messages delivery predecessor or chat identity.");
    const { host } = await service.resolve(chat.id);
    const graph = await host.harness.watchTaskGraph(ctx);
    const ready = Promise.withResolvers<void>();
    const check = () => {
      const state = graph.value.tasks[previous]?.state;
      if (!state || (state.status === "sleeping" && state.signals?.some(s => s.signal === conflict.name))) ready.resolve();
    };
    try {
      graph.start(async () => check());
      check();
      await Promise.race([ready.promise, graph.closed.then(() => { throw new Error("Messages delivery watch closed."); })]);
    } finally { await graph.stop(); }
  }
  const delivery = defineTask<Delivery, SendState, null>({
    name: name + ".send", version: 1, initial: () => ({ phase: "deliver" }),
    phases: { async deliver(task, runtime, ctx) {
      const { destination, text, key, previous } = task.input;
      const agent = task.input.agent ?? primaryAgent;
      const state = task.state.checkpoint;
      if (previous !== undefined) await waitForPrevious(runtime, previous as TaskId, ctx);
      if (await conflictingReply(runtime, key, ctx)) {
        await runtime.commit(() => ({ status: "sleeping", signals: [conflict.key(key)], checkpoint: state }), ctx);
        runtime.report(new Error(`Messages reply ${task.id} held. Reconcile timed and channel replies in the original chat before resending.`));
        return;
      }
      const rpc = active;
      if (!rpc) { await runtime.sleepUntil(runtime.now() + retryMs, state, ctx); return; }
      requireRoute(destination, agent);
      // In-flight sends from earlier versions have only the original text or sentText.
      const parts = state.parts ?? (state.since === undefined ? messageParts(text) : [{ text: state.sentText ?? text }]);
      const index = state.index ?? 0;
      const part = parts[index]!;
      const ready: SendState = { phase: "deliver", parts, index };
      const sent = async (guid: string) => runtime.commit(async tx => {
        if (index + 1 < parts.length) return { status: "running", checkpoint: { ...ready, index: index + 1 } } as const;
        (await tx.doc(Thread, runtime.conversationId)).receipts[key] = guid;
        return done;
      }, ctx);
      let attempted: SendState = state.since === undefined ? ready : state;
      let attachment: Awaited<ReturnType<typeof stageTable>> | undefined;
      try {
        if (state.since === undefined && "table" in part) {
          if (!rpc.stagesFiles && basename(options.command ?? "imsg") === "ssh") {
            await runtime.commit(() => failed("Install dispatch-imsg-rpc on the remote Messages Mac to deliver table images."), ctx);
            return;
          }
          attachment = await stageTable(rpc, part.table);
        }
        const chat = await rpc.call<Chat>("chats.get", { chat_id: destination.chatId });
        const route = resolveImsgRoute(options, chat, resolveUserId);
        if (chat.guid !== destination.thread || route?.agent !== agent || !membersAllowed(chat, agent)) {
          await runtime.commit(() => failed("Messages chat identity, routing or membership changed. Review delivery."), ctx);
          return;
        }
        if (state.since !== undefined) {
          const matches: string[] = [];
          await scan(rpc, state.since, async page => {
            for (const row of page.messages)
              if (matchesPart(row, part)) matches.push(row.guid);
          }, chat.id, "table" in part);
          if (matches.length === 1) { await sent(matches[0]!); return; }
          if (!matches.length && runtime.now() - state.attemptedAt! < 60_000) {
            await runtime.sleepUntil(runtime.now() + retryMs, state, ctx); return;
          }
          await runtime.commit(() => failed("Messages delivery is uncertain. Inspect the original chat before resending."), ctx);
          return;
        }
        // The scan cursor belongs to the primary agent's store; this task runs in a chat's.
        const cursor = (await service.host(primaryAgent).harness.snapshot(Inbox, ctx))?.cursor ?? 0;
        const since = await scan(rpc, cursor, async () => {}, chat.id);
        attempted = { ...ready, since, attemptedAt: runtime.now() };
        await runtime.commit(() => ({ status: "running", checkpoint: attempted }), ctx);
        try {
          const payload = "text" in part ? { text: part.text } : { file: attachment!.file };
          const receipt = await rpc.call<{ ok: boolean; guid?: string }>("send", { chat_guid: chat.guid, ...payload });
          if (receipt.ok && receipt.guid) await sent(receipt.guid);
        } catch (error) {
          runtime.signal.throwIfAborted();
          if (error instanceof RpcError && error.data?.retry_safe === true && error.data.disposition === "not_started")
            await runtime.sleepUntil(runtime.now() + retryMs, ready, ctx);
          else runtime.report(new Error("Messages send outcome unknown. Checking outgoing history."));
        }
      } catch (error) {
        runtime.signal.throwIfAborted();
        runtime.report(error);
        // A receipt commit can fail after send. Retain the persisted attempt marker.
        await runtime.sleepUntil(runtime.now() + retryMs, attempted, ctx);
      } finally {
        if (attachment) await attachment.release().catch(error => runtime.report(error));
      }
    } },
    async abort(_task, runtime, ctx) { await runtime.commit(() => aborted, ctx); },
  });
  async function enqueue(tx: Tx, id: ConversationId, destination: ReplyDestination, text: string, key: string, agentOverride?: string) {
    const agent = agentOverride ?? (await tx.doc(runner.ChatIdentity)).id.split(":")[0] ?? primaryAgent;
    requireRoute(destination, agent);
    const thread = await tx.doc(Thread, id);
    const origin = thread.destination;
    if (!origin || origin.channel !== destination.channel || origin.thread !== destination.thread)
      throw new Error("Messages reply must target the originating chat.");
    const receiptKey = JSON.stringify([connection, key]);
    if (thread.deliveries[receiptKey] === undefined)
      thread.lastDelivery = thread.deliveries[receiptKey] = await tx.createTask(delivery, { destination: { ...origin, user: destination.user },
        text, key: receiptKey, agent, ...(thread.lastDelivery ? { previous: thread.lastDelivery } : {}) },
        { conversationId: id, ownership: { kind: "conversation" }, background: true });
  }
  const answer = defineTask<{ chat: string; submission: number; destination: Destination; agent?: string }, { phase: "answer" }, null>({
    name: name + ".answer", version: 1, initial: () => ({ phase: "answer" }),
    phases: { async answer(task, runtime, ctx) {
      const receipt = await service.wait(task.input.chat, task.input.submission, runtime.signal);
      if (receipt.status !== "done" || receipt.type !== "input") {
        await runtime.commit(() => failed("Messages input ended without an answer."), ctx); return;
      }
      const text = await requestReply(runtime, receipt, ctx);
      await runtime.commit(async tx => {
        if (!text) return failed("The model ended without a text reply.");
        await enqueue(tx, runtime.conversationId, task.input.destination, text, `answer:${receipt.answer}`, task.input.agent);
        return done;
      }, ctx);
    } },
    async abort(_task, runtime, ctx) { await runtime.commit(() => aborted, ctx); },
  });

  async function listChats(rpc: MessagesRpc): Promise<Chat[]> {
    let limit = 20;
    for (;;) {
      const { chats } = await rpc.call<{ chats: Chat[] }>("chats.list", { limit });
      if (chats.length < limit) return chats;
      limit *= 2;
    }
  }

  function directHandlesFor(target: string, agent: string): { label: string; handles: string[] } {
    const person = service.users?.get(target);
    if (person) {
      const list = person.identities
        .filter(item => item.channel === "imsg" && !item.scope)
        .map(item => item.handle)
        .filter(handle => allowed(handle, agent));
      if (!list.length) throw new Error(`No allowed direct Messages handle is configured for ${target}.`);
      return { label: person.name, handles: list };
    }
    const handle = target.trim();
    if (!handle || !allowed(handle, agent)) throw new Error(`Messages handle ${target} is not allowed for this agent.`);
    return { label: handle, handles: [handle] };
  }

  async function resolveChatsForTool(
    rpc: MessagesRpc,
    agent: string,
    args: { to?: string; chatGuid?: string; participants?: string[] },
    requireSend: boolean,
  ): Promise<{ label: string; chats: Chat[]; fallbackHandle?: string }> {
    const hasTo = !!args.to?.trim();
    const hasGuid = !!args.chatGuid?.trim();
    const hasParticipants = Array.isArray(args.participants) && args.participants.length > 0;
    if (Number(hasTo) + Number(hasGuid) + Number(hasParticipants) !== 1) {
      throw new Error("Supply exactly one of to, chatGuid, or participants.");
    }
    const allChats = await listChats(rpc);
    if (hasGuid) {
      const guid = args.chatGuid!.trim();
      const chat = allChats.find(item => item.guid === guid);
      if (!chat) throw new Error(`No Messages chat found for chatGuid ${guid}.`);
      const route = resolveImsgRoute(options, chat, resolveUserId);
      if (!route || route.agent !== agent || !membersAllowed(chat, agent))
        throw new Error("That Messages chat does not route to this agent.");
      if (requireSend && !route.sendEnabled)
        throw new Error("Proactive Messages sending is not enabled for this chat route.");
      return { label: guid, chats: [chat] };
    }
    if (hasParticipants) {
      const requested = args.participants!.map(item => item.trim()).filter(Boolean);
      if (!requested.length) throw new Error("Supply at least one participant.");
      const matches = allChats.filter(chat => chat.is_group && sameParticipants(chat.participants, requested, resolveUserId));
      const allowedChats = matches.filter(chat => {
        const route = resolveImsgRoute(options, chat, resolveUserId);
        return route?.agent === agent && (!requireSend || route.sendEnabled) && membersAllowed(chat, agent);
      });
      if (!allowedChats.length) {
        throw new Error(requireSend
          ? "No existing group chat with those participants is enabled for sending by this agent."
          : "No existing group chat with those participants routes to this agent.");
      }
      return { label: requested.join(", "), chats: allowedChats };
    }
    const { label, handles: targetHandles } = directHandlesFor(args.to!.trim(), agent);
    const permitted = new Set(targetHandles.map(item => item.toLowerCase()));
    const existing = allChats.filter(item => !item.is_group && item.participants.length === 1 && permitted.has(item.participants[0]!.toLowerCase()));
    const matching = existing.filter(chat => {
      const route = resolveImsgRoute(options, chat, resolveUserId);
      return route?.agent === agent && (!requireSend || route.sendEnabled) && membersAllowed(chat, agent);
    });
    const probe: Pick<Chat, "guid" | "is_group" | "participants"> = { guid: "", is_group: false, participants: [targetHandles[0]!] };
    const directRoute = resolveImsgRoute(options, probe, resolveUserId);
    const fallbackAllowed = directRoute?.agent === agent && (!requireSend || directRoute.sendEnabled) && membersAllowed(probe, agent);
    if (!matching.length && !fallbackAllowed) {
      throw new Error(requireSend
        ? `Direct Messages sending to ${args.to!.trim()} is not enabled for this agent.`
        : `Direct Messages chat for ${args.to!.trim()} does not route to this agent.`);
    }
    return { label, chats: matching, ...(fallbackAllowed ? { fallbackHandle: targetHandles[0]! } : {}) };
  }

  const sendTool = defineTool({
    name: "imsg_send",
    description: "Send a proactive Apple Messages text to a direct recipient (`to`), an existing group chat (`participants`), or an exact `chatGuid` routed to this agent with sending enabled. Reuse the same `requestId` and exact text on retry.",
    parameters: Type.Object({
      to: Type.Optional(Type.String({ description: "Roster user ID or exact direct Messages handle." })),
      participants: Type.Optional(Type.Array(Type.String(), { description: "Exact remote participants (roster user IDs or handles) of an existing group chat." })),
      chatGuid: Type.Optional(Type.String({ description: "Existing Messages chat GUID for a direct or group chat." })),
      text: Type.String({ description: "Plain text message body to send." }),
      requestId: Type.Optional(Type.String({ description: "Stable idempotency key for this send; reuse only with identical text." })),
    }),
    replay: "safe",
    async execute(args, api, ctx) {
      const text = args.text.trim();
      if (!text) throw new Error("Supply a non-empty text message.");
      const rpc = active;
      if (!rpc) throw new Error("Messages connection is not ready; retry once connected.");
      const agent = await owner(api, ctx);
      if (!agent) throw new Error("Cannot determine the calling agent.");
      const { label, chats, fallbackHandle } = await resolveChatsForTool(rpc, agent, args, true);
      const targetChat = chats[0];
      if (!targetChat && !fallbackHandle) throw new Error("No routed Messages destination available.");
      const receiptKey = args.requestId?.trim() || `tool:${api.taskId}`;
      const bodyHash = createHash("sha256").update(text).digest("hex");
      const existing = (await api.snapshot(Outbox, api.conversationId, ctx))?.sends[receiptKey];
      if (existing) {
        if (existing.bodyHash !== bodyHash) throw new Error("This requestId already used different wording. Check imsg_history.");
        if (existing.guid) {
          return { output: [{ type: "text", text: JSON.stringify({ connection, recipient: label, guid: existing.guid, chatGuid: existing.chatGuid, alreadySent: true }) }] };
        }
        throw new Error("This send already started with an uncertain outcome. Check imsg_history before resending.");
      }
      await api.commit(async tx => {
        const outbox = await tx.doc(Outbox, api.conversationId);
        if (outbox.sends[receiptKey]) return;
        outbox.sends[receiptKey] = {
          bodyHash,
          ...(targetChat ? { chatGuid: targetChat.guid } : { to: fallbackHandle }),
          attemptedAt: Date.now(),
        };
      }, ctx);
      const sendParams = targetChat ? { chat_guid: targetChat.guid, text } : { to: fallbackHandle!, text };
      let receipt: { ok: boolean; guid?: string };
      try {
        receipt = await rpc.call<{ ok: boolean; guid?: string }>("send", sendParams);
      } catch (error) {
        if (error instanceof RpcError && error.data?.retry_safe === true && error.data.disposition === "not_started") {
          await api.commit(async tx => {
            const outbox = await tx.doc(Outbox, api.conversationId);
            if (outbox.sends[receiptKey] && !outbox.sends[receiptKey]!.guid) delete outbox.sends[receiptKey];
          }, ctx);
        }
        throw error;
      }
      if (!receipt.ok || !receipt.guid) {
        throw new Error("Messages send outcome is uncertain. Check imsg_history before retrying.");
      }
      await api.commit(async tx => {
        const entry = (await tx.doc(Outbox, api.conversationId)).sends[receiptKey];
        if (entry) entry.guid = receipt.guid;
      }, ctx);
      return { output: [{ type: "text", text: JSON.stringify({ connection, recipient: label, guid: receipt.guid, ...(targetChat ? { chatGuid: targetChat.guid } : { to: fallbackHandle }) }) }] };
    },
  });

  const historyTool = defineTool({
    name: "imsg_history",
    description: "Read recent Apple Messages history for a direct recipient (`to`), group (`participants`), or chat (`chatGuid`) routed to this agent.",
    parameters: Type.Object({
      to: Type.Optional(Type.String({ description: "Roster user ID or exact direct Messages handle." })),
      participants: Type.Optional(Type.Array(Type.String(), { description: "Exact remote participants (roster user IDs or handles) of an existing group chat." })),
      chatGuid: Type.Optional(Type.String({ description: "Existing Messages chat GUID." })),
      limit: Type.Optional(Type.Integer({ minimum: 1, description: "Maximum number of recent messages per chat (default 20)." })),
    }),
    replay: "safe",
    async execute(args, api, ctx) {
      const rpc = active;
      if (!rpc) throw new Error("Messages connection is not ready; retry once connected.");
      const agent = await owner(api, ctx);
      if (!agent) throw new Error("Cannot determine the calling agent.");
      const { label, chats } = await resolveChatsForTool(rpc, agent, args, false);
      const limit = args.limit ?? 20;
      const messages: { guid: string; chatGuid: string; created_at?: string; is_from_me: boolean; sender: string; text?: string }[] = [];
      for (const chat of chats) {
        const page = await rpc.call<{ messages: HistoryMessage[] }>("messages.history", { chat_id: chat.id, limit });
        for (const row of page.messages) {
          messages.push({ guid: row.guid, chatGuid: chat.guid, created_at: row.created_at, is_from_me: row.is_from_me, sender: row.sender, text: row.text });
        }
      }
      messages.sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""));
      return { output: [{ type: "text", text: JSON.stringify({ connection, target: label, messages }) }] };
    },
  });

  const statusTool = defineTool({
    name: "imsg_status",
    description: "Check delivery status for an outgoing Apple Messages GUID in a chat routed to this agent.",
    parameters: Type.Object({
      to: Type.Optional(Type.String({ description: "Roster user ID or exact direct Messages handle." })),
      participants: Type.Optional(Type.Array(Type.String(), { description: "Exact remote participants (roster user IDs or handles) of an existing group chat." })),
      chatGuid: Type.Optional(Type.String({ description: "Existing Messages chat GUID." })),
      guid: Type.String({ description: "Outgoing message GUID returned by imsg_send." }),
    }),
    replay: "safe",
    async execute(args, api, ctx) {
      const rpc = active;
      if (!rpc) throw new Error("Messages connection is not ready; retry once connected.");
      const agent = await owner(api, ctx);
      if (!agent) throw new Error("Cannot determine the calling agent.");
      const { label, chats } = await resolveChatsForTool(rpc, agent, args, false);
      const guid = args.guid.trim();
      let found = false;
      for (const chat of chats) {
        await scan(rpc, 0, async page => {
          if (page.messages.some(row => row.is_from_me && row.guid === guid)) found = true;
        }, chat.id);
        if (found) break;
      }
      if (!found) throw new Error("That outgoing GUID was not found in a chat routed to this agent.");
      const deliveryStatus = await rpc.call<{ send_state: string; delivered_at?: string | null }>("message.send_status", { guid });
      return { output: [{ type: "text", text: JSON.stringify({ connection, target: label, guid, state: deliveryStatus.send_state, delivered_at: deliveryStatus.delivered_at ?? null }) }] };
    },
  });

  async function receive(rpc: MessagesRpc, row: Message, check?: () => void) {
    const caption = (row.text ?? "").replaceAll("\uFFFC", "").trim();
    if (row.is_from_me !== false || row.is_reaction || row.unsent_at || !row.guid || (!caption && !row.attachments?.length) || !allowedAny(row.sender)) return;
    const inboxHost = service.host(primaryAgent);
    const key = JSON.stringify([connection, row.guid]);
    if ((await inboxHost.harness.snapshot(Inbox, context))?.seen[key]) return;
    const chat = await rpc.call<Chat>("chats.get", { chat_id: row.chat_id });
    if (!chat.guid || (row.chat_guid && row.chat_guid !== chat.guid)) return;
    const route = resolveImsgRoute(options, chat, resolveUserId);
    if (!route || !allowed(row.sender, route.agent) || !membersAllowed(chat, route.agent)) return;
    const agent = route.agent;
    const images = await incomingImages(rpc, row);
    if (!images) return;
    const { files, unavailable } = images;
    const text = [caption, ...(unavailable.length ? ["Attachments unavailable as images: " + unavailable.join(", ")] : [])].filter(Boolean).join("\n");
    const destination: Destination = { transport: "imsg", channel: connection, thread: chat.guid, chatId: chat.id, user: row.sender };
    const conversationKey = JSON.stringify(["imsg", connection, chat.guid]);
    const ownership = chat.is_group
      ? {
          visibility: "shared" as const,
          participants: chat.participants.flatMap(handle => {
            const person = service.users?.find(identity(handle), agent);
            return person ? [person.id] : [];
          }),
        }
      : {
          ...(service.users?.find(identity(row.sender), agent) ? { ownerUserId: service.users.find(identity(row.sender), agent)!.id } : {}),
          visibility: "private" as const,
        };
    check?.();
    const record = await service.create(agent, "imsg", conversationKey, caption || files[0]?.name || "Attachment", { imsg: { connection, chatGuid: chat.guid } }, ownership);
    const { conversation } = await service.resolve(record.id);
    const input = `Messages from ${row.sender}:${text ? "\n" + text : ""}`;
    const prepareOptions = {
      source: "imsg", identity: identity(row.sender),
      ...(chat.is_group ? { audience: chat.participants.map(identity) } : {}),
      metadata: { destination, text, user: row.sender, messageGuid: row.guid, service: chat.service, group: chat.is_group },
    };
    const draft = await service.prepareInput(record.id, input, key, { ...prepareOptions, files }).catch(error => {
      if (!(error instanceof ContentError) || !files.length) throw error;
      return service.prepareInput(record.id, input + "\nImages unavailable: " + error.message, key, prepareOptions);
    });
    // The chat's store admits each message once. The primary agent's inbox only spares a rescan, so it is marked afterwards.
    await service.inChat(record.id, async (tx, id) => {
      const thread = await tx.doc(Thread, id);
      if (thread.admitted?.[key]) return;
      check?.();
      thread.destination = destination;
      const submission = await conversation.admit(tx, draft);
      await tx.createTask(answer, { chat: record.id, submission, destination, agent },
        { conversationId: id, ownership: { kind: "conversation" }, background: true });
      thread.admitted = { ...thread.admitted, [key]: true };
      check?.();
    });
    await inboxHost.harness.commit(async tx => { (await tx.doc(Inbox)).seen[key] = true; }, context);
  }
  async function initialize(rpc: MessagesRpc) {
    const status = await rpc.call<{ database: { ready: boolean }; methods: string[] }>("initialize", { protocol_version: 1 });
    if (!status.database?.ready || !["messages.after", "watch.subscribe", "chats.get", "send"].every(m => status.methods.includes(m)))
      throw new Error("imsg needs a readable Messages database and the protocol 1 replay, watch and send methods.");
    rpc.stagesFiles = ["dispatch.attachments.put", "dispatch.attachments.remove"].every(m => status.methods.includes(m));
    rpc.readsImages = status.methods.includes("dispatch.attachments.read");
    if (!rpc.readsImages) console.warn("Install the current dispatch-imsg-rpc on the Messages Mac to receive images.");
  }
  async function listen() {
    const inboxHost = service.host(primaryAgent);
    while (!stop.signal.aborted) {
      let wake = Promise.withResolvers<void>();
      const rpc = new MessagesRpc(options, () => wake.resolve());
      child = rpc;
      try {
        await initialize(rpc);
        const checkpoint = await inboxHost.harness.snapshot(Inbox, context);
        let cursor = checkpoint?.cursor;
        const save = async (next: number) => inboxHost.harness.commit(async tx => { (await tx.doc(Inbox)).cursor = next; }, context);
        if (cursor === undefined) {
          cursor = await scan(rpc, 0, async () => {});
          await save(cursor);
        }
        await rpc.call("watch.subscribe");
        active = rpc;
        console.info(`Messages connection ${connection} ready.`);
        while (!stop.signal.aborted) {
          wake = Promise.withResolvers<void>();
          cursor = await scan(rpc, cursor, async page => {
            for (const row of page.messages) await receive(rpc, row);
            if (page.next_rowid !== cursor) await save(page.next_rowid);
          }, undefined, true);
          if (!stop.signal.aborted) await wake.promise;
        }
      } catch (error) {
        if (!stop.signal.aborted) console.error("Messages connection:", error instanceof Error ? error.message : "intake failed");
      } finally { active = undefined; child = undefined; rpc.close(); }
      if (!stop.signal.aborted) await delay(retryMs, undefined, { signal: stop.signal }).catch(() => {});
    }
  }
  const tools = hasSendEnabled(options) ? [sendTool, historyTool, statusTool] : [];
  const shared = {
    transport: "imsg", extension: defineExtension({ name, tasks: [answer, delivery], tools }),
    queueReply: (tx: Tx, id: ConversationId, destination: ReplyDestination, text: string, key: string) => enqueue(tx, id, destination, text, key),
    async close() { stop.abort(); child?.close(); await intake; },
  };

  function parked(): ParkedAdapter {
    let cursor: number;
    let wake = Promise.withResolvers<void>();
    let fail: (error: Error) => void;
    const seal = new AbortController();
    const position = async () => {
      const inbox = await service.host(primaryAgent).harness.snapshot(Inbox, context);
      const saved = inbox?.cursor;
      if (saved === undefined || !Number.isSafeInteger(saved) || saved < 0 || (cursor !== undefined && saved !== cursor))
        throw new Error("Missing, invalid or changed Messages replay cursor.");
      return { connection, agent: primaryAgent, cursor: saved };
    };
    async function replay(rpc: MessagesRpc, permission: () => void) {
      const check = () => { seal.signal.throwIfAborted(); permission(); };
      const inboxHost = service.host(primaryAgent);
      while (!seal.signal.aborted) {
        check();
        wake = Promise.withResolvers<void>();
        await scan(rpc, cursor, async page => {
          check();
          if (typeof page.has_more !== "boolean" || !Array.isArray(page.messages) ||
              page.messages.some(row => !Number.isSafeInteger(row.id) || row.id <= cursor || row.id > page.next_rowid))
            throw new Error("Messages page does not match the replay cursor.");
          for (const row of page.messages) {
            check();
            await receive(rpc, row, check);
          }
          // Never skip a partial page. The chat deduplicates a committed prefix on replay.
          check();
          if (page.next_rowid !== cursor) {
            await inboxHost.harness.commit(async tx => {
              const inbox = await tx.doc(Inbox);
              check();
              if (inbox.cursor !== cursor) throw new Error("Messages cursor changed during replay.");
              inbox.cursor = page.next_rowid;
            }, context);
            cursor = page.next_rowid;
          }
          check();
        }, undefined, true);
        if (!seal.signal.aborted) await wake.promise;
      }
    }
    return {
      ...shared,
      async bind(host) {
        if (options.allowedHandles === "users" && !host.users) throw new Error("Messages requires a configured usersFile.");
        service = host;
        for (const agent of configuredAgents) {
          if ((await host.host(agent).harness.snapshot(Identity, context))?.agent !== agent)
            throw new Error("Messages requires its existing agent identity.");
        }
        const saved = await position();
        cursor = saved.cursor;
        return saved;
      },
      async connect(signal, lost, check) {
        fail = lost;
        await position();
        check();
        const rpc = child = new MessagesRpc(options, () => wake.resolve(), lost);
        signal.addEventListener("abort", () => {
          seal.abort(); wake.resolve(); active = undefined; rpc.close();
        }, { once: true });
        await initialize(rpc);
        signal.throwIfAborted();
        active = rpc;
      },
      async startIntake(check) {
        await position();
        check();
        const rpc = active;
        if (!rpc) throw new Error("Messages connection not ready.");
        await rpc.call("watch.subscribe");
        check();
        intake = replay(rpc, check).catch(error => { if (!seal.signal.aborted || error !== seal.signal.reason) fail(error); });
      },
      async sealIntake() {
        seal.abort(); wake.resolve();
        await intake;
        return position();
      },
      async close() {
        seal.abort(); wake.resolve(); active = undefined;
        child?.close();
        await Promise.all([intake, child?.closed]);
      },
    };
  }
  return {
    ...shared, parked,
    async start(host: ChatService) {
      if (options.allowedHandles === "users" && !host.users) throw new Error("Messages requires a configured usersFile.");
      service = host;
      for (const agent of host.agents) {
        await host.host(agent.id).harness.commit(async tx => { (await tx.doc(Identity)).agent = agent.id; }, context);
      }
      for (const agent of configuredAgents) host.host(agent);
      intake = listen();
    },
  };
}
