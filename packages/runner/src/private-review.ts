import type { Context } from "@earendil-works/chord/context";
import { LiveDoc, type ConversationId, type Cursor, type Extension, type ToolExecutionApi, type ToolRegistration, type Tx } from "@earendil-works/pi-durable";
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

/** Require an authenticated input from this user in their private conversation. */
export function requirePrivateUser(user: string, api: Pick<ToolExecutionApi, "conversationId" | "commit">,
  context: Context, namespace = "dispatch") {
  return api.commit(tx => authorizePrivateInput(tx, api.conversationId, user, namespace), context);
}

/** Also accepts a private input from a credentialed delegate enrolled by the owner for this agent. */
export function requirePrivateAuthority(owner: string, api: Pick<ToolExecutionApi, "conversationId" | "commit">,
  context: Context, namespace = "dispatch") {
  return api.commit(tx => authorizePrivateInput(tx, api.conversationId, owner, namespace, true), context);
}

async function authorizePrivateInput(tx: Tx, conversation: ConversationId, owner: string, namespace: string, allowDelegate = false) {
  if (!owner || (await tx.conversation(conversation))?.owner)
    throw new Error("Open the enrolled owner's private chat.");
  const inputs = (await tx.doc(LiveDoc, conversation)).run?.inputs ?? [];
  const current = new Set((await Promise.all(inputs.map(input => tx.submission(input)))).map(input => input?.entry));
  const authorized = new Set<number>();
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries({ conversationId: conversation, order: "descending" }, 100, cursor);
    for (const entry of page.items) {
      const data = entry.data as { actor?: string; userId?: string; delegateId?: string; delegatedFor?: string; audience?: string[]; source?: string; group?: boolean; slack?: { channel?: string } } | undefined;
      if (entry.kind !== namespace + ".message") continue;
      if (data?.source === "delegate") {
        if (!allowDelegate || data.actor !== "agent" || !data.delegateId || data.delegatedFor !== owner || data.group || data.audience?.length)
          throw new Error("Open the enrolled owner's private chat.");
        if (current.has(entry.id)) authorized.add(entry.id);
        continue;
      }
      if (data?.actor !== "user") continue;
      const direct = ["cli", "terminal", "web", "imsg"].includes(data.source ?? "")
        || data.source === "slack" && data.slack?.channel?.startsWith("D");
      if (!direct || data.group || data.userId !== owner || data.audience?.some(member => member !== owner))
        throw new Error("Open the enrolled owner's private chat.");
      if (current.has(entry.id)) authorized.add(entry.id);
    }
    cursor = page.next;
  } while (cursor);
  if (!authorized.size || authorized.size !== current.size) throw new Error("The enrolled owner must request this in private.");
}
