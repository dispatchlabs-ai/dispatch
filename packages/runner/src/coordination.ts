import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineDoc, defineTool, ROOT_CONVERSATION_ID, type ToolRegistration } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { privateConversation } from "./assignments.js";
import { callerChat } from "./chat-identity.js";
import type { ChatService } from "./chat.js";

// One agent index, independent of conversation stores. No transcript, model state or credentials.
function defineResources(namespace: string) {
  return defineDoc<{ members: Record<string, string[]> }>({
    kind: namespace + ".resource-owners", version: 1, scope: "session",
    initial: () => ({ members: {} }), checkpointWhen: () => false,
  });
}

const directories = new Map<string, ReturnType<typeof defineResources>>();
function resources(namespace: string) {
  let doc = directories.get(namespace);
  if (!doc) directories.set(namespace, doc = defineResources(namespace));
  return doc;
}

export async function leaveResources(service: ChatService, namespace: string, id: string) {
  const agent = id.split(":")[0];
  if (!service.agents.find(a => a.id === agent)?.coordinateFor) return;
  await service.host(agent).harness.commit(async tx => {
    const { members } = await tx.doc(resources(namespace));
    for (const [key, ids] of Object.entries(members)) {
      if (!ids.includes(id)) continue;
      if (ids.length === 1) delete members[key];
      else members[key] = ids.filter(value => value !== id);
    }
  }, context);
}

export function coordination(service: ChatService, namespace: string, agent: string, owner: string) {
  const directory = resources(namespace);
  const eligible = (id: string) => privateConversation(service, id, { agent, namespace, owner });
  const index = () => service.host(agent).harness;
  async function peers(from: string) {
    const state = await index().snapshot(directory, context);
    const ids = new Set(Object.entries(state?.members ?? {}).flatMap(([key, list]) =>
      key.startsWith(JSON.stringify(owner) + "/") && list.includes(from) ? list : []));
    ids.delete(from);
    if (!ids.size || !await eligible(from)) return [];
    const visible: string[] = [];
    for (const id of ids) if (await eligible(id)) visible.push(id);
    return visible;
  }
  const tool: ToolRegistration = defineTool({
    name: "coordinate_work",
    description: "Work independently in isolated checkouts. Join the canonical resource (e.g. repo/project or deploy/service) before changing shared state. Only the first member owns that change. Use the join result. Inspect after a handoff or just before applying a change if ownership could have changed. Never poll. Message an exact peer only for a dependency or changed result they need. Leave when finished or handing off. Membership grants no permissions.",
    parameters: Type.Object({ action: Type.Union([Type.Literal("join"), Type.Literal("leave"), Type.Literal("inspect")]),
      resource: Type.String({ minLength: 1, maxLength: 240 }) }),
    replay: "safe",
    async execute({ action, resource }, api, ctx) {
      if (api.conversationId !== ROOT_CONVERSATION_ID) throw new Error("Only top-level assignments can coordinate.");
      const from = await callerChat(namespace, agent, api, ctx);
      if (!await eligible(from)) throw new Error("A private owner assignment is required.");
      const name = resource.trim().toLowerCase();
      if (!name || name.length > 240) throw new Error("Expected a resource name.");
      const key = JSON.stringify(owner) + "/" + name;
      const ids = action === "inspect"
        ? [...((await index().snapshot(directory, ctx))?.members[key] ?? [])]
        : await index().commit(async tx => {
          const { members } = await tx.doc(directory);
          const list = members[key] ?? [];
          if (action === "join" && !list.includes(from)) members[key] = [...list, from];
          if (action === "leave" && list.includes(from)) {
            if (list.length === 1) delete members[key];
            else members[key] = list.filter(id => id !== from);
          }
          return [...(members[key] ?? [])];
        }, ctx);
      const result = { resource: name, self: from, owner: ids[0] ?? null, members: ids };
      return { output: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  });
  return { tool, peers };
}
