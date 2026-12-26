import { Type } from "typebox";
import type { Context } from "@earendil-works/chord/context";
import { GenerationTask, LiveDoc, defineDoc, defineExtension, defineTool, hook, wrapSection, type ToolExecutionApi, type ToolRegistration, type Wrap } from "@earendil-works/pi-durable";
import type { LoadedAgent } from "./definition.js";

type BatchNote = { completed: number; summary: string; at: number };

/** Report a long tool's verified receipts in its own conversation. Counts increase within each named phase. */
export async function batchProgress(api: ToolExecutionApi, context: Context, phase: string) {
  if (!(await api.agent(context)).callable.some(tool => tool.name === "report_progress")) return async () => {};
  let slot = 0;
  const key = () => `progress:${encodeURIComponent(phase)}:${slot}`;
  let saved = await api.memo<BatchNote>(key(), context);
  let last: BatchNote | undefined;
  let pending = Promise.resolve();
  return (completed: number, summary: string, milestone = false): Promise<void> => {
    const at = api.now();
    // Parallel receipts arrive while the preceding note is being committed.
    pending = pending.then(async () => {
      if (last && completed <= last.completed) return;
      if (saved ? completed < saved.completed : last && !milestone && at - last.at < 45_000) return;
      // Reuse the original count and wording if recovery collects receipts in a different order.
      const note = saved ?? await api.memo(key(), { completed, summary, at }, context);
      const result = await api.executeTool("report_progress", { summary: note.summary }, context, { key: key(), progress: false });
      if (result.isError) api.diagnostic({ severity: "warn", message: result.diagnostics[0]?.message ?? "Could not post the progress note." });
      last = note;
      slot++;
      saved = await api.memo<BatchNote>(key(), context);
    });
    return pending;
  };
}

export function createProgress(namespace: string, hostEnabled = true, intervalMs?: number) {
  if (typeof hostEnabled !== "boolean") throw new Error("progressNotes must be a boolean.");
  if (intervalMs !== undefined && (!Number.isSafeInteger(intervalMs) || intervalMs <= 0)) throw new Error("Invalid progress interval.");
  const enabled = (agent: LoadedAgent) => hostEnabled && agent.progressNotes !== false;
  const muted: Wrap[] = [
    wrapSection("public-progress", section => ({ ...section, render: () => undefined })),
    { kind: "tool", tool: "report_progress", wrap: (tool: ToolRegistration): ToolRegistration => ({
      ...tool, callers: [], execute: async () => ({ output: [{ type: "text", text: "Progress notes are off." }] }),
    }) },
  ];
  const Progress = defineDoc<{
    summary: string; sequence: number; at?: number; input?: number;
    cadence?: { input: number; elapsed: number; notes: string[]; pending?: string };
  }>({
    kind: `${namespace}.progress`, version: 1, scope: "conversation", history: "latest", fork: "initial",
    checkpointWhen: () => false,
    initial: () => ({ summary: "", sequence: 0 }),
  });

  // Pi folds system updates into the leading prompt for some models, which discards
  // their cached prefix. Remind at the end of one request instead.
  const reminder = hook(GenerationTask, {
    async beforeRequest({ messages }, api, context) {
      if (!intervalMs) return;
      const cadence = (await api.snapshot(Progress, api.conversationId, context))?.cadence;
      if (!cadence || cadence.elapsed < intervalMs || cadence.pending || cadence.notes.length) return;
      if (cadence.input !== (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.inputs.at(-1)) return;
      return { messages: [...messages, { role: "user", timestamp: api.now(),
        content: "Automatic reminder: a brief progress update is due now if you are still working and permitted to post." }] };
    },
  });

  const ProgressTools = defineExtension({
    name: `${namespace}.progress`,
    wraps: hostEnabled ? [] : muted,
    hooks: hostEnabled ? [reminder] : [],
    sections: [{
      key: "public-progress",
      // Keep this static so the cached prompt prefix survives between requests.
      render() {
        if (intervalMs) {
          return `Share useful findings and significant next steps immediately with report_progress in the original thread. Its summary posts as written. During active work, after about ${intervalMs / 60_000} minutes without news, briefly explain what you are checking and what remains uncertain. Before a long operation, include a distinct factual checkpoint suitable to post if work continues that long. For longer operations, supply a list of distinct checkpoints, one per interval. Use only facts already established that will still be relevant. No tool lists, predictions or repeated status. Stay quiet during waits, holds and silence. Respect posting restrictions. Keep questions, discussion, approvals and results in ordinary replies without delay.`;
        }
        return "During sustained work, use report_progress for short status updates. Clients may show these in a live status or save them in the conversation. Put findings the reader needs to keep in ordinary reply text. Use status updates to say what you are checking next. Aim for an update every 30–60 seconds when there is new evidence, and surface a blocker promptly. Before a long tool call, share what you are about to check if that would help the reader. Group delegated results into a single update. Skip repeated commentary and routine heartbeats. Quick requests can go straight to the answer.";
      },
    }],
    tools: [defineTool({
      name: "report_progress",
      description: "Record a short status update using facts appropriate for everyone in this conversation. Clients may save it in the conversation. Deliver lasting results in ordinary reply text.",
      parameters: Type.Object({ summary: Type.String({ minLength: 1 }), ...(intervalMs ? {
        checkpoint: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Array(Type.String({ minLength: 1 }))],
          { description: "Distinct public follow-ups for sustained work, one per interval. No predictions or tool names." })),
      } : {}) }),
      replay: "safe",
      async execute({ summary, checkpoint }, api, context) {
        const text = summary.trim();
        if (!text) throw new Error("A progress note needs text.");
        const conversation = await api.conversation(api.conversationId, context);
        if (!conversation) throw new Error("Progress conversation is unavailable.");
        const requestId = `${namespace}.progress:${api.taskId}`;
        await api.commit(async tx => {
          const state = await tx.doc(Progress, api.conversationId);
          const input = (await tx.doc(LiveDoc, api.conversationId)).run?.inputs.at(-1);
          if ((state.input === input && state.summary === text) || await tx.submissionByRequest(api.conversationId, requestId)) return;
          const at = api.now();
          await conversation.admit(tx, { type: "write", requestId,
            entry: { kind: `${namespace}.background-reply`, data: { text, at, key: requestId, ...(intervalMs && input !== undefined ? { progressInput: input } : {}) } },
          });
          if (input === undefined) delete state.input;
          else state.input = input;
          if (intervalMs && input !== undefined) {
            const notes = new Set<string>();
            for (const value of Array.isArray(checkpoint) ? checkpoint : [checkpoint]) {
              if (typeof value === "string" && value.trim() && value.trim() !== text) notes.add(value.trim());
            }
            state.cadence = { input, elapsed: 0, notes: [...notes], pending: requestId };
          }
          state.summary = text;
          state.sequence++;
          state.at = at;
        }, context);
        return { output: [{ type: "text", text: "Progress recorded." }] };
      },
    })],
  });

  // A saved worker keeps its role's selection when host settings or its definition change.
  const forAgent = (agent: LoadedAgent) => defineExtension({
    ...ProgressTools, name: `${ProgressTools.name}.${agent.id}`, wraps: enabled(agent) ? [] : muted,
    hooks: enabled(agent) ? ProgressTools.hooks : [],
  });
  return { Progress, ProgressTools, forAgent, enabled };
}
