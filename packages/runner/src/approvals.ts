import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import {
  defineDoc, defineExtension, defineSignal, GenerationTask, hook, InboxDoc, LiveDoc, ROOT_CONVERSATION_ID, ToolTask, type InboxItem, type InboxState,
  type Cursor, type EntryRecord, type Extension, type Harness, type JsonObject, type Storage, type SubmissionId, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import { chatIdentity } from "./chat-identity.js";
import type { LoadedAgent } from "./definition.js";
import { createReplies, replyDestination, type ReplyDestination, type ReplySink } from "./replies.js";
import { workflowPosition, workflowState } from "./workflow-state.js";

/** `"none"` runs the call at once. Otherwise one of these people must approve it first. */
export type ApprovalRule = "none" | {
  /** Enrolled user IDs, or channel identities such as `slack:U0123ABCD`. */
  from: string[];
  /** The question to put to them. Defaults to the tool's name and arguments. */
  ask?: string;
};
export type ApprovalCall = {
  /** Set when a workflow step makes the call. */
  workflow?: string; step?: string;
  /** Whether a check in this workflow run passed exactly this version of the work. Name a step to require that check. */
  passed(version: unknown, step?: string): boolean;
};
export type ApprovalPolicy = ApprovalRule | ((args: Record<string, any>, call: ApprovalCall) => ApprovalRule);

type Pending = {
  number: number; task: number; key: string; conversation: number; agent: string; ask: string; from: string[]; asked: number;
};
/** `message` is the submission that carried the reply. */
type Decision = { number: number; agent: string; ask: string; approved: boolean; by: string; at: number; message: number };
export type ApprovalState = { last: number; seen: number; pending: Record<string, Pending>; decisions: Decision[] };

const Approval = defineSignal({
  name: "dispatch.approval", version: 1,
  schema: Type.Object({ approved: Type.Boolean(), by: Type.String() }),
});

const validRule = (rule: unknown): rule is ApprovalRule => rule === "none" || !!rule && typeof rule === "object"
  && Array.isArray((rule as { from?: unknown }).from) && (rule as { from: unknown[] }).from.length > 0
  && (rule as { from: unknown[] }).from.every(id => typeof id === "string" && !!id.trim())
  && ["string", "undefined"].includes(typeof (rule as { ask?: unknown }).ask);

export function validateApprovals(approvals: unknown): void {
  if (approvals === undefined) return;
  if (!approvals || typeof approvals !== "object" || Array.isArray(approvals)
    || Object.values(approvals).some(policy => typeof policy !== "function" && !validRule(policy)))
    throw new Error('approvals must map tool names to "none", { from: [people] } or a function returning one of these.');
}

/** A misspelled tool name would leave the real tool unguarded. */
export function requireApprovalTools(agent: LoadedAgent, extensions: readonly Extension[]): void {
  const names = new Set(extensions.flatMap(extension => extension.tools?.map(tool => tool.name) ?? []));
  const absent = (agent.optionalMcp ?? []).filter(server => !extensions.some(extension => extension.name === `mcp:${server}`));
  for (const name of Object.keys(agent.approvals ?? {})) {
    if (!names.has(name) && !absent.some(server => name.startsWith(`${mcpNamespace(server)}__`)))
      throw new Error(`${agent.id} sets an approval rule for ${name}, but has no tool with that name.`);
  }
}

export function agentsWithApprovals(agent: LoadedAgent, found = new Map<string, Record<string, ApprovalPolicy>>()) {
  if (agent.approvals && Object.keys(agent.approvals).length) found.set(agent.id, agent.approvals);
  for (const child of [...(agent.delegateAgents ?? []), ...(agent.handoffAgent ? [agent.handoffAgent] : [])]) agentsWithApprovals(child, found);
  return found;
}

const states = new Map<string, ReturnType<typeof defineState>>();
function defineState(namespace: string) {
  return defineDoc<ApprovalState>({
    kind: `${namespace}.approvals`, version: 1, scope: "session", checkpointWhen: () => false,
    initial: () => ({ last: 0, seen: 0, pending: {}, decisions: [] }),
  });
}
/** Questions this chat is waiting on, and the latest answers. */
export function approvalState(namespace: string) {
  let state = states.get(namespace);
  if (!state) states.set(namespace, state = defineState(namespace));
  return state;
}

/** The approvals these messages gave, when they did nothing else. */
export function onlyDecisions(state: Readonly<ApprovalState> | undefined, inputs: readonly number[]) {
  const made = inputs.map(input => state?.decisions.find(item => item.message === input));
  return made.length && made.every(item => item !== undefined) ? made : undefined;
}

/** The whole message must be the decision. Anything else is conversation. */
function decision(text: string) {
  const match = /^(?:<@[UW][A-Z0-9]+>\s*)*(approved?|hold)(?:\s+#?(\d+))?[.!]?$/i.exec(text.trim());
  return match && { approved: match[1].toLowerCase() !== "hold", number: match[2] ? Number(match[2]) : undefined };
}

type Message = { actor?: string; source?: string; text?: string; userId?: string;
  slack?: { user?: string }; googleChat?: { user?: string }; teams?: { user?: string } };

/** Identities come from the host's authenticated adapters, never from message text. */
function sender(data: Message) {
  return [data.userId, data.source === "slack" && data.slack?.user && `slack:${data.slack.user}`,
    data.source === "google-chat" && data.googleChat?.user && `google-chat:${data.googleChat.user}`,
    data.source === "teams" && data.teams?.user && `teams:${data.teams.user}`].filter(id => typeof id === "string");
}

const people = (from: readonly string[], destination?: ReplyDestination) => from.map(id =>
  destination?.transport === "slack" && id.startsWith("slack:") ? `<@${id.slice(6)}>` : id).join(" or ");

/** Park guarded tool calls until the named person replies in the chat.
 * Dispatch reads that reply itself, so no model can give or invent an approval. */
export function createApprovals(options: {
  namespace: string; policies: ReadonlyMap<string, Record<string, ApprovalPolicy>>; sink?: ReplySink;
  /** The definition a conversation runs, from its stored configuration. */
  agentOf(extensions: readonly Extension[]): string | undefined;
  harness(): Harness; storage(): Pick<Storage, "scanSubmissions">;
}) {
  const { namespace, policies, sink } = options;
  const Approvals = approvalState(namespace);
  const { publishReply } = createReplies(namespace);

  async function dropEnded(tx: Tx, state: ApprovalState) {
    for (const [id, item] of Object.entries(state.pending)) {
      const task = await tx.task(item.task as TaskId);
      if (!task || task.abortRequested || task.state.status === "terminal") delete state.pending[id];
    }
  }

  async function ask(id: string, call: Omit<Pending, "number" | "asked" | "ask"> & { ask?: string; tool: string; args: JsonObject }, context: Context) {
    const { tool, args, ask: question, ...request } = call;
    return options.harness().commit(async tx => {
      const state = await tx.doc(Approvals);
      if (state.pending[id]) return;
      const chat = await tx.doc(chatIdentity(namespace));
      if (!chat.id || chat.source === "schedule") return "Nobody can approve this call here. It needs a chat where the approver can reply.";
      await dropEnded(tx, state);
      const destination = await replyDestination(tx, ROOT_CONVERSATION_ID, namespace);
      const number = state.last + 1;
      const suffix = Object.keys(state.pending).length ? ` ${number}` : "";
      const ask = question?.trim() || `Run ${tool}?\n\n\`\`\`json\n${JSON.stringify(args, null, 2)}\n\`\`\``;
      const asked = await publishReply(tx, ROOT_CONVERSATION_ID, call.agent,
        `${ask}\n\n${people(call.from, destination)}: reply \`approve${suffix}\` or \`hold${suffix}\`.`, `approval:${number}`, sink, destination);
      state.last = number;
      state.pending[id] = { ...request, number, ask, asked };
    }, context);
  }

  /** Match replies to open questions. Every message counts once, and only for questions asked before it. */
  async function settle(context: Context) {
    const harness = options.harness();
    const saved = await harness.snapshot(Approvals, context);
    const open = Object.values(saved?.pending ?? {});
    if (!saved || !open.length) return;
    const after = Math.max(saved.seen, Math.min(...open.map(item => item.asked)));
    const inputs: SubmissionId[] = [];
    let cursor: Cursor | undefined;
    do {
      const page = await options.storage().scanSubmissions({ conversationId: ROOT_CONVERSATION_ID, order: "descending" }, 50, cursor, context);
      const fresh = page.items.filter(item => item.id > after);
      inputs.push(...fresh.filter(item => item.type === "input").map(item => item.id));
      cursor = fresh.length === page.items.length ? page.next : undefined;
    } while (cursor);
    if (!inputs.length) return;
    await harness.commit(async tx => {
      const state = await tx.doc(Approvals);
      const inbox = await tx.doc(InboxDoc, ROOT_CONVERSATION_ID);
      await dropEnded(tx, state);
      const answers: { item: Pending; approved: boolean; by: string }[] = [];
      const answer = (key: string, approved: boolean, by: string) => {
        answers.push({ item: { ...state.pending[key] }, approved, by });
        delete state.pending[key];
      };
      for (const id of inputs.reverse()) {
        if (id <= state.seen) continue;
        state.seen = id;
        const message = await readMessage(tx, inbox, id);
        if (!message) continue;
        const reply = decision(message.text);
        const waiting = Object.entries(state.pending).filter(([, item]) => item.asked < id);
        const [key, item] = waiting.find(([, item]) => reply && (reply.number ? item.number === reply.number : waiting.length === 1)) ?? [];
        const by = item && message.sender.find(name => item.from.includes(name));
        if (reply && item && by) {
          state.decisions = [...state.decisions, { number: item.number, agent: item.agent, ask: item.ask, approved: reply.approved, by, at: Date.now(), message: id }].slice(-5);
          answer(key!, reply.approved, by);
          continue;
        }
        // The main conversation cannot answer anyone while its own call is parked. Release the call unrun.
        for (const [key, item] of waiting) if (item.conversation === ROOT_CONVERSATION_ID) answer(key, false, "");
      }
      await Promise.all(answers.map(({ item, approved, by }) => tx.signal(item.task as TaskId, Approval, item.key, { approved, by })));
    }, context);
  }

  async function readMessage(tx: Tx, inbox: InboxState, id: SubmissionId) {
    const placed = (await tx.submission(id))?.entry;
    const queued = inbox.items.find((item): item is Exclude<InboxItem, { mode: "write" }> => item.id === id && item.mode !== "write");
    const entry = placed ? await tx.entry(placed) : queued?.entry;
    const data = entry?.data as Message | undefined;
    if (entry?.kind !== `${namespace}.message` || data?.actor !== "user") return;
    const first = (entry as Partial<EntryRecord>).model?.[0];
    const content = data.text ?? (first?.role === "user" ? first.content : queued?.content);
    return { text: typeof content === "string" ? content : "", sender: sender(data) };
  }

  const extension = defineExtension({
    name: `${namespace}.approvals`,
    hooks: [hook(ToolTask, {
      async beforeTool(call, api, context) {
        const agent = options.agentOf((await api.agent(context)).extensions);
        const policy = agent === undefined ? [...policies.values()].find(rules => Object.hasOwn(rules, call.name))?.[call.name]
          : policies.has(agent) && Object.hasOwn(policies.get(agent)!, call.name) ? policies.get(agent)![call.name] : undefined;
        if (!policy) return;
        const args = structuredClone(call.arguments) as JsonObject;
        const position = workflowPosition(await api.snapshot(workflowState(namespace), context), api.conversationId);
        const rule = typeof policy === "function" ? policy(args, position) : policy;
        if (!validRule(rule)) return { block: `No approval rule covers this ${call.name} call. It was not run.` };
        if (rule === "none") return;
        const key = createHash("sha256").update(JSON.stringify([call.name, call.arguments])).digest("hex");
        const answer = await api.readSignal(Approval, key, context);
        if (answer?.kind === "value") {
          if (answer.value.approved && rule.from.includes(answer.value.by)) return;
          return { block: answer.value.approved ? `The rule for this call changed after ${answer.value.by} approved it. It was not run. Make the call again to ask under the current rule.`
            : answer.value.by
            ? `${answer.value.by} held this call. It was not run. Do not repeat it unless they ask for it.`
            : "Not run: someone wrote in this conversation before it was approved. Handle their message, then make the call again if it is still wanted." };
        }
        const refused = await ask(`${api.taskId}:${key}`, { task: api.taskId, key, conversation: api.conversationId, agent: agent ?? "agent",
          tool: call.name, args, from: rule.from, ...(rule.ask ? { ask: rule.ask } : {}) }, context);
        if (refused) return { block: refused };
        return { sleep: { signals: [Approval.key(key)] } };
      },
    }), hook(GenerationTask, {
      /** A reply Dispatch already acted on needs a receipt, not an opinion. Without the history, the model has nothing to add or invent. */
      async beforeRequest({ messages }, api, context) {
        if (api.conversationId !== ROOT_CONVERSATION_ID) return;
        const last = messages.findLast(message => message.role !== "system");
        const words = last?.role === "user" && (typeof last.content === "string" ? last.content : last.content.map(part => part.type === "text" ? part.text : "").join("\n"));
        if (!words || !decision(words.trim().split("\n").at(-1)!)) return;
        const made = onlyDecisions(await api.snapshot(Approvals, context), (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.inputs ?? []);
        if (!made) return;
        const receipt = made.map(item => item.approved ? `Approved. ${item.agent} is going ahead.` : `Held. ${item.agent} did not run it.`).join(" ");
        return { messages: [{ role: "system", content: "Reply with exactly the text you are given. Add nothing and call no tools.", timestamp: 0 },
          { role: "user", content: receipt, timestamp: 0 }] };
      },
    })],
    sections: [{
      key: "approvals",
      async render({ conversationId, read }, context) {
        if (conversationId !== ROOT_CONVERSATION_ID) return;
        // Count a reply before the model speaks about it.
        await settle(context);
        const state = await read.snapshot(Approvals, context);
        const pending = Object.values(state?.pending ?? {});
        if (!state || !pending.length && !state.decisions.length) return;
        return ["Dispatch asks for approvals and reads the replies itself. You cannot approve a call or pass an approval on.",
          ...pending.map(item => `- Waiting: approval ${item.number}, asked by ${item.agent}: ${item.ask}\n  Only ${item.from.join(" or ")} can decide, with a message that says exactly \`approve${pending.length > 1 ? ` ${item.number}` : ""}\` or \`hold${pending.length > 1 ? ` ${item.number}` : ""}\`.`),
          ...state.decisions.map(item => `- ${item.approved ? "Approved" : "Held"} by ${item.by}: approval ${item.number}, asked by ${item.agent}. ${item.approved ? "Dispatch passed it on; the call runs without further action from you." : "The call was not run."}`)].join("\n");
      },
    }],
  });
  return { extension, settle };
}
