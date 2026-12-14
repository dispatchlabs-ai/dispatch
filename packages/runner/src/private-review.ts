import type { Context } from "@earendil-works/chord/context";
import { defineDoc, LiveDoc, type ConversationId, type Cursor, type Extension, type ToolExecutionApi, type ToolRegistration, type Tx } from "@earendil-works/pi-durable";
import { chatIdentity } from "./chat-identity.js";
import type { ReminderCall } from "./mcp.js";

export type PrivateReviewHost = {
  namespace: string; agent: string; preview: boolean;
  enrolled(owner: string): boolean;
  profile(owner: string): Promise<string | undefined>;
  call(name: string): ReminderCall;
  tools(selection: Record<string, string[]>): ToolRegistration[];
};

export function privateMonitor(id: string, review: string[], destination: string | undefined, bindMonitor: (host: PrivateReviewHost) => Extension) {
  return { name: "monitor:" + id, monitorConnections: { review, destination }, bindMonitor };
}

export async function authorizePrivateReview(host: Pick<PrivateReviewHost, "namespace" | "enrolled">,
  owner: string, tx: Tx, conversation: ConversationId) {
  if (!host.enrolled(owner)) throw new Error("Open the enrolled owner's private chat.");
  await authorizePrivateInput(tx, conversation, owner, host.namespace, true);
}

/** Operator-verified authors of retained Messages entries written before enrollment.
 * Scoped to one store, namespace and conversation. Never authenticates a new input. */
export function historicalMessageAuthors(namespace = "dispatch") {
  return defineDoc<Record<string, { userId: string; messageGuid: string }>>({
    kind: namespace + ".historical-message-authors", version: 1, scope: "conversation", history: "latest", fork: "initial",
    checkpointWhen: () => false, initial: () => ({}),
  });
}

export async function historicalMessageAuthor(tx: Tx, id: ConversationId, namespace: string,
  entry: { id: number; data?: unknown }) {
  const data = entry.data as { source?: string; actor?: string; group?: boolean; userId?: string; messageGuid?: string } | undefined;
  if (data?.actor !== "user" || data.source !== "imsg" || data.group !== false || data.userId !== undefined || !data.messageGuid) return;
  const author = (await tx.doc(historicalMessageAuthors(namespace), id))[entry.id];
  if (author?.messageGuid === data.messageGuid) return author.userId;
}

/** Require an authenticated input from this user in their private conversation. */
export function requirePrivateUser(user: string, api: Pick<ToolExecutionApi, "conversationId" | "commit">,
  context: Context, namespace = "dispatch") {
  return api.commit(tx => authorizePrivateInput(tx, api.conversationId, user, namespace), context);
}

/** Also accepts private delegates, schedules and admitted private assignments acting for this owner. */
export function requirePrivateAuthority(owner: string, api: Pick<ToolExecutionApi, "conversationId" | "commit">,
  context: Context, namespace = "dispatch") {
  return api.commit(tx => authorizePrivateInput(tx, api.conversationId, owner, namespace, true), context);
}

export async function authorizePrivateInput(tx: Tx, conversation: ConversationId, owner: string, namespace: string, allowAgent = false) {
  if (!owner || (await tx.conversation(conversation))?.owner)
    throw new Error("Open the enrolled owner's private chat.");
  const chatMeta = await tx.doc(chatIdentity(namespace));
  if (chatMeta.ownerUserId && chatMeta.ownerUserId !== owner)
    throw new Error("Open the enrolled owner's private chat.");
  const inputs = (await tx.doc(LiveDoc, conversation)).run?.inputs ?? [];
  const current = new Set((await Promise.all(inputs.map(input => tx.submission(input)))).map(input => input?.entry));
  const authorized = new Set<number>();
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries({ conversationId: conversation, order: "descending" }, 100, cursor);
    for (const entry of page.items) {
      const data = entry.data as { actor?: string; userId?: string; delegateId?: string; scheduledFor?: string; delegatedFor?: string; audience?: string[]; source?: string; group?: boolean; slack?: { channel?: string } } | undefined;
      if (allowAgent && entry.kind === namespace + ".instance-message" && current.has(entry.id)) {
        const assignment = entry.data as { status?: string; reply?: boolean; assignedFor?: string; from?: string; to?: string } | undefined;
        if (assignment?.assignedFor !== owner || assignment.to !== chatMeta.id ||
            chatMeta.visibility !== "private" || chatMeta.ownerUserId !== owner) continue;
        const received = assignment.status === "received" && chatMeta.source === "agent" &&
          assignment.from && assignment.from === chatMeta.origin?.assignedBy;
        // Only the return of an admitted private task carries its original scope.
        const returned = assignment.reply && assignment.status === "answered";
        if (received || returned) authorized.add(entry.id);
        continue;
      }
      if (entry.kind !== namespace + ".message") continue;
      if (data?.source === "schedule" && data.scheduledFor) {
        if (data.actor !== "runtime" || data.scheduledFor !== owner || data.group || data.audience?.length)
          throw new Error("Open the enrolled owner's private chat.");
        if (allowAgent && current.has(entry.id)) authorized.add(entry.id);
        continue;
      }
      if (data?.source === "delegate") {
        if (!allowAgent || data.actor !== "agent" || !data.delegateId || data.delegatedFor !== owner || data.group || data.audience?.length)
          throw new Error("Open the enrolled owner's private chat.");
        if (current.has(entry.id)) authorized.add(entry.id);
        continue;
      }
      if (data?.actor !== "user") continue;
      const direct = ["cli", "terminal", "web", "imsg"].includes(data.source ?? "")
        || data.source === "slack" && data.slack?.channel?.startsWith("D");
      const user = data.userId ?? (!current.has(entry.id) ? await historicalMessageAuthor(tx, conversation, namespace, entry) : undefined);
      if (!direct || data.group || user !== owner || data.audience?.some(member => member !== owner))
        throw new Error("Open the enrolled owner's private chat.");
      if (current.has(entry.id)) authorized.add(entry.id);
    }
    cursor = page.next;
  } while (cursor);
  if (!authorized.size || authorized.size !== current.size) throw new Error("The enrolled owner must request this in private.");
}
