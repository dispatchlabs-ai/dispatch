import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID as root, AssistantEntry, ToolTask, ToolResultEntry,
  type Storage, type SubmissionRecord, type TaskId, type ToolTaskInput, type ToolTaskResult } from "@earendil-works/pi-durable";
import { parseChatStoreId, PostgresStorage, type PostgresConnectionOptions } from "@dispatch/postgres";
import { threadKey, type SlackThreadInput } from "@dispatch/slack";
import { readDocument } from "@dispatch/backend/central";

// Local admission time, transfer cursor and pre-staged file paths are not
// input identity. Shared files keep their provider IDs through staging.
export function sameSlackInput(a: SlackThreadInput, b: SlackThreadInput) {
  const stable = (input: SlackThreadInput) => [input.team, input.channel, input.thread, input.agent, input.key,
    input.user, input.timestamp, input.editedMessageTs, input.runtimeWake, input.continuedUser, input.text,
    input.direct, input.threaded, input.mentioned, input.parentUser, input.routed, input.profile, input.files,
    input.sharedFiles?.map(file => file.id)];
  return isDeepStrictEqual(stable(a), stable(b));
}

// tasks[key] becomes the chat's turn ID after transfer. The incoming task
// is the immutable record of the key's original sender and timestamp.
async function checkKeys(storage: Storage, namespace: string, inputs: SlackThreadInput[]) {
  const missing = new Map(inputs.map(input => [input.key, input]));
  let cursor;
  do {
    const page = await storage.scanTasks({ kind: `${namespace}.slack-incoming`, conversationId: root,
      order: "descending" }, 32, cursor, context);
    for (const task of page.items) {
      const saved = task.input as SlackThreadInput;
      const expected = missing.get(saved.key);
      if (!expected) continue;
      if (!sameSlackInput(saved, expected)) return false;
      missing.delete(saved.key);
    }
    cursor = page.next;
  } while (missing.size && cursor);
  return !missing.size;
}

export async function slackKeyAvailable(options: PostgresConnectionOptions, storeId: string, namespace: string,
  input: SlackThreadInput, replay: boolean) {
  if (!(await PostgresStorage.listStores(options, storeId)).includes(storeId)) return true;
  return PostgresStorage.readSnapshot({ ...options, storeId }, async storage => {
    const inbox = await readDocument(storage, `${namespace}.slack-inbox`);
    if (!inbox) return true;
    const tasks = inbox.tasks;
    if (!tasks || typeof tasks !== "object" || Array.isArray(tasks)) return false;
    return !Object.hasOwn(tasks, input.key) || (replay && await checkKeys(storage, namespace, [input]));
  });
}

// A successful receive can be a replay. Prove every buffered key, not just
// the final cursor. The Slack adapter also ignores an earlier edit/original
// when a later revision of that exact provider message was already stored.
export async function slackInboxTail(options: PostgresConnectionOptions, storeId: string, namespace: string,
  previous: SlackThreadInput, inputs: SlackThreadInput[]) {
  return PostgresStorage.readSnapshot({ ...options, storeId }, async storage => {
    const inbox = await readDocument(storage, `${namespace}.slack-inbox`);
    const threads = inbox?.threads as Record<string, TaskId> | undefined;
    const tasks = inbox?.tasks as Record<string, number> | undefined;
    const revisions = inbox?.revisions as Record<string, string> | undefined;
    const id = threads?.[threadKey(previous.team, previous.channel, previous.thread)];
    const task = id && await storage.task(id, context);
    const saved = task?.input as SlackThreadInput | undefined;
    const tail = [previous, ...inputs].find(item => item.key === saved?.key);
    if (task?.kind !== `${namespace}.slack-incoming` || task.conversationId !== root || !saved || !tail ||
        !sameSlackInput(saved, tail) || !tasks || !Object.hasOwn(tasks, tail.key)) {
      throw new Error("Missing Slack inbox cursor.");
    }
    const recorded: SlackThreadInput[] = [];
    for (const input of inputs) {
      if (Object.hasOwn(tasks, input.key)) {
        recorded.push(input);
        continue;
      }
      const original = `slack:${input.team}:${input.channel}:${input.editedMessageTs ?? input.timestamp}`;
      const revision = revisions?.[original];
      if (input.runtimeWake || input.key !== (input.editedMessageTs ? `${original}:edit:${input.timestamp}` : original) ||
          !revision || revision <= input.timestamp || !Object.hasOwn(tasks, `${original}:edit:${revision}`))
        throw new Error("Missing Slack inbox receipt.");
    }
    if (!await checkKeys(storage, namespace, recorded)) throw new Error("Changed Slack inbox receipt.");
    return tail;
  });
}

