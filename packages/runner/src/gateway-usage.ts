import type { Context } from "@earendil-works/chord/context";
import { createHash } from "node:crypto";
import {
  GenerationTask, LiveDoc, ProviderDoc, defineDoc, hook,
  type Agent, type ConversationId, type ToolExecutionApi, type Extension, type Tx,
} from "@earendil-works/pi-durable";

// Only private cloud transports opt in. No transcript,
// provider session, conversation ID or user-supplied request ID leaves the host.
const tracked = new WeakSet<object>();
const roles = new WeakMap<Extension, string>();
const invocations = new WeakMap<AbortSignal, string>();

export function enableGatewayUsage(models: object) {
  tracked.add(models);
}

const scope = defineDoc<{ work: string | null }>({
  kind: "dispatch.usage-owner", version: 1, scope: "conversation", history: "latest",
  fork: "initial", checkpointWhen: () => false, initial: () => ({ work: null }),
});

function reference(session: string | undefined, first: number | undefined) {
  if (!session || first === undefined) return;
  return createHash("sha256").update(JSON.stringify([session, first])).digest("hex");
}

/** The current native turn, including inherited ownership for delegated work. */
export async function usageWork(tx: Tx, conversation: ConversationId) {
  return (await tx.doc(scope, conversation)).work ?? reference((await tx.doc(ProviderDoc, conversation)).sessionId,
    (await tx.doc(LiveDoc, conversation)).run?.first);
}

/** Bind a new, single-assignment child while its creating transaction owns the parent. */
export async function inheritUsage(tx: Tx, agent: Agent, parent: ConversationId, child: ConversationId) {
  if (!agent.extensions.some(item => roles.has(item))) return;
  const work = await usageWork(tx, parent);
  if (work) (await tx.doc(scope, child)).work = work;
}

/** Bind a child conversation to an already-captured parent turn work reference (for background workflows). */
export async function assignUsageWork(tx: Tx, agent: Agent, child: ConversationId, work: string | undefined) {
  if (!work || !agent.extensions.some(item => roles.has(item))) return;
  (await tx.doc(scope, child)).work = work;
}

async function usageContext(api: Pick<ToolExecutionApi, "conversationId" | "snapshot">, context: Context, executor: string) {
  const session = await api.snapshot(ProviderDoc, api.conversationId, context);
  const live = await api.snapshot(LiveDoc, api.conversationId, context);
  const run = reference(session?.sessionId, live?.run?.first);
  const work = (await api.snapshot(scope, api.conversationId, context))?.work ?? run;
  return Buffer.from(JSON.stringify({ executor, work, run })).toString("base64url");
}

/** Read the calling tool's own conversation, including nested tool invocations. */
export async function toolUsageContext(api: ToolExecutionApi, context: Context) {
  try {
    const agent = await api.agent(context);
    for (const extension of agent.extensions) {
      const executor = roles.get(extension);
      if (executor) return await usageContext(api, context, executor);
    }
  } catch {
    if (!context.abortSignal?.aborted) console.warn("Dispatch tool usage context unavailable.");
  }
}

/** Keep the existing per-agent extension identity on upgrade and rollback. */
export function withGatewayUsage(extension: Extension, models: object | undefined, executor: string): Extension {
  if (!models || !tracked.has(models)) return extension;
  const capture = hook(GenerationTask, {
    async beforeRequest(_, api, context) {
      // Pi passes the invocation signal through to this exact provider call.
      // Concurrent conversations can share a model without sharing this context.
      const signal = context.abortSignal;
      if (!signal) return;
      try {
        invocations.set(signal, await usageContext(api, context, executor));
      } catch {
        if (!signal.aborted) console.warn("Dispatch usage context unavailable.");
      }
    },
  });
  const role = { ...extension, hooks: [...(extension.hooks ?? []), capture] };
  roles.set(role, executor);
  return role;
}

export function gatewayUsageHeader(signal?: AbortSignal) {
  return signal && invocations.get(signal);
}
