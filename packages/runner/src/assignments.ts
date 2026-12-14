import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ConversationId, Cursor } from "@earendil-works/pi-durable";
import type { ChatService } from "./chat.js";
import { historicalMessageAuthor } from "./private-review.js";

type Host = Pick<ChatService, "resolve" | "submit" | "create" | "receipt" | "snapshot">;
type Destination = { agent: string; owner: string; namespace?: string };
const missing = (error: unknown) => /^(chat not found|no such chat|unknown (chat|conversation|submission)|missing chat)\.?$/i.test(String((error as Error)?.message));

/** Only an owned local conversation can receive automated private work. Check old stores as well as current metadata. */
export async function privateConversation(service: Host, id: string, { agent, owner, namespace = "dispatch" }: Destination, fresh = false) {
  const { chat, host } = await service.resolve(id);
  if (chat.agent !== agent || chat.ownerUserId && chat.ownerUserId !== owner || chat.visibility === "shared" ||
      chat.participants?.some(member => member !== owner)) throw new Error("Expected a private owner conversation.");
  const assigned = chat.source === "agent" && chat.visibility === "private" && chat.ownerUserId === owner
    && typeof chat.origin?.assignedBy === "string";
  if (!assigned && (chat.origin && Object.keys(chat.origin).some(key => !["schedule", "scheduledAt"].includes(key)) ||
      chat.source && !["web", "cli", "terminal", "schedule"].includes(chat.source))) return false;
  return host.harness.commit(async tx => {
    if ((await tx.conversation(chat.conversationId as ConversationId))?.owner) throw new Error("Expected a top-level conversation.");
    let cursor: Cursor | undefined;
    let seen = false;
    do {
      const page = await tx.scanEntries({ conversationId: chat.conversationId as ConversationId, order: "descending" }, 100, cursor);
      for (const entry of page.items) {
        if (assigned && entry.kind === namespace + ".instance-message") {
          const data = entry.data as { status?: string; assignedFor?: string; from?: string; to?: string };
          if (data?.status === "received") {
            if (data.assignedFor !== owner || data.from !== chat.origin?.assignedBy || data.to !== chat.id) return false;
            seen = true;
          }
        }
        if (entry.kind !== namespace + ".message") continue;
        const data = entry.data as { source?: string; actor?: string; audience?: string[]; group?: boolean;
          slack?: { channel?: string }; userId?: string; scheduledFor?: string; delegatedFor?: string };
        if (data.actor !== "user" && data.source !== "delegate" && data.source !== "schedule") continue;
        const scheduled = data.actor === "runtime" && data.source === "schedule";
        const author = scheduled ? data.scheduledFor : data.source === "delegate" ? data.delegatedFor :
          data.userId ?? await historicalMessageAuthor(tx, chat.conversationId as ConversationId, namespace, entry);
        if (data.source === "slack" && !data.slack?.channel?.startsWith("D") || author !== owner || data.group || data.audience?.some(id => id !== owner))
          throw new Error("The assignment conversation is not private to the owner.");
        if (!["web", "cli", "terminal", "schedule", "delegate"].includes(data.source ?? "")) return false;
        seen = true;
      }
      cursor = page.next;
    } while (cursor);
    return seen || fresh;
  }, context);
}

export async function assignmentConversation(service: Host, options: Destination & { key: string; title: string; origin?: string }) {
  if (!options.owner || !options.key) throw new Error("A private owner and stable key are required.");
  if (options.origin) {
    try { if (await privateConversation(service, options.origin, options)) return options.origin; }
    catch (error) { if (!missing(error)) throw error; }
  }
  const chat = await service.create(options.agent, "web", options.key, options.title, undefined,
    { visibility: "private", ownerUserId: options.owner });
  if (chat.source !== "web" || !await privateConversation(service, chat.id, options, true))
    throw new Error("Expected a private assignment chat without a channel.");
  return chat.id;
}

/** Host-only admission. Use the same enrolled runtime authority as an owner schedule, never human authorship. */
export async function submitAssignment(service: Host, options: Destination & { chat: string; text: string; requestId: string }) {
  const { chat, owner, text, requestId } = options;
  if (!owner || !await privateConversation(service, chat, options, true))
    throw new Error("Private work cannot enter a channel conversation.");
  const result = await service.submit(chat, text, requestId, "followUp", "schedule", [],
    { channel: "schedule", handle: owner, scope: "assignment" });
  if (!Number.isSafeInteger(result.submissionId) || result.submissionId <= 0) throw new Error("Missing native submission.");
  return result;
}

export type AssignmentReceipt = {
  chat?: string; submission?: number; attempt?: number; active: boolean; failed?: boolean; retryAt?: number;
  outcome?: "verified" | "waiting" | "failed" | "cancelled";
};

export const busy = (snapshot: Pick<Awaited<ReturnType<Host["snapshot"]>>, "running" | "queued" | "retry">) =>
  snapshot.running || snapshot.queued > 0 || Boolean(snapshot.retry);

/** Native settlement is evidence of a response. Only the consumer can verify its intended effect. */
export async function reconcileAssignments<T extends AssignmentReceipt>(service: Host, records: Map<string, T>,
  options: { available: Set<string>; verify(id: string, receipt: T): Promise<NonNullable<T["outcome"]>>;
    retryDelay(attempt: number): number; onError(id: string, error: unknown): void }) {
  let running = 0;
  for (const [id, prior] of records) {
    if (prior.active && prior.chat && prior.submission) {
      let readReceipt = false;
      try {
        if (busy(await service.snapshot(prior.chat))) { running++; continue; }
        const receipt = await service.receipt(prior.chat, prior.submission);
        readReceipt = true;
        if (receipt.status === "queued" || receipt.status === "placed") { running++; continue; }
        const outcome = receipt.status === "done" ? await options.verify(id, prior)
          : receipt.status === "unanswered" && receipt.reason === "aborted" ? "cancelled" : "failed";
        prior.outcome = outcome;
        prior.active = false;
        prior.failed = outcome === "failed";
        if (prior.failed) prior.retryAt = Date.now() + options.retryDelay(prior.attempt ?? 0);
      } catch (error) {
        if (!readReceipt && missing(error)) records.delete(id);
        else { running++; options.onError(id, error); }
      }
    }
    if (!options.available.has(id) && !prior.active) records.delete(id);
  }
  return running;
}
