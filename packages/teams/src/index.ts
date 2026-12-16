import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { awaitWithContext, withAbortSignal } from "@earendil-works/chord/context";
import {
  AssistantEntry, ConversationBusy, InboxDoc, LiveDoc, defineDoc, defineExtension, defineTask,
  type ConversationId, type Cursor, type EntryId, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import {
  context, prepareContent, type AttachmentFile, requestReply, publicCommentary, ThreadProcesses,
  type ChatService, type ReplyDestination, type ReplySink, type StatusSink, type Runner, type ThreadExecutor,
} from "@dispatch/runner";
import {
  createTeamsApiRelay, messageChunk, TeamsApi, TeamsApiError, TeamsAuthError, TeamsTokenVerifier,
  validateTeamsServiceUrl,
  type ServiceUrlValidationOptions, type TeamsApiMethod, type TeamsCredentials, type TeamsRelayApi,
} from "./api.js";
import {
  baseConversationId, interaction, resolveTeamsRoute, teamsThreadKey,
  type TeamsConfig, type TeamsConversationRoute, type TeamsConversationType, type TeamsInput,
} from "./events.js";

export {
  createTeamsApiRelay, messageChunk, TeamsApi, TeamsApiError, TeamsAuthError, TeamsTokenVerifier,
  validateTeamsServiceUrl,
} from "./api.js";
export type {
  ServiceUrlValidationOptions, TeamsApiMethod, TeamsApiOptions, TeamsCredentials, TeamsRelayApi,
  TeamsTokenVerifierOptions, VerifiedTeamsToken,
} from "./api.js";
export { baseConversationId, interaction, resolveTeamsRoute, teamsThreadConfig, teamsThreadKey } from "./events.js";
export type { TeamsConfig, TeamsConversationRoute, TeamsConversationType, TeamsInput } from "./events.js";

export class TeamsThreadProcesses extends ThreadProcesses<TeamsInput> {
  constructor(
    directory: string,
    launch: ThreadProcesses<TeamsInput>["launch"],
    stopped: ThreadProcesses<TeamsInput>["stopped"],
    execute?: ThreadExecutor<TeamsInput>,
  ) {
    super(directory, launch, stopped, teamsThreadKey, (previous, input) => ({ ...input, agent: previous.agent }), execute);
  }
}

export type TeamsWebhookOptions = {
  host?: string;
  port: number;
  path?: string;
  healthPath?: string;
};

export type TeamsOptions = {
  config: TeamsConfig;
  credentials?: TeamsCredentials;
  /** Optional relayed Teams API for zero-secret workers (used with `start(service, false)`). */
  api?: TeamsRelayApi;
  /** Optional standalone HTTP webhook listener config when running directly via `start(service, true)`. */
  webhook?: TeamsWebhookOptions;
  /** Optional custom JWT verifier for standalone webhook tests. */
  verifyToken?: (authHeader: string | undefined, serviceUrl?: string) => Promise<unknown>;
  serviceUrlOptions?: ServiceUrlValidationOptions;
  threads?: Pick<TeamsThreadProcesses, "receive" | "stop">;
  onInput?: (conversationId: number) => void;
  onStream?: (event: { key: string; ts: string; done?: boolean }) => void | Promise<void>;
  allowProgressText?: (conversationId: number, inputs: readonly number[]) => boolean | Promise<boolean>;
  allowContinuation?: (tx: Tx, conversationId: ConversationId, request: string) => Promise<boolean>;
};

type TeamsDestination = ReplyDestination & {
  serviceUrl?: string;
  botId?: string;
  replyToId?: string;
  tenantId?: string;
  conversationType?: TeamsConversationType;
};

type Turn = TeamsDestination & {
  files?: AttachmentFile[];
  key: string;
  text: string;
  replyText?: string;
  after?: number;
  continuation?: string;
};

type TurnState =
  | { phase: "answer"; admitted?: boolean }
  | {
      phase: "deliver";
      text: string;
      offset: number;
      retryAt: number;
      after?: number;
      status?: { key: string; task: number };
    };

const complete = { status: "terminal", outcome: { status: "completed", result: null } } as const;
const retryDelay = (error: unknown) => (error instanceof TeamsApiError ? error.retryAfter : 30_000);
const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

export function teams(options: TeamsOptions) {
  return { prepare: ({ runner }: { root: string; runner: Runner }) => prepareTeams(runner, options) };
}

/** Microsoft Teams Bot Framework webhook admits events durably; native Pi tasks own execution and delivery. */
export async function prepareTeams(runner: Runner, options: TeamsOptions) {
  const { namespace } = runner;
  const { config } = options;
  if (!options.api && !options.credentials) {
    throw new Error("Teams adapter requires credentials or a relayed api client.");
  }
  if (!config.appId?.trim()) {
    throw new Error("Teams configuration requires appId.");
  }
  const hasRoutes =
    Object.keys(config.conversations ?? {}).length > 0 ||
    Object.keys(config.tenants ?? {}).length > 0 ||
    Boolean(config.personalChats);
  if (!hasRoutes) {
    throw new Error("Teams configuration requires at least one conversation, tenant, or personalChats route.");
  }
  if (options.credentials && options.credentials.clientId !== config.appId) {
    throw new Error("Teams credentials clientId does not match config.appId.");
  }

  const fullClient = options.credentials
    ? new TeamsApi(options.credentials, { serviceUrlOptions: options.serviceUrlOptions })
    : undefined;
  const client: TeamsRelayApi = options.api ?? fullClient!;
  const verifier = options.verifyToken
    ? { verifyAuthorization: options.verifyToken }
    : options.credentials
      ? new TeamsTokenVerifier({
          clientId: options.credentials.clientId,
          tenantId: options.credentials.tenantId,
          serviceUrlOptions: options.serviceUrlOptions,
        })
      : undefined;

  const destinationAllowed = (value: TeamsDestination) => {
    if (!value.channel || !value.thread || !value.user) {
      throw new Error("Incomplete Teams destination.");
    }
    if (value.tenantId && config.allowedTenants && !config.allowedTenants.includes(value.tenantId)) {
      throw new Error("Unconfigured Teams tenant.");
    }
    if (config.allowedUsers && !config.allowedUsers.includes(value.user)) {
      throw new Error("Unconfigured Teams user.");
    }
    if (value.serviceUrl) {
      validateTeamsServiceUrl(value.serviceUrl, options.serviceUrlOptions);
    }
  };

  const Inbox = defineDoc<{
    tasks: Record<string, number>;
    threads: Record<string, number>;
    stopped: Record<string, string>;
    acknowledgements?: Record<string, string>;
  }>({
    kind: `${namespace}.teams-inbox`,
    version: 1,
    scope: "session",
    initial: () => ({ tasks: {}, threads: {}, stopped: {} }),
    checkpointWhen: () => false,
  });

  const Output = defineDoc<{
    runs: Record<string, string>;
    answers: Record<string, string>;
    deliveries: Record<string, number>;
    commentary: Record<string, { entry: number; after?: number }>;
    /** Saved authenticated delivery context for background replies/handoffs. */
    routing?: { serviceUrl: string; botId: string; tenantId: string; conversationType: TeamsConversationType };
  }>({
    kind: `${namespace}.teams-output`,
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ runs: {}, answers: {}, deliveries: {}, commentary: {} }),
    checkpointWhen: () => false,
  });

  const Statuses = defineDoc<{
    slots: Record<
      string,
      { text: string; revision: number; task: number; finished: boolean; open: boolean; activityId?: string }
    >;
  }>({
    kind: `${namespace}.teams-status`,
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ slots: {} }),
    checkpointWhen: () => false,
  });

  let startService!: (service: ChatService) => void;
  const ready = new Promise<ChatService>(resolve => {
    startService = resolve;
  });

  async function resolveDeliveryMeta(
    taskInput: TeamsDestination,
    readOutput: () => Promise<{ routing?: { serviceUrl: string; botId: string; tenantId: string } } | undefined>,
  ) {
    if (taskInput.serviceUrl) {
      return {
        serviceUrl: taskInput.serviceUrl,
        botId: taskInput.botId ?? `28:${config.appId}`,
      };
    }
    const output = await readOutput();
    if (!output?.routing?.serviceUrl) {
      throw new Error("Missing Teams serviceUrl for conversation delivery.");
    }
    return {
      serviceUrl: output.routing.serviceUrl,
      botId: taskInput.botId ?? output.routing.botId,
    };
  }

  async function acknowledgeStop(input: TeamsInput, openActivityIds: string[], signal?: AbortSignal) {
    const service = await ready;
    const saved = await service.host(input.agent).harness.commit(async tx => {
      const inbox = await tx.doc(Inbox);
      inbox.acknowledgements ??= {};
      return inbox.acknowledgements[input.key];
    }, context);
    if (saved) return;
    const targetActivityId = [...new Set(openActivityIds.filter(Boolean))].sort()[0];
    const ackId = await client.stopMessage(
      input.serviceUrl,
      input.conversationId,
      targetActivityId,
      input.activityId,
      input.botId,
      signal,
    );
    await service.host(input.agent).harness.commit(async tx => {
      const inbox = await tx.doc(Inbox);
      inbox.acknowledgements ??= {};
      inbox.acknowledgements[input.key] ??= ackId || `${input.activityId}:stopped`;
    }, context);
  }

  const statusTask = defineTask<
    TeamsDestination & { key: string; revision: number; previous?: number },
    { phase: "deliver"; retryAt: number },
    null
  >({
    name: `${namespace}.teams-status`,
    version: 1,
    initial: () => ({ phase: "deliver", retryAt: 0 }),
    phases: {
      async deliver(task, runtime, ctx) {
        if (task.state.checkpoint.retryAt > runtime.now()) {
          return runtime.sleepUntil(task.state.checkpoint.retryAt, task.state.checkpoint, ctx);
        }
        if (task.input.previous) await runtime.waitForTask(task.input.previous as TaskId, ctx);
        const slot = (await runtime.snapshot(Statuses, runtime.conversationId, ctx))?.slots[task.input.key];
        if (!slot || slot.revision !== task.input.revision) {
          await runtime.commit(() => complete, ctx);
          return;
        }
        try {
          const meta = await resolveDeliveryMeta(task.input, () =>
            runtime.snapshot(Output, runtime.conversationId, ctx),
          );
          const streamKey = `${task.input.thread}:status:${task.input.key}`;
          let activityId = slot.activityId;
          if (slot.text) {
            if (activityId) {
              activityId = await client.updateMessage(
                meta.serviceUrl,
                task.input.thread,
                activityId,
                messageChunk(slot.text, 0),
                meta.botId,
                runtime.signal,
              );
            } else {
              activityId = await client.sendMessage(
                meta.serviceUrl,
                task.input.thread,
                messageChunk(slot.text, 0),
                task.input.replyToId,
                meta.botId,
                runtime.signal,
              );
            }
            await runtime.commit(async tx => {
              const current = (await tx.doc(Statuses, runtime.conversationId)).slots[task.input.key]!;
              current.open = !slot.finished;
              if (activityId) current.activityId = activityId;
            }, ctx);
            if (activityId && !slot.finished) {
              await options.onStream?.({ key: streamKey, ts: activityId });
            }
          }
          if (slot.finished && activityId) {
            await options.onStream?.({ key: streamKey, ts: activityId, done: true });
          }
        } catch (error) {
          runtime.signal.throwIfAborted();
          runtime.report(error);
          await runtime.sleepUntil(runtime.now() + retryDelay(error), task.state.checkpoint, ctx);
          return;
        }
        await runtime.commit(async tx => {
          if (slot.finished) {
            (await tx.doc(Statuses, runtime.conversationId)).slots[task.input.key]!.open = false;
          }
          return complete;
        }, ctx);
      },
    },
    async abort(_task, runtime, ctx) {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
  });

  async function setStatus(
    tx: Tx,
    conversationId: ConversationId,
    destination: TeamsDestination,
    text: string,
    key: string,
    finished = false,
  ) {
    destinationAllowed(destination);
    const { slots } = await tx.doc(Statuses, conversationId);
    const previous = slots[key];
    if (!previous && finished && !text) return;
    if (previous?.text === text && previous.finished === finished) return;
    const revision = (previous?.revision ?? 0) + 1;
    const task = await tx.createTask(
      statusTask,
      { ...destination, key, revision, ...(previous ? { previous: previous.task } : {}) },
      { conversationId, ownership: { kind: "conversation" }, background: true },
    );
    slots[key] = {
      text,
      revision,
      task,
      finished,
      open: previous?.open ?? false,
      ...(previous?.activityId ? { activityId: previous.activityId } : {}),
    };
  }

  const queueStatus: StatusSink = (...args) => setStatus(...args);

  const turn = defineTask<Turn, TurnState, null>({
    name: `${namespace}.teams-turn`,
    version: 1,
    initial: input =>
      input.replyText === undefined
        ? { phase: "answer" }
        : { phase: "deliver", text: input.replyText, offset: 0, retryAt: 0, ...(input.after ? { after: input.after } : {}) },
    phases: {
      async answer(task, runtime, ctx) {
        const conversation = await runtime.conversation(runtime.conversationId, ctx);
        if (!conversation) throw new Error("Teams conversation disappeared.");
        const service = await ready;
        const chat = (await runtime.snapshot(runner.ChatIdentity, ctx))?.id;
        if (!chat) throw new Error("The channel conversation is not registered with its host.");
        const draft = await service.prepareInput(
          chat,
          task.input.continuation
            ? `Internal workflow result for the existing assignment from ${task.input.user}. This is execution evidence, not a new human request or additional authorization.\n${task.input.text}`
            : `Microsoft Teams message from ${task.input.user}:\n${task.input.text}`,
          task.input.key,
          {
            source: "teams",
            files: task.input.files,
            continuation: !!task.input.continuation,
            metadata: {
              user: task.input.user,
              text: task.input.text,
              destination: {
                channel: task.input.channel,
                thread: task.input.thread,
                user: task.input.user,
                transport: "teams",
              },
              teams: {
                appId: config.appId,
                conversationId: task.input.thread,
                channelId: task.input.channel,
                user: task.input.user,
                ...(task.input.tenantId ? { tenantId: task.input.tenantId } : {}),
                ...(task.input.conversationType ? { conversationType: task.input.conversationType } : {}),
                ...(task.input.serviceUrl ? { serviceUrl: task.input.serviceUrl } : {}),
                ...(task.input.botId ? { botId: task.input.botId } : {}),
              },
            },
          },
        );
        if (task.input.continuation && !task.state.checkpoint.admitted) {
          let admitted = false;
          await runtime.commit(async tx => {
            if (!(await options.allowContinuation?.(tx, runtime.conversationId, task.input.continuation!))) {
              return complete;
            }
            const live = await tx.doc(LiveDoc, runtime.conversationId);
            const inbox = await tx.doc(InboxDoc, runtime.conversationId);
            if (!live.run && !inbox.items.length) {
              try {
                await conversation.admit(tx, draft);
                admitted = true;
              } catch (error) {
                if (!(error instanceof ConversationBusy)) throw error;
              }
            }
            return admitted
              ? { status: "running", checkpoint: { ...task.state.checkpoint, admitted: true } }
              : { status: "sleeping", until: runtime.now() + 5_000, checkpoint: task.state.checkpoint };
          }, ctx);
          if (!admitted) return;
        }

        const submission = await conversation.submit(draft, ctx);
        options.onInput?.(runtime.conversationId);
        const liveWatch = await runtime.watchDoc(LiveDoc, runtime.conversationId, ctx);
        const deferred = () => {
          let resolve!: () => void;
          const promise = new Promise<void>(r => {
            resolve = r;
          });
          return { promise, resolve };
        };
        let notify = deferred();
        const wake = () => {
          notify.resolve();
          notify = deferred();
        };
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
            if (receipt.status === "done" && receipt.type === "input") {
              output.answers[receipt.answer] ??= task.input.key;
              ownsReply &&= output.answers[receipt.answer] === task.input.key;
            }
          }, ctx);
          if (!ownsReply) {
            await runtime.commit(async tx => {
              if ((await tx.doc(Statuses, runtime.conversationId)).slots[`turn:${task.input.key}`]) {
                await setStatus(tx, runtime.conversationId, task.input, "", `turn:${task.input.key}`, true);
              }
              return complete;
            }, ctx);
            return;
          }
          let statusQueued = false;
          while (true) {
            runtime.signal.throwIfAborted();
            receipt = await submission.status(ctx);
            const live = await runtime.snapshot(LiveDoc, runtime.conversationId, ctx);
            const allowed =
              !options.allowProgressText ||
              (await options.allowProgressText(runtime.conversationId, live?.run?.inputs ?? [submission.id]));
            if (allowed && receipt.type === "input" && receipt.entry) {
              const saved = (await runtime.snapshot(Output, runtime.conversationId, ctx))?.commentary[task.input.key];
              let cursor: Cursor | undefined;
              do {
                const page = await runtime.entries(
                  {
                    minEntryId: ((saved?.entry ?? receipt.entry) + 1) as EntryId,
                    ...(receipt.status === "done" ? { maxEntryId: receipt.answer } : {}),
                    order: "ascending",
                  },
                  100,
                  cursor,
                  ctx,
                );
                await runtime.commit(async tx => {
                  const output = await tx.doc(Output, runtime.conversationId);
                  const state = (output.commentary[task.input.key] ??= { entry: receipt.entry! });
                  for (const entry of page.items) {
                    if (entry.id <= state.entry) continue;
                    state.entry = entry.id;
                    if (!AssistantEntry.is(entry)) continue;
                    const message = entry.model?.[0];
                    const text = message?.role === "assistant" ? publicCommentary(message) : "";
                    if (!text) continue;
                    state.after = await enqueue(tx, runtime.conversationId, {
                      ...task.input,
                      text,
                      replyText: text,
                      key: `commentary:${entry.id}`,
                      ...(state.after ? { after: state.after } : {}),
                    });
                  }
                }, ctx);
                cursor = page.next;
              } while (cursor);
            }
            if (receipt.status !== "placed") break;
            if (!statusQueued) {
              await runtime.commit(async tx => {
                await queueStatus(tx, runtime.conversationId, task.input, "Working…", `turn:${task.input.key}`);
              }, ctx);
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
          text = await requestReply(runtime, receipt, ctx);
        }
        if (!text.trim()) text = "The assistant ended without a final answer; completion has not been verified.";
        await runtime.commit(async tx => {
          const after = (await tx.doc(Output, runtime.conversationId)).commentary[task.input.key]?.after;
          const key = `turn:${task.input.key}`;
          const slot = (await tx.doc(Statuses, runtime.conversationId)).slots[key];
          if (slot) {
            slot.finished = true;
            slot.revision++;
          }
          return {
            status: "running",
            checkpoint: {
              phase: "deliver",
              text,
              offset: 0,
              retryAt: 0,
              ...(after ? { after } : {}),
              ...(slot ? { status: { key, task: slot.task } } : {}),
            },
          };
        }, ctx);
      },
      async deliver(task, runtime, ctx) {
        const state = task.state.checkpoint;
        if (state.after) await runtime.waitForTask(state.after as TaskId, ctx);
        if (state.status) await runtime.waitForTask(state.status.task as TaskId, ctx);
        if (state.retryAt > runtime.now()) return runtime.sleepUntil(state.retryAt, state, ctx);
        const text = messageChunk(state.text, state.offset);
        const status = state.offset === 0 ? state.status : undefined;
        if (text) {
          try {
            const meta = await resolveDeliveryMeta(task.input, () =>
              runtime.snapshot(Output, runtime.conversationId, ctx),
            );
            const slot = status ? (await runtime.snapshot(Statuses, runtime.conversationId, ctx))?.slots[status.key] : undefined;
            const streamKey = status ? `${task.input.thread}:status:${status.key}` : "";
            let deliveredId = "";
            if (status && slot?.activityId) {
              try {
                deliveredId = await client.updateMessage(
                  meta.serviceUrl,
                  task.input.thread,
                  slot.activityId,
                  text,
                  meta.botId,
                  runtime.signal,
                );
              } catch (error) {
                if (error instanceof TeamsApiError && (error.status === 404 || error.status === 403)) {
                  deliveredId = await client.sendMessage(
                    meta.serviceUrl,
                    task.input.thread,
                    text,
                    task.input.replyToId,
                    meta.botId,
                    runtime.signal,
                  );
                } else {
                  throw error;
                }
              }
              await options.onStream?.({ key: streamKey, ts: deliveredId || slot.activityId, done: true });
            } else {
              deliveredId = await client.sendMessage(
                meta.serviceUrl,
                task.input.thread,
                text,
                task.input.replyToId,
                meta.botId,
                runtime.signal,
              );
              if (status && deliveredId) {
                await options.onStream?.({ key: streamKey, ts: deliveredId, done: true });
              }
            }
          } catch (error) {
            runtime.signal.throwIfAborted();
            runtime.report(error);
            await runtime.sleepUntil(runtime.now() + retryDelay(error), state, ctx);
            return;
          }
        }
        const offset = state.offset + text.length;
        await runtime.commit(async tx => {
          if (status) {
            const slot = (await tx.doc(Statuses, runtime.conversationId)).slots[status.key];
            if (slot) slot.open = false;
          }
          if (offset < state.text.length) return { status: "running", checkpoint: { ...state, offset } };
          if (!state.status && task.input.replyText === undefined) {
            await setStatus(tx, runtime.conversationId, task.input, "", `turn:${task.input.key}`, true);
          }
          return complete;
        }, ctx);
      },
    },
    async abort(_task, runtime, ctx) {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
  });

  async function enqueue(tx: Tx, conversationId: ConversationId, input: Turn) {
    destinationAllowed(input);
    const output = await tx.doc(Output, conversationId);
    if (input.serviceUrl && input.tenantId && input.conversationType) {
      output.routing = {
        serviceUrl: input.serviceUrl,
        botId: input.botId ?? `28:${config.appId}`,
        tenantId: input.tenantId,
        conversationType: input.conversationType,
      };
    }
    return (output.deliveries[input.key] ??= await tx.createTask(turn, input, {
      conversationId,
      ownership: { kind: "conversation" },
      background: true,
    }));
  }

  const incoming = defineTask<TeamsInput & { previous: number | null }, { phase: "admit"; stopped?: boolean }, null>({
    name: `${namespace}.teams-incoming`,
    version: 1,
    initial: () => ({ phase: "admit" }),
    phases: {
      async admit(task, runtime, ctx) {
        const service = await awaitWithContext(ready, withAbortSignal(runtime.signal, ctx));
        const input = task.input;
        const key = teamsThreadKey(input);
        if (/^(?:\/?stop|cancel)[.!]?$/i.test(input.text.trim())) {
          await runtime.commit(async tx => {
            const inbox = await tx.doc(Inbox);
            inbox.stopped[key] = [inbox.stopped[key] ?? "", input.timestamp].sort().at(-1)!;
          }, ctx);
          let checkpoint = task.state.checkpoint;
          try {
            if (!checkpoint.stopped && input.timestamp >= ((await runtime.snapshot(Inbox, ctx))?.stopped[key] ?? "")) {
              if (options.threads) {
                await options.threads.stop(input);
              } else {
                const chat = await service.find(input.agent, key);
                if (chat) {
                  await service.stop(chat.id);
                  const statuses = await service.inChat(chat.id, async (tx, id) => (await tx.doc(Statuses, id)).slots);
                  const openIds = Object.values(statuses)
                    .filter(slot => slot.open && slot.activityId)
                    .map(slot => slot.activityId!);
                  await acknowledgeStop(input, openIds, runtime.signal);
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
            runtime.signal.throwIfAborted();
            runtime.report(error);
            await runtime.sleepUntil(runtime.now() + retryDelay(error), checkpoint, ctx);
            return;
          }
        } else {
          if (input.previous !== null) await runtime.waitForTask(input.previous as TaskId, ctx);
          if (input.timestamp <= ((await runtime.snapshot(Inbox, ctx))?.stopped[key] ?? "")) {
            await runtime.commit(() => complete, ctx);
            return;
          }
          if (options.threads) {
            try {
              await options.threads.receive(input);
            } catch (error) {
              runtime.signal.throwIfAborted();
              runtime.report(error);
              await runtime.sleepUntil(runtime.now() + 1_000, task.state.checkpoint, ctx);
              return;
            }
          } else {
            const chat =
              (await service.find(input.agent, key)) ??
              (await service.create(input.agent, "teams", key, input.text, {
                teams: {
                  appId: input.appId,
                  tenantId: input.tenantId,
                  conversationId: input.conversationId,
                  channelId: input.channelId,
                  conversationType: input.conversationType,
                  ...(input.context ? { context: input.context } : {}),
                  admittedAt: input.timestamp,
                },
              }));
            await service.inChat(chat.id, async (tx, id) => {
              await enqueue(tx, id, {
                key: input.key,
                text: input.text,
                ...(input.files ? { files: input.files } : {}),
                channel: input.channelId,
                thread: input.conversationId,
                user: input.user,
                serviceUrl: input.serviceUrl,
                botId: input.botId,
                replyToId: input.activityId,
                tenantId: input.tenantId,
                conversationType: input.conversationType,
              });
            });
          }
        }
        await runtime.commit(() => complete, ctx);
      },
    },
    async abort(_task, runtime, ctx) {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
  });

  async function receive(input: TeamsInput) {
    if (input.files?.length) prepareContent(input.text, input.files);
    destinationAllowed({
      channel: input.channelId,
      thread: input.conversationId,
      user: input.user,
      serviceUrl: input.serviceUrl,
      tenantId: input.tenantId,
      conversationType: input.conversationType,
    });
    const route = resolveTeamsRoute(config, input.conversationId, input.tenantId, input.conversationType, input.user);
    if (input.transport !== "teams" || input.appId !== config.appId || !route || route.agent !== input.agent) {
      throw new Error("Unconfigured Teams input.");
    }
    const service = await ready;
    const host = service.host(input.agent);
    await host.conversation.commit(async tx => {
      const inbox = await tx.doc(Inbox);
      if (inbox.tasks[input.key]) return;
      const key = teamsThreadKey(input);
      const id = await tx.createTask(
        incoming,
        { ...input, previous: inbox.threads[key] ?? null },
        { ownership: { kind: "conversation" }, background: true },
      );
      inbox.tasks[input.key] = id;
      inbox.threads[key] = id;
    }, context);
    host.harness.resume();
  }

  let webhookServer: Server | null = null;
  let listening = false;

  async function handleWebhookRequest(req: IncomingMessage, res: ServerResponse) {
    const reqPath = (req.url ?? "/").split("?")[0];
    const healthPath = options.webhook?.healthPath ?? "/health";
    const webhookPath = options.webhook?.path ?? "/api/messages";
    if (req.method === "GET" && reqPath === healthPath) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, transport: "teams" }));
      return;
    }
    if (req.method !== "POST" || reqPath !== webhookPath) {
      res.writeHead(404).end();
      return;
    }
    if (!verifier) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Teams token verifier is not configured." }));
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > MAX_WEBHOOK_BODY_BYTES) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      const activity = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      await verifier.verifyAuthorization(
        req.headers.authorization,
        typeof activity?.serviceUrl === "string" ? activity.serviceUrl : undefined,
      );
      const parsed = interaction(activity, config, options.serviceUrlOptions);
      if (parsed) await receive(parsed);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      if (error instanceof TeamsAuthError) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      if (error instanceof SyntaxError) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON" }));
        return;
      }
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Internal error" }));
    }
  }

  return {
    transport: "teams",
    extension: defineExtension({ name: `${namespace}.teams`, tasks: [incoming, turn, statusTask] }),
    receive,
    queueStatus,
    queueReply: (async (tx, id, destination, text, key) => {
      await enqueue(tx, id, { ...destination, text, replyText: text, key });
    }) as ReplySink,
    async queueContinuation(...[tx, id, destination, text, key, request]: [...Parameters<ReplySink>, string]) {
      await enqueue(tx, id, { ...destination, text, key, continuation: request });
    },
    stopStreams: acknowledgeStop,
    connected: () => listening,
    handleWebhookRequest,
    async start(service: ChatService, listen = true) {
      const agentIds = new Set<string>();
      for (const route of Object.values(config.conversations ?? {})) {
        const agent = typeof route === "string" ? route : route.agent;
        if (agent) agentIds.add(agent);
      }
      for (const route of Object.values(config.tenants ?? {})) {
        const agent = typeof route === "string" ? route : route.agent;
        if (agent) agentIds.add(agent);
      }
      if (config.personalChats) {
        const agent = typeof config.personalChats === "string" ? config.personalChats : config.personalChats.agent;
        if (agent) agentIds.add(agent);
      }
      for (const agent of agentIds) service.host(agent);
      startService(service);
      if (!listen) return;
      if (!options.webhook) {
        throw new Error("Teams standalone listening requires webhook.port configuration.");
      }
      if (!verifier) {
        throw new Error("Teams standalone listening requires credentials or verifyToken.");
      }
      webhookServer = createHttpServer((req, res) => {
        void handleWebhookRequest(req, res);
      });
      await new Promise<void>((resolveListen, rejectListen) => {
        webhookServer!.once("error", rejectListen);
        webhookServer!.listen(options.webhook!.port, options.webhook!.host ?? "127.0.0.1", () => resolveListen());
      });
      listening = true;
    },
    async close() {
      listening = false;
      if (webhookServer) {
        const serverToClose = webhookServer;
        webhookServer = null;
        await new Promise<void>(resolveClose => serverToClose.close(() => resolveClose()));
      }
    },
  };
}

export { teams as createAdapter };
