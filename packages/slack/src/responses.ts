import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AssistantEntry, LiveDoc, defineDoc, defineTask, type ConversationId, type DocumentReader, type EntryRecord, type EntryId, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { publicAnswer, publicCommentary, type context as backgroundContext } from "@dispatch/runner";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { runtimeOnly } from "./progress.js";
import type { SlackWebApi } from "./api.js";
import { fallbackText, progressText, replyBlocks, replyChunk, streamText, userBlocks } from "./text.js";

type Destination = { channel: string; thread: string; user: string };
type ResponseInput = Destination & { key: string; generation?: number; entry?: number; first: number; after?: number;
  text?: string; origin?: number; attribution?: string; inputs?: number[] };
type ResponseFields = { stream: string | null; opening?: boolean; ordinary?: boolean;
  latest: string; text?: string; entry?: number; offset: number; retryAt: number };
type ResponseState = ({phase: "watch"} | {phase: "deliver"}) & ResponseFields;
export type SlackOutputPolicy = {
  /** When set, tool-round commentary is only published if its first line starts with this prefix (prefix stripped). */
  alertPrefix?: string;
  /** Exact trimmed final replies to suppress silently. */
  suppressExact?: string[];
  /** Suppress incomplete/truncated answers (stopReason not in ["stop", "toolUse"]). */
  suppressIncomplete?: boolean;
  /** Disable streaming partial prose before a turn finishes. */
  disableStreaming?: boolean;
  /** Disable thread working/status indicator updates. */
  disableStatus?: boolean;
  /** Collapse adjacent identical rendered replies within the same user admission. */
  dedupeAdjacent?: boolean;
};
type Options = {
  team: string;
  bot?: string;
  outputPolicy?: SlackOutputPolicy;
  /** The chat a store holds. Stores number their own conversations and tasks, so a delivery's identity names its chat. */
  chat: (runtime: { snapshot: DocumentReader["snapshot"] }, context: typeof backgroundContext) => Promise<string>;
  onStream?: (event: { key: string; ts: string; done?: boolean }) => void | Promise<void>;
  /** Notify after a Slack message post or stream finalization, which clears Slack's thread status indicator. */
  onDelivered?: (event: { channel: string; thread: string; ts: string; key: string }) => void;
  allowProgressText?: (id: number, inputs: readonly number[]) => boolean | Promise<boolean>;
  authoredProgress: (tx: Tx, conversation: ConversationId, channel: string, entry: EntryRecord) => Promise<{ key: string; text: string } | undefined>;
  onAnswer?: (tx: Tx, conversation: ConversationId, channel: string, at: number) => Promise<void>;
  checkPending?: (tx: Tx, conversation: ConversationId, input: ResponseInput) => Promise<boolean>;
  onProgressDelivered?: (tx: Tx, conversation: ConversationId, input: ResponseInput) => Promise<void>;
  /** Skip chat.startStream for non-human recipients (such as peer bot user IDs) and deliver via chat.postMessage. */
  disableStreamForUser?: (user: string) => boolean;
};

/** Text blocks are public provider output; never include thinking or tool payloads. */
export const responseText = (message: AssistantMessage) => message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
export const completedResponse = (message: AssistantMessage) => !["error", "aborted", "pending", "deferred"].includes(message.stopReason);
export const deliveryHash = (key: string) => createHash("sha256").update(key).digest("hex");
export const slackCode = (error: unknown) => (error as { data?: { error?: string } })?.data?.error;
export const deliveryDelay = (error: unknown) => ((error as { retryAfter?: number })?.retryAfter ?? 30) * 1000;

/** Reconcile an uncertain post/start against its public response/chunk marker. */
export async function findDelivery(
  client: SlackWebApi,
  namespace: string,
  destination: Pick<Destination, "channel" | "thread">,
  hash: string,
  options?: { author?: string; expected?: string },
) {
  let cursor: string | undefined;
  do {
    const page = await client.conversations.replies({ channel: destination.channel, ts: destination.thread,
      cursor, limit: 100, include_all_metadata: true });
    const found = page.messages?.find(message => {
      const extra = message as typeof message & { channel?: string; hidden?: boolean };
      return (options?.author === undefined || message.user === options.author) &&
        message.thread_ts === destination.thread &&
        (!extra.channel || extra.channel === destination.channel) &&
        !extra.hidden &&
        (options?.expected === undefined || message.text === options.expected) &&
        ((message.metadata?.event_type === `${namespace}_agent_reply` && (message.metadata.event_payload as {delivery?: string})?.delivery === hash) ||
        message.blocks?.some(block => "block_id" in block && block.block_id === `response-${hash}`));
    });
    if (found?.ts) return found.ts;
    cursor = page.response_metadata?.next_cursor || undefined;
  } while (cursor);
}

