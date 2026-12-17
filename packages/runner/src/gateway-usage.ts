import { createHash } from "node:crypto";
import {
  GenerationTask, LiveDoc, ProviderDoc, defineDoc, hook,
  type Agent, type ConversationId, type Extension, type Tx,
} from "@earendil-works/pi-durable";

// Only the cloud worker's private loopback transport opts in. No transcript,
// provider session, conversation ID or user-supplied request ID leaves the host.
const tracked = new WeakSet<object>();
const roles = new WeakSet<Extension>();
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

/** Bind a new, single-assignment child while its creating transaction owns the parent. */
export async function inheritUsage(tx: Tx, agent: Agent, parent: ConversationId, child: ConversationId) {
  if (!agent.extensions.some(item => roles.has(item))) return;
  const inherited = (await tx.doc(scope, parent)).work;
  const work = inherited ?? reference((await tx.doc(ProviderDoc, parent)).sessionId,
    (await tx.doc(LiveDoc, parent)).run?.first);
  if (work) (await tx.doc(scope, child)).work = work;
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
        const session = await api.snapshot(ProviderDoc, api.conversationId, context);
        const live = await api.snapshot(LiveDoc, api.conversationId, context);
        const run = reference(session?.sessionId, live?.run?.first);
        const work = (await api.snapshot(scope, api.conversationId, context))?.work ?? run;
        invocations.set(signal, Buffer.from(JSON.stringify({ executor, work, run })).toString("base64url"));
      } catch {
        if (!signal.aborted) console.warn("Dispatch usage context unavailable.");
      }
    },
  });
  const role = { ...extension, hooks: [...(extension.hooks ?? []), capture] };
  roles.add(role);
  return role;
}

export function gatewayUsageHeader(signal?: AbortSignal) {
  return signal && invocations.get(signal);
}