// Only report_progress writes are transparent. A request prefix alone is not
// evidence that the write came from a tool, or that the tool completed.
async function completedProgress(storage: Storage, item: SubmissionRecord, namespace: string) {
  if (item.type !== "write" || item.status !== "done") return false;
  const entry = (await storage.entry(item.entry, context))?.entry;
  if (entry?.conversationId !== root || entry.kind !== `${namespace}.background-reply` || !entry.byTaskId ||
      item.requestId !== `${namespace}.progress:${entry.byTaskId}` ||
      (entry.data as { key?: string } | undefined)?.key !== item.requestId) return false;
  const tool = await storage.task(entry.byTaskId, context);
  if (tool?.conversationId !== root || tool.kind !== ToolTask.definition.name || tool.abortRequested ||
      tool.state.status !== "terminal" || tool.state.outcome.status !== "completed") return false;
  const call = tool.input as ToolTaskInput;
  const result = tool.state.outcome.result as ToolTaskResult;
  if (call.kind === "nested") return result.kind === "nested" && call.call.name === "report_progress";
  if (result.kind !== "model") return false;
  const receipt = (await storage.entry(result.entryId, context))?.entry;
  const message = receipt?.model?.[0];
  return ToolResultEntry.is(receipt) && receipt.byTaskId === tool.id && message?.role === "toolResult" &&
    message.toolCallId === call.callId && message.toolName === "report_progress" && !message.isError;
}

// Follow only native wait_until receipts back to the exact Slack admission.
// The newest input may have failed; every earlier link must have answered.
async function latestInput(storage: Storage, latest: SubmissionRecord, input: SlackThreadInput, namespace: string) {
  let cursor;
  let newest: SubmissionRecord | undefined;
  do {
    const page = await storage.scanSubmissions({ conversationId: root, order: "descending" }, 32, cursor, context);
    if (!cursor && page.items[0]?.id !== latest.id) return;
    for (const item of page.items) {
      if (item.type === "write") {
        if (!await completedProgress(storage, item, namespace)) return;
        continue;
      }
      if (item.type !== "input" || !item.entry) return;
      const interrupted = !newest && item.status === "unanswered" && item.reason === "model_error";
      if (item.status !== "done" && !interrupted) return;
      if (item.status === "done") {
        if (!item.answer || item.answer <= item.entry) return;
        const answer = (await storage.entry(root, item.answer, context))?.entry;
        if (!AssistantEntry.is(answer) || answer.conversationId !== root || answer.model?.[0]?.role !== "assistant") return;
      } else if (item.answer !== undefined) return;
      newest ??= item;
      const entry = (await storage.entry(item.entry, context))?.entry;
      if (entry?.conversationId !== root) return;
      if (item.requestId === input.key) {
        const data = entry.data as { source?: string; actor?: string; slack?: { channel: string; thread: string; user: string } } | undefined;
        if (entry.kind !== `${namespace}.message` || data?.source !== "slack" ||
            data.actor !== (input.runtimeWake ? "runtime" : "user") || data.slack?.channel !== input.channel ||
            data.slack.thread !== input.thread || data.slack.user !== input.user) return;
        return newest;
      }
      const wake = entry.data as { taskId?: number; checkId?: number } | undefined;
      if (entry.kind !== `${namespace}.wait-until-wake` || !entry.byTaskId || wake?.taskId !== entry.byTaskId ||
          !wake.checkId || item.requestId !== `dispatch.wait-until:${wake.taskId}:${wake.checkId}`) return;
      const watcher = await storage.task(entry.byTaskId, context);
      if (watcher?.conversationId !== root || watcher.kind !== "dispatch.wait-wake" || watcher.abortRequested ||
          (watcher.input as { checkId?: number })?.checkId !== wake.checkId ||
          watcher.state.status !== "terminal" || watcher.state.outcome.status !== "completed") return;
      const result = watcher.state.outcome.result as { state?: string; submissionId?: number } | undefined;
      if (result?.state !== "woken" || result.submissionId !== item.id) return;
    }
    cursor = page.next;
  } while (cursor);
}

export async function slackReceipt(options: PostgresConnectionOptions, base: string, input: SlackThreadInput,
  namespace: string, nextKey?: string) {
  const stores = await PostgresStorage.listStores(options, base);
  const summaries = await PostgresStorage.readBatchSummary(options, stores);
  let found: SubmissionRecord | undefined;
  for (const [storeId, { tasks, submissions }] of summaries) {
    if (tasks.length) return { pending: true };
    if (!submissions.length) continue;
    const { base: owner, chat } = parseChatStoreId(storeId);
    const latest = chat && owner === base ? submissions.find(s => s.conversationId === root) : undefined;
    const receipt = await PostgresStorage.readSnapshot({ ...options, storeId }, async storage => {
      // Held input has no active task and may precede a completed display write.
      for (const status of ["queued", "placed"] as const) {
        if ((await storage.scanSubmissions({ status }, 1, undefined, context)).items.length) return;
      }
      if (!latest) return null;
      if (nextKey && await storage.submissionByRequest(root, nextKey, context)) return;
      return latestInput(storage, latest, input, namespace);
    });
    if (receipt === null) continue; // No root Slack conversation in this store.
    if (!receipt || found) return { pending: true };
    found = receipt;
  }
  if (!found) return { pending: true };
  return { pending: false, ...(found.status === "unanswered" && { interruption: found.id }) };
}