function stripAlertPrefix(text: string, prefix: string): string {
  const first = text.trim().split(/\r?\n/, 1)[0] ?? "";
  if (!first.startsWith(prefix)) return "";
  const rest = first.slice(prefix.length);
  return /^[ \t]+/.test(rest) ? rest.trim() : "";
}

export function applyOutputPolicy(message: AssistantMessage, policy?: SlackOutputPolicy): string {
  if (!policy) return responseText(message);
  if (policy.suppressIncomplete && !["stop", "toolUse"].includes(message.stopReason)) return "";
  if (message.stopReason === "toolUse") {
    const commentary = publicCommentary(message);
    return policy.alertPrefix ? stripAlertPrefix(commentary, policy.alertPrefix) : commentary;
  }
  if (message.stopReason === "stop") {
    const final = publicAnswer(message).trim();
    if (!final) return "";
    if (policy.suppressExact?.includes(final)) return "";
    return (policy.alertPrefix ? stripAlertPrefix(final, policy.alertPrefix) : "") || final;
  }
  return "";
}

/** One native task per public generation, not per run or selected final answer.
 * The generation's successful AssistantEntry joins its stream to committed history.
 * Native retry attempts may correct only that still-unfinished response. */
export function createResponseDelivery(namespace: string, client: SlackWebApi, options: Options) {
  const policy = options.outputPolicy;
  const visible = (message: AssistantMessage) => applyOutputPolicy(message, policy);
  const Queue = defineDoc<{ last: number | null; owners: Record<string, number> }>({
    kind: `${namespace}.slack-public-responses`, version: 1, scope: "conversation", history: "latest", fork: "initial",
    initial: () => ({ last: null, owners: {} }), checkpointWhen: () => false,
  });
  const History = defineDoc<{ cursor: number; destination?: Destination; lastReply?: string }>({
    kind: `${namespace}.slack-history`, version: 1, scope: "conversation", history: "latest", fork: "initial",
    initial: () => ({ cursor: 0 }), checkpointWhen: () => false,
  });
  const response = defineTask<ResponseInput, ResponseState, null>({
    name: `${namespace}.slack-public-response`, version: 1,
    initial: input => ({ phase: input.text === undefined ? "watch" : "deliver", stream: null, latest: "",
      ...(input.text === undefined ? {} : { text: input.text }), offset: 0, retryAt: 0 }),
    phases: {
      async watch(task, runtime, ctx) {
        if (task.input.after) await runtime.waitForTask(task.input.after as TaskId, ctx);
        let state: ResponseState = task.state.checkpoint;
        const save = async (next: ResponseState) => {
          state = next;
          await runtime.commit(() => ({ status: "running", checkpoint: state }), ctx);
        };
        if (state.retryAt > runtime.now()) return runtime.sleepUntil(state.retryAt, state, ctx);
        const hash = deliveryHash(`${await options.chat(runtime, ctx)}/${runtime.conversationId}:${task.input.key}:0`);
        try {
          // startStream has no supported idempotency key. Record its intent first.
          // If the response was lost, find its block marker; never blindly start a second stream.
          if (state.opening) {
            const ts = await findDelivery(client, namespace, task.input, hash, { author: options.bot });
            if (!ts) {
              runtime.report(new Error("Slack stream creation is uncertain; waiting for its response marker. No duplicate stream was started."));
              return runtime.sleepUntil(runtime.now() + 30_000, state, ctx);
            }
            await save({ ...state, stream: ts, opening: false, ordinary: true });
          }
          if (state.stream) await options.onStream?.({ key: task.input.key, ts: state.stream });
          let firstTextAt = 0;
          let updatedAt = 0;
          while (true) {
            runtime.signal.throwIfAborted();
            let entry: EntryRecord | undefined = task.input.entry ? await runtime.entry(AssistantEntry, task.input.entry as EntryId, ctx) : undefined;
            if (!entry && task.input.generation) {
              let cursor;
              do {
                const page = await runtime.entries({ minEntryId: (task.input.first + 1) as EntryId, order: "ascending" }, 100, cursor, ctx);
                entry = page.items.find(candidate => AssistantEntry.is(candidate) && candidate.byTaskId === task.input.generation &&
                  candidate.model?.[0]?.role === "assistant" && completedResponse(candidate.model[0]));
                cursor = page.next;
              } while (!entry && cursor);
            }
            if (entry?.model?.[0]?.role === "assistant") {
              await save({ ...state, phase: "deliver", text: visible(entry.model[0]), entry: entry.id, retryAt: 0 });
              return;
            }
            const generation = task.input.generation ? await runtime.getTask(task.input.generation as TaskId, ctx) : undefined;
            if (generation?.state.status === "terminal" && generation.state.outcome.status === "completed") {
              // The generation can commit between the census and this task read.
              // Join its terminal entry rather than finalize an older partial.
              const entryId = (generation.state.outcome.result as {entryId?: number} | null)?.entryId;
              const completed = entryId ? await runtime.entry(AssistantEntry, entryId as EntryId, ctx) : undefined;
              const message = completed?.model?.[0];
              if (message?.role === "assistant" && completedResponse(message)) {
                await save({ ...state, phase: "deliver", text: visible(message), entry: completed!.id, retryAt: 0 });
                return;
              }
            }
            if (!generation || generation.state.status === "terminal") {
              // A failed attempt is not a completed answer. Preserve anything already
              // made public, but do not invent an empty final response.
              if (state.latest) await save({ ...state, phase: "deliver", text: state.latest, retryAt: 0 });
              else await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
              return;
            }
            const live = await runtime.snapshot(LiveDoc, runtime.conversationId, ctx);
            const active = live?.run?.taskId === task.input.generation;
            const allowed = !policy?.disableStreaming && active && (!options.allowProgressText || await options.allowProgressText(runtime.conversationId, live!.run!.inputs));
            const raw = allowed && live?.generation?.message ? responseText(live.generation.message as AssistantMessage) : "";
            if (raw) {
              if (!firstTextAt) firstTextAt = runtime.now();
              // Stream the first Slack-sized part. The complete committed response
              // is split durably below; there is no whole-response length cutoff.
              if (!state.stream) {
                if (state.ordinary || options.disableStreamForUser?.(task.input.user)) {
                  await delay(200, undefined, { signal: runtime.signal });
                  continue;
                }
                // Hold briefly before opening a live stream so fast short answers
                // post directly via chat.postMessage without mid-word fragments or
                // mobile startStream -> stopStream -> update repaint stalls.
                const ready = runtime.now() >= firstTextAt + 1_000;
                const chunk0 = ready ? replyChunk(raw, 0) : "";
                const initial = ready ? (progressText(chunk0) || (chunk0.length >= 160 ? chunk0.replace(/\s+\S*$/, "") : "")) : "";
                if (initial) {
                  const text = streamText(initial);
                  if (text) {
                    await save({ ...state, opening: true, latest: initial });
                    const opened = await client.chat.startStream({ channel: task.input.channel, thread_ts: task.input.thread,
                      recipient_team_id: options.team, recipient_user_id: task.input.user,
                      chunks: [{ type: "blocks", blocks: [{ type: "context", block_id: `response-${hash}`,
                        elements: [{ type: "plain_text", text: "Agent response" }] }] }, { type: "markdown_text", text }] }).catch(error => {
                      // A shared-channel participant may be able to receive replies but
                      // cannot be addressed as a stream recipient in this workspace.
                      if (["ratelimited", "invalid_auth", "channel_not_found"].includes(slackCode(error) ?? ""))
                        state = { ...state, opening: false, latest: "" };
                      if (!["user_not_found", "invalid_arguments", "missing_scope"].includes(slackCode(error) ?? "")) throw error;
                      return null;
                    });
                    if (!opened) {
                      await save({ ...state, opening: false, ordinary: true, latest: "" });
                      continue;
                    }
                    if (!opened.ts) throw new Error("Slack did not return a response timestamp.");
                    await save({ ...state, stream: opened.ts, opening: false });
                    await options.onStream?.({ key: task.input.key, ts: opened.ts });
                    updatedAt = runtime.now();
                  }
                }
              } else if (runtime.now() >= updatedAt + 1_000 && raw !== state.latest) {
                const text = streamText(replyChunk(raw, 0));
                const previous = streamText(replyChunk(state.latest, 0));
                const ordinary = state.ordinary || !text.startsWith(previous) || runtime.now() >= Number.parseFloat(state.stream) * 1000 + 8 * 60_000;
                // After a restart or uncertain append, correct only this unfinished
                // response rather than replaying an unacknowledged text delta.
                await save({ ...state, ordinary: true });
                if (ordinary) {
                  try { await client.chat.stopStream({ channel: task.input.channel, ts: state.stream }); }
                  catch (error) { if (slackCode(error) !== "message_not_in_streaming_state") throw error; }
                  await client.chat.update({ channel: task.input.channel, ts: state.stream, text,
                    blocks: replyBlocks(replyChunk(raw, 0)), parse: "none", link_names: false });
                } else if (text.length > previous.length) {
                  await client.chat.appendStream({ channel: task.input.channel, ts: state.stream,
                    chunks: [{ type: "markdown_text", text: text.slice(previous.length) }] });
                }
                await save({ ...state, latest: raw, ordinary: !!ordinary });
                updatedAt = runtime.now();
              }
            }
            await delay(200, undefined, { signal: runtime.signal });
          }
        } catch (error) {
          runtime.signal.throwIfAborted();
          if (slackCode(error) === "message_not_found") state = { ...state, stream: null, ordinary: false };
          runtime.report(new Error(`Slack public response pending: ${slackCode(error) ?? "transport uncertain"}.`));
          await save({ ...state, ordinary: true, retryAt: runtime.now() + deliveryDelay(error) });
        }
      },
      async deliver(task, runtime, ctx) {
        if (task.input.after) await runtime.waitForTask(task.input.after as TaskId, ctx);
        let state: ResponseState = task.state.checkpoint;
        if (state.retryAt > runtime.now()) return runtime.sleepUntil(state.retryAt, state, ctx);
        const source = state.text ?? "";
        const authored = task.input.key.startsWith("checkpoint:") || task.input.key.startsWith(`${namespace}.progress:`);
        if (!source.trim()) {
          if (state.stream) {
            try { await client.chat.stopStream({ channel: task.input.channel, ts: state.stream }); }
            catch (error) { if (!["message_not_in_streaming_state", "message_not_found"].includes(slackCode(error) ?? "")) throw error; }
            await options.onStream?.({ key: task.input.key, ts: state.stream, done: true });
          }
          await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), ctx);
          return;
        }
        // Reserve the quote prefix within Slack's 12,000-character Markdown budget.
        const text = replyChunk(source, state.offset, task.input.attribution ? Math.floor((12_000 - 2) / 5) : undefined);
        const hash = deliveryHash(`${await options.chat(runtime, ctx)}/${task.input.origin ?? runtime.conversationId}:${task.input.key}:${state.offset}`);
        try {
          const payload = { channel: task.input.channel,
            text: fallbackText(task.input.attribution ? `${task.input.attribution}\n\n${text}` : text),
            blocks: task.input.attribution ? userBlocks(text, source, state.offset, task.input.attribution) : replyBlocks(text, source, state.offset),
            metadata: { event_type: `${namespace}_agent_reply`, event_payload: { delivery: hash } }, parse: "none" as const, link_names: false };
          if (task.input.text === undefined && !state.stream && state.offset === 0 && state.opening) {
            const ts = await findDelivery(client, namespace, task.input, hash, { author: options.bot });
            if (!ts) {
              runtime.report(new Error("Slack response creation is uncertain; waiting for its marker without reposting."));
              return runtime.sleepUntil(runtime.now() + 30_000, state, ctx);
            }
            state = { ...state, stream: ts, opening: false };
            await runtime.commit(() => ({ status: "running", checkpoint: state }), ctx);
            await options.onStream?.({ key: task.input.key, ts: state.stream! });
          }
          if (state.stream && state.offset === 0) {
            const finalStream = streamText(text);
            const prevStream = state.latest ? streamText(replyChunk(state.latest, 0)) : "";
            const trailing = !state.ordinary && finalStream.startsWith(prevStream)
              ? finalStream.slice(prevStream.length)
              : "";
            try {
              await client.chat.stopStream({
                channel: task.input.channel,
                ts: state.stream,
                ...(trailing ? { chunks: [{ type: "markdown_text", text: trailing }] } : {}),
                metadata: payload.metadata,
              });
            } catch (error) {
              if (slackCode(error) !== "message_not_in_streaming_state") throw error;
            }
            // The only canonical edit: finalize this response, never a later generation.
            await client.chat.update({ ...payload, ts: state.stream });
            await options.onStream?.({ key: task.input.key, ts: state.stream, done: true });
            try { options.onDelivered?.({ channel: task.input.channel, thread: task.input.thread, ts: state.stream, key: task.input.key }); } catch { /* ignore */ }
          } else {
            const found = await findDelivery(client, namespace, task.input, hash, { author: options.bot, expected: payload.text });
            // Recheck even recovered tasks before posting or starting the follow-up clock.
            if (authored) {
              let valid = false;
              await runtime.commit(async tx => {
                valid = await options.checkPending?.(tx, runtime.conversationId, task.input) ?? false;
                return valid ? { status: "running", checkpoint: state }
                  : { status: "terminal", outcome: { status: "completed", result: null } };
              }, ctx);
              if (!valid) return;
            }
            if (!found) {
              const posted = await client.chat.postMessage({ ...payload, thread_ts: task.input.thread,
                unfurl_links: false, unfurl_media: false, mrkdwn: false });
              if (!posted.ts) throw new Error("Slack did not return a response timestamp.");
              try { options.onDelivered?.({ channel: task.input.channel, thread: task.input.thread, ts: posted.ts, key: task.input.key }); } catch { /* ignore */ }
            }
          }
        } catch (error) {
          runtime.signal.throwIfAborted();
          if (state.stream && slackCode(error) === "message_not_found") state = { ...state, stream: null };
          runtime.report(new Error(`Slack public response delivery pending: ${slackCode(error) ?? "transport uncertain"}.`));
          await runtime.commit(() => ({ status: "running", checkpoint: { ...state, retryAt: runtime.now() + deliveryDelay(error) } }), ctx);
          return;
        }
        const offset = state.offset + text.length;
        await runtime.commit(async tx => {
          if (offset < source.length) return { status: "running", checkpoint: { ...state, stream: null, offset, retryAt: 0 } };
          if (authored) await options.onProgressDelivered?.(tx, runtime.conversationId, task.input);
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, ctx);
      },
    },
    async abort(task, runtime, ctx) {
      const state = task.state.checkpoint;
      const hash = deliveryHash(`${await options.chat(runtime, ctx)}/${runtime.conversationId}:${task.input.key}:0`);
      const ts = state.stream ?? (state.opening ? await findDelivery(client, namespace, task.input, hash, { author: options.bot }) : undefined);
      if (ts) {
        try { await client.chat.stopStream({ channel: task.input.channel, ts }); }
        catch (error) { if (!["message_not_in_streaming_state", "message_not_found"].includes(slackCode(error) ?? "")) throw error; }
        await options.onStream?.({ key: task.input.key, ts, done: true });
      }
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
    },
  });
  async function queue(tx: Tx, conversation: ConversationId, input: Omit<ResponseInput, "key"> & { key?: string }, owner = conversation) {
    const state = await tx.doc(Queue, conversation);
    const key = input.key ?? (input.text !== undefined ? `input:${input.entry}` : input.generation ? `response:${input.generation}` : `entry:${input.entry}`);
    if (state.owners[key]) return state.owners[key];
    const task = await tx.createTask(response, { ...input, key, ...(input.text === undefined ? {} : { origin: conversation }),
      ...(state.last ? { after: state.last } : {}) },
      { conversationId: owner, ownership: { kind: "conversation" }, background: true });
    state.owners[key] = task;
    state.last = task;
    return task;
  }
  async function queueProgress(tx: Tx, conversation: ConversationId, destination: Destination, text: string, key: string, owner = conversation) {
    const run = (await tx.doc(LiveDoc, conversation)).run;
    return queue(tx, conversation, { ...destination, first: 0, text, key, ...(run?.inputs.length && { inputs: [...run.inputs] }) }, owner);
  }
  /** One ordered census for every client. The cursor and outbox admission commit
   * together; a restart catches up without changing already delivered responses. */
  async function queueHistory(tx: Tx, conversation: ConversationId, target: Pick<Destination, "channel" | "thread">,
    allowedUser: (user: string) => boolean, owner: ConversationId, stream?: { generation: number; first: number }) {
    const state = await tx.doc(History, conversation);
    // Read the page before creating tasks: native transactions reject table reads
    // after table writes. Each following page gets its own commit.
    const page = await tx.scanEntries({ conversationId: conversation, minEntryId: (state.cursor + 1) as EntryId, order: "ascending" }, 100);
    const queued = await tx.doc(Queue, conversation);
    // Hold partial text on runtime turns. Their committed responses still use
    // the same ordered outbox as human turns below.
    const { run } = await tx.doc(LiveDoc, conversation);
    if (stream) {
      if (!run || run.taskId !== stream.generation || await runtimeOnly(tx, run, namespace)) stream = undefined;
    }
    const notes = new Map<EntryId, { key: string; text: string }>();
    for (const entry of page.items) {
      if (entry.kind !== `${namespace}.background-reply`) continue;
      const note = await options.authoredProgress(tx, conversation, target.channel, entry);
      if (note) notes.set(entry.id, note);
    }
    for (const entry of page.items) {
      state.cursor = entry.id;
      const data = entry.data as { source?: string; actor?: string; text?: string; userId?: string; author?: string;
        attachments?: { name: string }[]; slack?: Destination } | undefined;
      // Only Slack admission supplies this metadata. A common client's source
      // label is not enough to bind or impersonate a Slack participant.
      if (entry.kind === `${namespace}.message` && data?.source === "slack" && data.slack?.channel === target.channel
        && data.slack.thread === target.thread && allowedUser(data.slack.user)) {
        state.destination = data.slack;
        delete state.lastReply;
      }
      const destination = state.destination;
      if (!destination || !allowedUser(destination.user)) continue;
      // Use the same cursor and ordered queue as answers. A later note or quick
      // completion cannot overwrite an earlier finding between indicator ticks.
      const note = notes.get(entry.id);
      // A coalesced page may contain earlier runs. Use the immutable write,
      // not whichever run happens to be live when the census catches up.
      if (note) await queue(tx, conversation, { ...destination, first: 0, ...note, entry: entry.id }, owner);
      const message = entry.model?.[0];
      const assistantMessage = AssistantEntry.is(entry) && message?.role === "assistant" && completedResponse(message)
        ? message
        : undefined;
      const rendered = assistantMessage ? visible(assistantMessage) : "";
      if (assistantMessage && rendered.trim()) {
        if (policy?.dedupeAdjacent) {
          const reply = deliveryHash(rendered);
          if (state.lastReply === reply) continue;
          state.lastReply = reply;
        }
        await options.onAnswer?.(tx, conversation, target.channel, assistantMessage.timestamp + (assistantMessage.durationMs ?? 0));
        await queue(tx, conversation, { ...destination, first: entry.id, entry: entry.id,
          ...(entry.byTaskId ? { generation: entry.byTaskId } : {}),
          ...(run?.taskId === entry.byTaskId && run?.inputs.length && { inputs: [...run.inputs] }) });
      } else if (entry.kind === `${namespace}.message` && message?.role === "user" && data?.actor === "user" && data.source !== "slack") {
        const text = data.userId || data.attachments?.length ? data.text ?? "" : typeof message.content === "string" ? message.content
          : message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
        const label = data.source === "web" ? "Web" : data.source === "terminal" || data.source === "cli" ? "CLI" : "another client";
        const files = data.attachments?.length ? `\n\nAttachments: ${data.attachments.map(file => file.name).join(", ")}` : "";
        if (text || files) await queue(tx, conversation, { ...destination, first: entry.id, entry: entry.id,
          // Stop cancels inference, not delivery of a human message already saved.
          text: `${text}${files}`, attribution: `${data.userId && data.author || "User"} · ${label}` }, owner);
      }
    }
    if (!policy?.disableStreaming && !page.next && stream && state.destination && allowedUser(state.destination.user))
      await queue(tx, conversation, { ...state.destination, ...stream, inputs: [...run!.inputs] });
    const destination = state.destination && allowedUser(state.destination.user) ? { ...state.destination } : undefined;
    return { more: !!page.next, last: queued.last, destination };
  }
  async function lastQueuedTask(reader: Pick<DocumentReader, "snapshot">, conversation: ConversationId, ctx: typeof backgroundContext) {
    return (await reader.snapshot(Queue, conversation, ctx))?.last ?? null;
  }
  return { task: response, queueHistory, queueProgress, lastQueuedTask };
}
