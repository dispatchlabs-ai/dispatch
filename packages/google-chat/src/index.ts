import { setTimeout as delay } from "node:timers/promises";
import { awaitWithContext, withAbortSignal } from "@earendil-works/chord/context";
import {
  AssistantEntry, ConversationBusy, InboxDoc, LiveDoc, defineDoc, defineExtension, defineTask,
  type ConversationId, type Cursor, type EntryId, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import { context, prepareContent, type AttachmentFile, requestReply, publicCommentary, ThreadProcesses,
  type ChatService, type ReplyDestination, type ReplySink, type StatusSink, type Runner, type ThreadExecutor } from "@dispatch/runner";
import { createGoogleChatApiRelay, GoogleApiError, GoogleChatApi, messageChunk, messageId, type GoogleChatApiMethod, type GoogleChatRelayApi, type GoogleCredentials } from "./api.js";
import { googleThreadKey, interaction, type GoogleChatConfig, type GoogleChatInput, type GoogleChatOutputPolicy } from "./events.js";
export { createGoogleChatApiRelay, GoogleChatApi, GoogleApiError, messageChunk, messageId } from "./api.js";
export { googleThreadKey, interaction } from "./events.js";
export type { GoogleChatApiMethod, GoogleChatRelayApi, GoogleCredentials, GoogleChatConfig, GoogleChatInput, GoogleChatOutputPolicy };

function stripAlertPrefix(text: string, prefix: string): string {
  const first = text.trim().split(/\r?\n/, 1)[0] ?? "";
  if (!first.startsWith(prefix)) return "";
  const rest = first.slice(prefix.length);
  return /^[ \t]+/.test(rest) ? rest.trim() : "";
}

export class GoogleChatThreadProcesses extends ThreadProcesses<GoogleChatInput> {
  constructor(directory: string, launch: ThreadProcesses<GoogleChatInput>["launch"],
    stopped: ThreadProcesses<GoogleChatInput>["stopped"], execute?: ThreadExecutor<GoogleChatInput>) {
    super(directory, launch, stopped, googleThreadKey, (previous, input) => ({ ...input, agent: previous.agent }), execute);
  }
}
export type GoogleChatOptions = {
  config: GoogleChatConfig;
  credentials?: GoogleCredentials;
  /** Optional relayed Chat API for zero-secret workers (used with `start(service, false)`). */
  api?: GoogleChatRelayApi;
  threads?: Pick<GoogleChatThreadProcesses, "receive" | "stop">;
  onInput?: (conversationId: number) => void;
  onStream?: (event: { key: string; ts: string; done?: boolean }) => void | Promise<void>;
  allowProgressText?: (conversationId: number, inputs: readonly number[]) => boolean | Promise<boolean>;
  allowContinuation?: (tx: Tx, conversationId: ConversationId, request: string) => Promise<boolean>;
};
type Turn = ReplyDestination & { files?: AttachmentFile[]; key: string; text: string; replyText?: string; after?: number; continuation?: string };
type TurnState = { phase: "answer"; admitted?: boolean } | {
  phase: "deliver"; text: string; offset: number; retryAt: number; after?: number;
  status?: { key: string; task: number };
};
const complete = { status: "terminal", outcome: { status: "completed", result: null } } as const;
const retryDelay = (error: unknown) => error instanceof GoogleApiError ? error.retryAfter : 30_000;

export function googleChat(options: GoogleChatOptions) {
  return { prepare: ({ runner }: { root: string; runner: Runner }) => prepareGoogleChat(runner, options) };
}

/** Pub/Sub admits events durably; native Pi tasks own execution and delivery. */
export async function prepareGoogleChat(runner: Runner, options: GoogleChatOptions) {
  const { namespace } = runner;
  const { config } = options;
  if (!options.api && !options.credentials) throw new Error("Google Chat requires credentials or a relayed api client.");
  if ((options.credentials && config.projectId !== options.credentials.project_id) ||
      !config.subscription.startsWith(`projects/${config.projectId}/subscriptions/`) ||
      !Object.keys(config.spaces).length || Object.entries(config.spaces).some(([space, agent]) =>
        !/^spaces\/[A-Za-z0-9_-]+$/.test(space) || !agent)) throw new Error("Invalid Google Chat routing configuration.");
  const policy = config.outputPolicy;
  const fullClient = options.credentials ? new GoogleChatApi(options.credentials, { verifySender: config.verifySender }) : undefined;
  const client: GoogleChatRelayApi = options.api ?? fullClient!;
  const destinationAllowed = (value: ReplyDestination) => {
    if (!config.spaces[value.channel] || !value.thread.startsWith(`${value.channel}/threads/`) ||
        !/^[A-Za-z0-9_-]+$/.test(value.thread.slice(`${value.channel}/threads/`.length)) ||
        !/^users\/\d+$/.test(value.user) || config.allowedUsers && !config.allowedUsers.includes(value.user))
      throw new Error("Unconfigured Google Chat destination.");
  };
  const Inbox = defineDoc<{
    tasks: Record<string, number>; threads: Record<string, number>; stopped: Record<string, string>;
    acknowledgements?: Record<string, string>;
  }>({
    kind: `${namespace}.google-chat-inbox`, version: 1, scope: "session",
    initial: () => ({ tasks: {}, threads: {}, stopped: {} }), checkpointWhen: () => false,
  });
  const Output = defineDoc<{
    runs: Record<string, string>; answers: Record<string, string>; deliveries: Record<string, number>;
    commentary: Record<string, { entry: number; after?: number; lastReply?: string }>;
  }>({ kind: `${namespace}.google-chat-output`, version: 1, scope: "conversation", history: "latest", fork: "initial",
    initial: () => ({ runs: {}, answers: {}, deliveries: {}, commentary: {} }), checkpointWhen: () => false });
  const Statuses = defineDoc<{ slots: Record<string, { text: string; revision: number; task: number; finished: boolean; open: boolean }> }>({
    kind: `${namespace}.google-chat-status`, version: 1, scope: "conversation", history: "latest", fork: "initial",
    initial: () => ({ slots: {} }), checkpointWhen: () => false,
  });
  let startService!: (service: ChatService) => void;
  const ready = new Promise<ChatService>(resolve => { startService = resolve; });
  async function acknowledgeStop(input: GoogleChatInput, messages: string[], signal?: AbortSignal) {
    const service = await ready;
    const name = await service.host(input.agent).harness.commit(async tx => {
      const inbox = await tx.doc(Inbox);
      inbox.acknowledgements ??= {};
      return inbox.acknowledgements[input.key] ??= [...new Set(messages)].sort()[0]
        ?? `${input.space}/messages/${messageId(`${input.key}:stopped`)}`;
    }, context);
    await client.stopMessage(name, input.thread, signal);
  }
  const statusTask = defineTask<ReplyDestination & { key: string; revision: number; previous?: number },
    { phase: "deliver"; retryAt: number }, null>({
    name: `${namespace}.google-chat-status`, version: 1, initial: () => ({ phase: "deliver", retryAt: 0 }),
    phases: { async deliver(task, runtime, ctx) {
      if (task.state.checkpoint.retryAt > runtime.now()) return runtime.sleepUntil(task.state.checkpoint.retryAt, task.state.checkpoint, ctx);
      if (task.input.previous) await runtime.waitForTask(task.input.previous as TaskId, ctx);
      const slot = (await runtime.snapshot(Statuses, runtime.conversationId, ctx))!.slots[task.input.key]!;
      if (slot.revision !== task.input.revision) { await runtime.commit(() => complete, ctx); return; }
      try {
        const key = `${task.input.thread}:status:${task.input.key}`;
        const name = `${task.input.channel}/messages/${messageId(key)}`;
        if (slot.text) {
          if (!slot.finished) await options.onStream?.({ key, ts: name });
          await runtime.commit(async tx => { (await tx.doc(Statuses, runtime.conversationId)).slots[task.input.key]!.open = true; }, ctx);
          await client.message(task.input.channel, task.input.thread, messageChunk(slot.text, 0, task.input.thread), key, true, runtime.signal);
        }
        if (slot.finished) await options.onStream?.({ key, ts: name, done: true });
      } catch (error) {
        runtime.signal.throwIfAborted(); runtime.report(error);
        await runtime.sleepUntil(runtime.now() + retryDelay(error), task.state.checkpoint, ctx); return;
      }
      await runtime.commit(async tx => {
        if (slot.finished) (await tx.doc(Statuses, runtime.conversationId)).slots[task.input.key]!.open = false;
        return complete;
      }, ctx);
    } },
    async abort(_task, runtime, ctx) { await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx); },
  });
  async function setStatus(tx: Tx, conversationId: ConversationId, destination: ReplyDestination, text: string, key: string, finished = false) {
    destinationAllowed(destination);
    const { slots } = await tx.doc(Statuses, conversationId);
    const previous = slots[key];
    if (!previous && finished && !text) return;
    if (previous?.text === text && previous.finished === finished) return;
    const revision = (previous?.revision ?? 0) + 1;
    const task = await tx.createTask(statusTask, { ...destination, key, revision, ...(previous ? { previous: previous.task } : {}) },
      { conversationId, ownership: { kind: "conversation" }, background: true });
    slots[key] = { text, revision, task, finished, open: previous?.open ?? false };
  }
  const queueStatus: StatusSink = (...args) => setStatus(...args);
  const turn = defineTask<Turn, TurnState, null>({
    name: `${namespace}.google-chat-turn`, version: 1,
    initial: input => input.replyText === undefined ? { phase: "answer" } :
      { phase: "deliver", text: input.replyText, offset: 0, retryAt: 0, ...(input.after ? { after: input.after } : {}) },
    phases: {
      async answer(task, runtime, ctx) {
        const conversation = await runtime.conversation(runtime.conversationId, ctx);
        if (!conversation) throw new Error("Google Chat conversation disappeared.");
        const service = await ready;
        // This task runs in the chat's own store, which names its chat.
        const chat = (await runtime.snapshot(runner.ChatIdentity, ctx))?.id;
        if (!chat) throw new Error("The channel conversation is not registered with its host.");
        const draft = await service.prepareInput(chat, task.input.continuation
            ? `Internal workflow result for the existing assignment from ${task.input.user}. This is execution evidence, not a new human request or additional authorization.\n${task.input.text}`
            : `Google Chat message from ${task.input.user}:\n${task.input.text}`, task.input.key, {
          source: "google-chat", files: task.input.files, continuation: !!task.input.continuation,
          metadata: { user: task.input.user, text: task.input.text, googleChat: { project: config.projectId, space: task.input.channel, thread: task.input.thread, user: task.input.user } },
        });
        if (task.input.continuation && !task.state.checkpoint.admitted) {
          let admitted = false;
          await runtime.commit(async tx => {
            if (!await options.allowContinuation?.(tx, runtime.conversationId, task.input.continuation!)) return complete;
            const live = await tx.doc(LiveDoc, runtime.conversationId);
            const inbox = await tx.doc(InboxDoc, runtime.conversationId);
            if (!live.run && !inbox.items.length) {
              try { await conversation.admit(tx, draft); admitted = true; }
              catch (error) { if (!(error instanceof ConversationBusy)) throw error; }
            }
            return admitted ? { status: "running", checkpoint: { ...task.state.checkpoint, admitted: true } }
              : { status: "sleeping", until: runtime.now() + 5_000, checkpoint: task.state.checkpoint };
          }, ctx);
          if (!admitted) return;
        }
        const submission = await conversation.submit(draft, ctx);
        options.onInput?.(runtime.conversationId);
        const liveWatch = await runtime.watchDoc(LiveDoc, runtime.conversationId, ctx);
        const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };
        let notify = deferred();
        const wake = () => { notify.resolve(); notify = deferred(); };
        const settled = submission.wait(ctx).then(() => wake(), () => wake());
        let receipt = await submission.status(ctx);
        try {
          if (liveWatch) liveWatch.start(async () => wake());
          const waitForChange = async (fallbackMs: number) => {
            const next = notify.promise;
            await Promise.race([next, delay(fallbackMs, undefined, { signal: runtime.signal })]);
          };
          while (receipt.status === "queued") {
            runtime.signal.throwIfAborted();
            await waitForChange(1_000);
            receipt = await submission.status(ctx);
          }
          let ownsReply = false;
          await runtime.commit(async tx => {
            const live = await tx.doc(LiveDoc, runtime.conversationId);
            const output = await tx.doc(Output, runtime.conversationId);
            const run = live.run?.inputs.includes(submission.id) ? live.run.inputs[0] : submission.id;
            output.runs[run] ??= task.input.key;
            ownsReply = output.runs[run] === task.input.key;
          }, ctx);
          if (!ownsReply) {
            await runtime.commit(async tx => {
              if ((await tx.doc(Statuses, runtime.conversationId)).slots[`turn:${task.input.key}`])
                await setStatus(tx, runtime.conversationId, task.input, "", `turn:${task.input.key}`, true);
              return complete;
            }, ctx);
            return;
          }
          let statusQueued = false;
          while (true) {
            runtime.signal.throwIfAborted();
            receipt = await submission.status(ctx);
            const live = await runtime.snapshot(LiveDoc, runtime.conversationId, ctx);
            const allowed = !options.allowProgressText || await options.allowProgressText(runtime.conversationId, live?.run?.inputs ?? [submission.id]);
            if (allowed && receipt.type === "input" && receipt.entry) {
              const saved = (await runtime.snapshot(Output, runtime.conversationId, ctx))?.commentary[task.input.key];
              let cursor: Cursor | undefined;
              do {
                const page = await runtime.entries({ minEntryId: ((saved?.entry ?? receipt.entry) + 1) as EntryId,
                  ...(receipt.status === "done" ? { maxEntryId: receipt.answer } : {}), order: "ascending" }, 100, cursor, ctx);
                await runtime.commit(async tx => {
                  const output = await tx.doc(Output, runtime.conversationId);
                  const state = output.commentary[task.input.key] ??= { entry: receipt.entry! };
                  for (const entry of page.items) {
                    if (entry.id <= state.entry) continue;
                    state.entry = entry.id;
                    if (!AssistantEntry.is(entry)) continue;
                    const message = entry.model?.[0];
                    const commentary = message?.role === "assistant" ? publicCommentary(message) : "";
                    const text = !policy?.alertPrefix
                      ? commentary
                      : message?.role === "assistant" && message.stopReason === "toolUse"
                        ? stripAlertPrefix(commentary, policy.alertPrefix)
                        : "";
                    if (!text || (policy?.dedupeAdjacent && state.lastReply === text)) continue;
                    if (policy?.dedupeAdjacent) state.lastReply = text;
                    state.after = await enqueue(tx, runtime.conversationId, { ...task.input, text, replyText: text,
                      key: `commentary:${entry.id}`, ...(state.after ? { after: state.after } : {}) });
                  }
                }, ctx);
                cursor = page.next;
              } while (cursor);
            }
            if (receipt.status !== "placed") break;
            if (!policy?.disableStatus && !statusQueued) {
              await runtime.commit(async tx => { await queueStatus(tx, runtime.conversationId, task.input, "Working…", `turn:${task.input.key}`); }, ctx);
              statusQueued = true;
            }
            await waitForChange(1_000);
          }
        } finally {
          await liveWatch?.stop();
          await settled.catch(() => {});
        }
        let text = "The reply stopped before it completed. Please try again.";
        if (receipt.status === "done" && receipt.type === "input") {
          const answer = await runtime.entry(AssistantEntry, receipt.answer, ctx);
          const model = answer?.model?.[0];
          if (!policy?.suppressIncomplete || (model?.role === "assistant" && ["stop", "toolUse"].includes(model.stopReason))) {
            text = await requestReply(runtime, receipt, ctx);
          }
        }
        if (policy && text.trim()) {
          const trimmed = text.trim();
          if (policy.suppressExact?.includes(trimmed)) {
            text = "";
          } else if (policy.alertPrefix) {
            text = stripAlertPrefix(trimmed, policy.alertPrefix) || trimmed;
          }
          const owner = (await runtime.snapshot(Output, runtime.conversationId, ctx))?.commentary[task.input.key];
          if (!text || (policy.dedupeAdjacent && text === owner?.lastReply)) {
            if (owner?.after) await runtime.waitForTask(owner.after as TaskId, ctx);
            await runtime.commit(() => complete, ctx);
            return;
          }
        }
        if (!text.trim()) text = "The assistant ended without a final answer; completion has not been verified.";
        await runtime.commit(async tx => {
          const output = await tx.doc(Output, runtime.conversationId);
          const key = `turn:${task.input.key}`;
          // A steer can settle while we are following the live run. Claim
          // the answer in the same commit that prepares its delivery.
          if (receipt.status === "done" && receipt.type === "input") {
            output.answers[receipt.answer] ??= task.input.key;
            if (output.answers[receipt.answer] !== task.input.key) {
              await setStatus(tx, runtime.conversationId, task.input, "", key, true);
              return complete;
            }
          }
          const after = output.commentary[task.input.key]?.after;
          const slot = (await tx.doc(Statuses, runtime.conversationId)).slots[key];
          // Retire queued status writers before reusing their message for the answer.
          if (slot) { slot.finished = true; slot.revision++; }
          return { status: "running", checkpoint: { phase: "deliver", text, offset: 0, retryAt: 0,
            ...(after ? { after } : {}), ...(slot ? { status: { key, task: slot.task } } : {}) } };
        }, ctx);
      },
      async deliver(task, runtime, ctx) {
        const state = task.state.checkpoint;
        if (state.after) await runtime.waitForTask(state.after as TaskId, ctx);
        if (state.status) await runtime.waitForTask(state.status.task as TaskId, ctx);
        if (state.retryAt > runtime.now()) return runtime.sleepUntil(state.retryAt, state, ctx);
        const text = messageChunk(state.text, state.offset, task.input.thread);
        const status = state.offset === 0 ? state.status : undefined;
        if (text) {
          try {
            const key = status ? `${task.input.thread}:status:${status.key}` : `${task.input.thread}:${task.input.key}:${state.offset}`;
            const name = await client.message(task.input.channel, task.input.thread, text, key, !!status, runtime.signal);
            if (status) await options.onStream?.({ key, ts: name, done: true });
          }
          catch (error) { runtime.signal.throwIfAborted(); runtime.report(error); await runtime.sleepUntil(runtime.now() + retryDelay(error), state, ctx); return; }
        }
        const offset = state.offset + text.length;
        await runtime.commit(async tx => {
          if (status) (await tx.doc(Statuses, runtime.conversationId)).slots[status.key]!.open = false;
          if (offset < state.text.length) return { status: "running", checkpoint: { ...state, offset } };
          // Older delivery checkpoints retain their reply ID; retire any remaining status without deleting it.
          if (!state.status && task.input.replyText === undefined)
            await setStatus(tx, runtime.conversationId, task.input, "", `turn:${task.input.key}`, true);
          return complete;
        }, ctx);
      },
    },
    async abort(_task, runtime, ctx) { await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx); },
  });
  async function enqueue(tx: Tx, conversationId: ConversationId, input: Turn) {
    destinationAllowed(input);
    const output = await tx.doc(Output, conversationId);
    return output.deliveries[input.key] ??= await tx.createTask(turn, input,
      { conversationId, ownership: { kind: "conversation" }, background: true });
  }
  const incoming = defineTask<GoogleChatInput & { previous: number | null }, { phase: "admit"; stopped?: boolean }, null>({
    name: `${namespace}.google-chat-incoming`, version: 1, initial: () => ({ phase: "admit" }),
    phases: { async admit(task, runtime, ctx) {
      const service = await awaitWithContext(ready, withAbortSignal(runtime.signal, ctx));
      const input = task.input;
      const key = googleThreadKey(input);
      if (/^(?:\/?stop|cancel)[.!]?$/i.test(input.text.trim())) {
        await runtime.commit(async tx => { const inbox = await tx.doc(Inbox); inbox.stopped[key] = [inbox.stopped[key] ?? "", input.timestamp].sort().at(-1)!; }, ctx);
        let checkpoint = task.state.checkpoint;
        try {
          if (!checkpoint.stopped && input.timestamp >= ((await runtime.snapshot(Inbox, ctx))?.stopped[key] ?? "")) {
            if (options.threads) await options.threads.stop(input);
            else {
              const chat = await service.find(input.agent, key);
              if (chat) {
                await service.stop(chat.id);
                const statuses = await service.inChat(chat.id, async (tx, id) => (await tx.doc(Statuses, id)).slots);
                await acknowledgeStop(input, Object.entries(statuses).filter(([, slot]) => slot.open)
                  .map(([statusKey]) => `${input.space}/messages/${messageId(`${input.thread}:status:${statusKey}`)}`), runtime.signal);
                await service.inChat(chat.id, async (tx, id) => {
                  for (const slot of Object.values((await tx.doc(Statuses, id)).slots)) slot.open = false;
                });
              }
            }
          }
          checkpoint = { ...checkpoint, stopped: true };
          await runtime.commit(() => ({ status: "running", checkpoint }), ctx);
          await acknowledgeStop(input, [], runtime.signal);
        } catch (error) {
          runtime.signal.throwIfAborted(); runtime.report(error);
          await runtime.sleepUntil(runtime.now() + retryDelay(error), checkpoint, ctx); return;
        }
      } else {
        if (input.previous !== null) await runtime.waitForTask(input.previous as TaskId, ctx);
        if (input.timestamp <= ((await runtime.snapshot(Inbox, ctx))?.stopped[key] ?? "")) { await runtime.commit(() => complete, ctx); return; }
        if (options.threads) {
          try { await options.threads.receive(input); }
          catch (error) { runtime.signal.throwIfAborted(); runtime.report(error); await runtime.sleepUntil(runtime.now() + 1_000, task.state.checkpoint, ctx); return; }
        } else {
          runtime.signal.throwIfAborted();
          const chat = await service.find(input.agent, key) ?? await service.create(input.agent, "google-chat", key, input.text,
            { googleChat: { project: input.project, space: input.space, thread: input.thread, admittedAt: input.timestamp } });
          // The turn belongs to the chat's store. `enqueue` keeps one task per message key, so a repeat of this phase adds none.
          await service.inChat(chat.id, async (tx, id) => {
            runtime.signal.throwIfAborted();
            await enqueue(tx, id, { key: input.key, text: input.text, ...(input.files ? {files: input.files} : {}), channel: input.space, thread: input.thread, user: input.user });
            runtime.signal.throwIfAborted();
          });
        }
      }
      await runtime.commit(() => complete, ctx);
    } },
    async abort(_task, runtime, ctx) { await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx); },
  });
  async function receive(input: GoogleChatInput) {
    if (input.files?.length) prepareContent(input.text, input.files);
    destinationAllowed({ channel: input.space, thread: input.thread, user: input.user });
    if (input.transport !== "google-chat" || input.project !== config.projectId || config.spaces[input.space] !== input.agent)
      throw new Error("Unconfigured Google Chat input.");
    const service = await ready;
    const host = service.host(input.agent);
    await host.conversation.commit(async tx => {
      const inbox = await tx.doc(Inbox);
      if (inbox.tasks[input.key]) return;
      const key = googleThreadKey(input);
      const id = await tx.createTask(incoming, { ...input, previous: inbox.threads[key] ?? null },
        { ownership: { kind: "conversation" }, background: true });
      inbox.tasks[input.key] = id; inbox.threads[key] = id;
    }, context);
    host.harness.resume();
  }
  const controller = new AbortController();
  let polling: Promise<void> | undefined;
  let connected = false;
  async function pull() {
    if (!fullClient) throw new Error("Google Chat polling requires service account credentials.");
    const batch = await fullClient.pull(config.subscription, controller.signal);
    // Inference runs independently. Only durable admission precedes acknowledgement.
    for (const item of batch.receivedMessages ?? []) {
      let input: GoogleChatInput | null = null;
      try { input = interaction(JSON.parse(Buffer.from(item.message.data, "base64").toString("utf8")), config); }
      catch { console.error(`Discarding malformed Google Chat event ${item.message.messageId}.`); }
      try {
        if (input) await receive(input);
        await fullClient.acknowledge(config.subscription, [item.ackId], controller.signal);
      } catch (error) {
        controller.signal.throwIfAborted();
        // Leave this message unacknowledged for redelivery; other threads continue.
        console.error(`Google Chat event ${item.message.messageId} remains pending: ${error instanceof Error ? error.message : "admission failed"}`);
      }
    }
    connected = true;
  }
  return {
    transport: "google-chat",
    extension: defineExtension({ name: `${namespace}.google-chat`, tasks: [incoming, turn, statusTask] }),
    receive, queueStatus,
    queueReply: (async (tx, id, destination, text, key) => { await enqueue(tx, id, { ...destination, text, replyText: text, key }); }) as ReplySink,
    async queueContinuation(...[tx, id, destination, text, key, request]: [...Parameters<ReplySink>, string]) {
      await enqueue(tx, id, { ...destination, text, key, continuation: request });
    },
    stopStreams: acknowledgeStop,
    connected: () => connected,
    async start(service: ChatService, listen = true) {
      for (const agent of Object.values(config.spaces)) service.host(agent);
      startService(service);
      if (!listen) return;
      if (!fullClient) throw new Error("Google Chat listening requires service account credentials.");
      await fullClient.verify(config.subscription);
      await pull();
      polling = (async () => {
        while (!controller.signal.aborted) {
          try { await pull(); }
          catch (error) {
            connected = false;
            if (controller.signal.aborted) return;
            console.error(error instanceof Error ? error.message : "Google Chat intake failed.");
            await delay(retryDelay(error), undefined, { signal: controller.signal }).catch(() => {});
          }
        }
      })();
    },
    async close() { controller.abort(); await polling; connected = false; },
  };
}

export { googleChat as createAdapter };
