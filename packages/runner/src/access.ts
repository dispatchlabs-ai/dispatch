import type { Context } from "@earendil-works/chord/context";
import { LiveDoc, ROOT_CONVERSATION_ID, ToolTask, hook, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { chatIdentity } from "./chat-identity.js";

/** All inputs to this turn must be from one person in the originating private conversation. */
export function privateSender(api: Pick<ToolExecutionApi, "conversationId" | "commit">, context: Context, namespace = "dispatch") {
  return api.commit(async tx => {
    if (api.conversationId !== ROOT_CONVERSATION_ID) return;
    const chat = await tx.doc(chatIdentity(namespace));
    const inputs = (await tx.doc(LiveDoc, api.conversationId)).run?.inputs;
    if (chat.visibility !== "private" || !chat.id || !inputs?.length) return;
    let sender: string | undefined;
    const origin = chat.origin?.slack as { teamId?: string; channelId?: string; threadTs?: string } | undefined;
    for (const input of inputs) {
      const id = (await tx.submission(input))?.entry;
      const entry = id && await tx.entry(id);
      if (!entry || entry.kind !== namespace + ".message") return;
      const data = entry.data as { actor?: string; source?: string; group?: boolean; audience?: unknown[]; userId?: string;
        slack?: { user?: string; channel?: string; thread?: string } } | undefined;
      if (data?.actor !== "user" || data.source !== chat.source || data.group || data.audience?.length) return;
      if (chat.source === "cli" && !chat.origin && chat.ownerUserId) {
        if (data.userId && data.userId !== chat.ownerUserId) return;
        sender = chat.ownerUserId;
        continue;
      }
      const dm = data.slack;
      if (chat.source !== "slack" || !origin?.teamId || !dm?.channel?.startsWith("D") ||
          dm.channel !== origin.channelId || !dm.thread || dm.thread !== origin.threadTs ||
          !dm.user || (sender && sender !== dm.user)) return;
      sender = dm.user;
    }
    if (sender) return { chatId: chat.id, source: chat.source, sender, teamId: origin?.teamId };
  }, context);
}

/** Restrict owned conversations to an explicit allowlist, including nested tool calls. */
export function childToolPolicy(options: { allow: readonly string[]; denyPrefixes?: readonly string[] }) {
  const allowed = new Set(options.allow);
  return hook(ToolTask, {
    beforeTool(call, api) {
      if (options.denyPrefixes?.some(name => call.name.startsWith(name))) return { block: "This tool is disabled for this role." };
      if (api.conversationId !== ROOT_CONVERSATION_ID && !allowed.has(call.name))
        return { block: "This tool is reserved for the coordinator. Return your findings to it." };
    },
  });
}
