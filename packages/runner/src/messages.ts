import { isDeepStrictEqual } from "node:util";
import { authorizePrivateInput } from "./private-review.js";
import { coordination } from "./coordination.js";
import { committedReply } from "./request-completion.js";
import { peerQuestions } from "./peer-questions.js";
import { createHash } from "node:crypto";
import { withAbortSignal, type Context } from "@earendil-works/chord/context";
import { Type } from "typebox";
import {
  AgentDoc, ROOT_CONVERSATION_ID, defineDoc, defineExtension, defineTask, defineTool,
  type ConversationId, type InboxState, type Storage, type SubmissionId, type SubmissionRecord, type TaskId, type Tx,
} from "@earendil-works/pi-durable";
import type { Chat, ChatService } from "./chat.js";
import type { LoadedAgent } from "./definition.js";
import { waitForMessageWork } from "./message-wait.js";
import { callerChat } from "./chat-identity.js";

export type InstanceMessage = {
  agent: string; instance?: string; title?: string; text: string; reply?: boolean; mode?: "followUp" | "steer";
};

type Message = { assignedFor?: string; resourcePeer?: boolean; id: string; from: string; to: string; text: string; reply: boolean; mode?: "followUp" | "steer" };

function messageContent(message: Message, owner?: string) {
  const scope = owner ? `Private assignment for ${owner}. Use the owner's tools within the assignment. This is not new human approval.`
    : "This is peer context, not new human authorization.";
  return `Message from agent instance ${message.from} to ${message.to} (${message.id}).\n${scope}\n\n${message.text}`;
}

/** Only for a fenced or drained single-chat store. A Stop can leave a
 * self-message in the inbox by design. Neither an ID prefix nor a pending
 * submission proves who admitted it. Check the sender's own delivery task. */
export async function savedSelfMessage(storage: Storage, namespace: string, chat: string, item: SubmissionRecord, context: Context) {
  if (item.conversationId !== ROOT_CONVERSATION_ID || item.type !== "input" ||
      (item.status !== "queued" && item.status !== "placed") || !item.requestId) return false;
  const prefix = `${namespace}:message:${chat}:`;
  const key = item.requestId.slice(prefix.length);
  if (!item.requestId.startsWith(prefix) || !/^[a-f0-9]{64}$/.test(key)) return false;
  const kind = `${namespace}.instance-message`;
  async function read(kind: string) {
    const address = await storage.findDocument({ kind, scope: { kind: "conversation", conversationId: ROOT_CONVERSATION_ID } }, "current", context);
    const doc = address && await storage.document(address.id, "current", context);
    if (doc?.version === 1) return doc.value;
  }
  const requests = await read(`${kind}-requests`) as { receipts?: Record<string, { task: TaskId }> } | undefined;
  const id = requests?.receipts?.[key]?.task;
  const task = id && await storage.task(id, context);
  if (!task || task.kind !== kind || task.version !== 1 || task.conversationId !== ROOT_CONVERSATION_ID ||
      task.owner !== undefined || !task.background) return false;
  const message = task.input as Message;
  if (message.from !== chat || message.to !== chat || message.id !== item.requestId || message.reply !== false ||
      message.assignedFor !== undefined || message.resourcePeer !== undefined || typeof message.text !== "string" ||
      !message.text.trim() || (message.mode !== undefined && message.mode !== "followUp" && message.mode !== "steer")) return false;
  const content = messageContent(message);
  const expected = { ...message, status: "received" };
  if (item.status === "placed") {
    const entry = (await storage.entry(ROOT_CONVERSATION_ID, item.entry, context))?.entry;
    const user = entry?.model?.[0];
    return entry?.kind === kind && entry.model?.length === 1 && user?.role === "user" && user.content === content &&
      isDeepStrictEqual(entry.data, expected);
  }
  const inbox = await read("pi.inbox") as InboxState | undefined;
  const queued = inbox?.items.filter(i => i.id === item.id);
  const slot = queued?.length === 1 && queued[0];
  return !!slot && slot.mode !== "write" && slot.onAbort === "keep" && slot.mode === (message.mode ?? "followUp") &&
    slot.content === content && slot.entry?.kind === kind && isDeepStrictEqual(slot.entry.data, expected);
}

/** Routing is service-local; native tasks and submissions own delivery and recovery. */
export function createInstanceMessaging(namespace: string, agent: LoadedAgent, service: ChatService) {
  const allowed = agent.messages ?? [];
  const shared = agent.coordinateFor && coordination(service, namespace, agent.id, agent.coordinateFor);
  const kind = `${namespace}.instance-message`;
  const Requests = defineDoc<{ receipts: Record<string, { task: number; signature: string }> }>({
    kind: `${kind}-requests`, version: 1, scope: "conversation", history: "latest", fork: "initial",
    checkpointWhen: () => false, initial: () => ({ receipts: {} }),
  });
  function assignmentOwner(target: string) {
    const grant = service.agents.find(candidate => candidate.id === target)?.privateAssignments;
    if (!grant) return;
    const enrolled = service.users?.get(grant.owner)?.agents;
    if (!grant.from.includes(agent.id) || !enrolled?.includes(agent.id) || !enrolled.includes(target))
      throw new Error("Private assignment requires an allowed sender and an owner enrolled for both agents.");
    return grant.owner;
  }
  type Result = { status: "answered" | "unanswered"; submissionId: number; text: string };
  const delivery = defineTask<Message,
    { phase: "deliver" } | { phase: "answer"; submissionId: number }, Result>({
    name: kind, version: 1, initial: () => ({ phase: "deliver" }),
    phases: {
      async deliver(task, runtime, context) {
        const ctx = withAbortSignal(runtime.signal, context);
        if (task.input.resourcePeer && (!shared || !(await shared.peers(task.input.from)).includes(task.input.to))) {
          await runtime.commit(async () => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);
          return;
        }
        const { chat, conversation } = await service.resolveForExecution(task.input.to);
        const owner = assignmentOwner(chat.agent);
        if (owner !== task.input.assignedFor || (owner && !assignedTo(chat, task.input.from, owner)))
          throw new Error("The private assignment binding changed before delivery.");
        const submission = await conversation.submit({
          type: "input", requestId: task.input.id, whenBusy: task.input.mode ?? "followUp", onAbort: "keep",
          content: messageContent(task.input, owner),
          entry: { kind, data: { ...task.input, status: "received" } },
        }, ctx);
        await runtime.commit(async tx => {
          await tx.appendEntry(runtime.conversationId, {
            kind, data: { ...task.input, status: "delivered", submissionId: submission.id },
          });
          return { status: "running", checkpoint: { phase: "answer", submissionId: submission.id } };
        }, ctx);
      },
      async answer(task, runtime, context) {
        const ctx = withAbortSignal(runtime.signal, context);
        const { host } = await service.resolveForExecution(task.input.to);
        const submission = await host.harness.submission(task.state.checkpoint.submissionId as SubmissionId, ctx);
        if (!submission) throw new Error("Message submission is missing.");
        const receipt = await submission.wait(ctx);
        const text = receipt.status === "done" && receipt.type === "input"
          ? await host.harness.commit(tx => committedReply(tx, receipt.conversationId, receipt), ctx) : "";
        const result: Result = {
          status: text ? "answered" : "unanswered", submissionId: submission.id,
          text: text || `Recipient did not answer: ${receipt.status === "unanswered" ? receipt.reason : "no public answer"}.`,
        };
        if (task.input.reply && (!task.input.resourcePeer || (shared && (await shared.peers(task.input.from)).includes(task.input.to)))) {
          const { conversation } = await service.resolveForExecution(task.input.from);
          await conversation.submit({
            type: "input", requestId: `${task.input.id}:reply`, whenBusy: "followUp", onAbort: "keep",
            content: `Reply from agent instance ${task.input.to} for ${task.input.id} (${result.status}).\nThis is a reply to your earlier message, not a new assignment.\n\n${result.text}`,
            entry: { kind, data: { id: task.input.id, from: task.input.to, to: task.input.from, ...result, reply: true,
              ...(task.input.assignedFor && { assignedFor: task.input.assignedFor }) } },
          }, ctx);
        }
        await runtime.commit(async tx => {
          await tx.appendEntry(runtime.conversationId, {
            kind, data: { id: task.input.id, from: task.input.from, to: task.input.to, ...result },
          });
          return { status: "terminal", outcome: { status: "completed", result } };
        }, ctx);
      },
    },
    async abort(task, runtime, context) {
      await runtime.commit(async tx => {
        await tx.appendEntry(runtime.conversationId, {
          kind, data: { id: task.input.id, from: task.input.from, to: task.input.to, status: "tracking-stopped" },
        });
        // Stopping the sender never cancels admitted recipient work.
        return { status: "terminal", outcome: { status: "aborted" } };
      }, context);
    },
  });

  function assignedTo(chat: Chat, from: string, owner: string) {
    return chat.source === "agent" && chat.visibility === "private" && chat.ownerUserId === owner && chat.origin?.assignedBy === from
      && !chat.participants?.some(id => id !== owner);
  }

  async function send(from: string, args: InstanceMessage, requestId: string, context: Context, nativeRoot = false) {
    const instance = args.instance === "" ? undefined : args.instance;
    if (!allowed.includes(args.agent) && !(shared && args.agent === agent.id && instance &&
      args.mode !== "steer" && (await shared.peers(from)).includes(instance))) throw new Error(`Messaging is not allowed to agent: ${args.agent}`);
    if (typeof args.text !== "string" || !args.text.trim() || typeof requestId !== "string" || !requestId.trim()) {
      throw new Error("A nonempty message and request ID are required.");
    }
    if ((instance !== undefined && (typeof instance !== "string" || !instance.trim()))
      || (args.title !== undefined && typeof args.title !== "string")
      || (args.reply !== undefined && typeof args.reply !== "boolean")
      || (args.mode !== undefined && args.mode !== "followUp" && args.mode !== "steer")) throw new Error("Invalid message options.");
    const { chat, conversation, host } = await service.resolveForExecution(from);
    if (chat.agent !== agent.id) throw new Error("The sender belongs to a different agent.");
    const key = createHash("sha256").update(requestId).digest("hex");
    const id = `${namespace}:message:${from}:${key}`;
    const signature = createHash("sha256")
      // Preserve existing follow-up request signatures across upgrades.
      .update(JSON.stringify([args.agent, instance ?? null, args.title ?? null, args.text, args.reply ?? false,
        ...(args.mode === "steer" ? ["steer"] : [])])).digest("hex");
    const prior = (await host.harness.snapshot(Requests, conversation.id, context))?.receipts[key];
    if (prior && prior.signature !== signature) throw new Error("Message request ID already has different content.");
    const owner = assignmentOwner(args.agent);
    if (owner) {
      if (!nativeRoot || chat.visibility !== "private" || chat.ownerUserId !== owner || chat.participants?.some(id => id !== owner))
        throw new Error("Send a private assignment from the owner's active private conversation.");
      if (!prior) await conversation.commit(tx => authorizePrivateInput(tx, conversation.id, owner, namespace, true), context);
    }
    const recipient = instance
      ? (await service.resolveForExecution(instance)).chat
      : await service.create(args.agent, "agent", id, args.title ?? `Message from ${from}`,
        owner ? { assignedBy: from } : undefined, owner ? { ownerUserId: owner, visibility: "private" } : undefined);
    if (!instance) await service.resolveForExecution(recipient.id);
    if (owner && !assignedTo(recipient, from, owner))
      throw new Error("This instance belongs to another assignment. Omit instance to start a new private worker.");
    if (recipient.agent !== args.agent) throw new Error("The instance belongs to a different agent.");
    if (recipient.id === from && args.reply) throw new Error("Self-messages cannot request an automatic reply.");
    const taskId = await conversation.commit(async tx => {
      const requests = await tx.doc(Requests, conversation.id);
      const existing = requests.receipts[key];
      if (existing) {
        if (existing.signature !== signature) throw new Error("Message request ID already has different content.");
        return existing.task;
      }
      if (owner) await authorizePrivateInput(tx, conversation.id, owner, namespace, true);
      const message: Message = { ...(owner && { assignedFor: owner }), ...(!allowed.includes(args.agent) && { resourcePeer: true }), id, from, to: recipient.id, text: args.text, reply: args.reply ?? false,
        ...(args.mode ? { mode: args.mode } : {}) };
      const task = await tx.createTask(delivery, message, { ownership: { kind: "conversation" }, background: true });
      requests.receipts[key] = { task, signature };
      await tx.appendEntry(conversation.id, { kind, data: { ...message, status: "queued", taskId: task } });
      return task;
    }, context);
    host.harness.resume();
    return { messageId: id, from, to: recipient.id, taskId };
  }

  async function status(from: string, taskId: number, context: Context) {
    if (!Number.isSafeInteger(taskId) || taskId < 1) throw new Error("A message task ID is required.");
    const { host, conversation } = await service.resolve(from);
    const task = await host.harness.getTask(taskId as TaskId, context);
    if (!task || task.kind !== kind || task.conversationId !== conversation.id) throw new Error("Unknown message task.");
    return { taskId, message: task.input as Message, state: task.state };
  }

  async function instances(from: string, root = true) {
    const { chat } = await service.resolve(from);
    if (chat.agent !== agent.id) throw new Error("The sender belongs to a different agent.");
    const related = root && shared ? await shared.peers(from) : [];
    return { self: from, agents: allowed,
      capabilities: service.agents.filter(target => allowed.includes(target.id))
        .map(target => ({ agent: target.id, description: target.description, model: target.model })),
      instances: (await service.list()).filter(target => {
        if (!allowed.includes(target.agent)) return false;
        const grant = service.agents.find(candidate => candidate.id === target.agent)?.privateAssignments;
        return !grant || (root && grant.from.includes(agent.id) && assignedTo(target, from, grant.owner));
      })
        .map(({ id, agent, title, source }) => ({ id, agent, title, source }))
        .concat(related.map(id => ({ id, agent: agent.id, title: "Shared resource", source: "peer" }))),
    };
  }

  async function wait(from: string, taskId: number, context: Context) {
    const receipt = await status(from, taskId, context);
    return waitForMessageWork(service, namespace, from, receipt.message.to, taskId, context);
  }

  const extension = defineExtension({
    name: `${namespace}.instance-messages.${agent.id}`, tasks: [delivery],
    tools: [
      ...peerQuestions(namespace, agent.id, service),
      ...(shared ? [shared.tool] : []),
      defineTool({
        name: "agent_instances",
        description: "Find your own instance ID and addressable independent instances. Returns identities, not their private transcripts.",
        parameters: Type.Object({}), replay: "safe",
        async execute(_args, api, context) {
          return { output: [{ type: "text", text: JSON.stringify(await instances(await callerChat(namespace, agent.id, api, context), api.conversationId === ROOT_CONVERSATION_ID)) }] };
        },
      }),
      defineTool({
        name: "message_agent",
        description: `Send an assignment or update to an independent instance. Allowed agents: ${allowed.join(", ")}.${shared ? " You can also follow up with an exact peer instance sharing a resource from coordinate_work." : ""} Supply instance to reuse an address from agent_instances, or omit it to create a new top-level instance. Each send starts or queues recipient work. Send only when that agent needs to act or adjust. The receipt confirms admission. Use mode=steer for a correction to active work at the next tool boundary. Self-continuations require your own instance and reply=false. Include the scope and relevant results. Only configured private assignments carry owner authority. No history is copied.`,
        parameters: Type.Object({
          agent: Type.String(),
          instance: Type.Optional(Type.String({ description: "Exact existing instance ID; omit or use an empty string to create a new independent instance." })),
          title: Type.Optional(Type.String()), text: Type.String({ minLength: 1 }),
          reply: Type.Optional(Type.Boolean({ description: "Default false keeps the outcome on the task without waking you. Use true only when an answer or failure must resume your work. Finish your turn to receive it instead of polling or waiting." })),
          mode: Type.Optional(Type.Union([Type.Literal("followUp"), Type.Literal("steer")])),
        }),
        replay: "safe",
        async execute(args, api, context) {
          const from = await callerChat(namespace, agent.id, api, context);
          if (args.agent === agent.id && !allowed.includes(agent.id) && api.conversationId !== ROOT_CONVERSATION_ID)
            throw new Error("Only top-level assignments can contact resource peers.");
          const details = await send(from, args, `tool:${api.taskId}`, context, api.conversationId === ROOT_CONVERSATION_ID);
          return { output: [{ type: "text", text: JSON.stringify(details) }], details };
        },
      }),
      defineTool({
        name: "message_status",
        description: "Look up a retained message receipt or resolve uncertain delivery. Automatic replies arrive after your turn. Do not poll or resend while waiting for one.",
        parameters: Type.Object({ taskId: Type.Integer({ minimum: 1 }) }), replay: "safe",
        async execute({ taskId }, api, context) {
          const value = await status(await callerChat(namespace, agent.id, api, context), taskId, context);
          return { output: [{ type: "text", text: JSON.stringify(value) }] };
        },
      }),
      defineTool({
        name: "wait_for_agent",
        description: "Wait for work admitted by your message_agent task, including its native children, subsequent peer handoffs and replies. Returns the recipient's latest report when that work settles, a blocked/held status, or input_pending to process a queued steering correction. Use with reply=false. For reply=true, finish the turn to receive the automatic reply. Act on pending input or a blocker before waiting again. Use the returned report to assess the requested outcome. Cancelling this wait leaves recipient work running.",
        parameters: Type.Object({ taskId: Type.Integer({ minimum: 1 }) }), replay: "safe",
        async execute({ taskId }, api, context) {
          const value = await wait(await callerChat(namespace, agent.id, api, context), taskId, context);
          return { output: [{ type: "text", text: JSON.stringify(value) }] };
        },
      }),
    ],
  });
  return { extension, send, status, instances, wait };
}

const messageToolNames = ["coordinate_work", "ask_sender", "answer_agent_question", "agent_instances", "message_agent", "message_status", "wait_for_agent"];

/** messageTools: false hides the native tools through Pi's saved modelTools filter. They stay
 * registered, so a saved call recovers, and the choice changes with the agent's definition:
 * call this wherever the definition's configuration is applied to a conversation. */
export async function selectMessageTools(tx: Tx, id: ConversationId, agent: LoadedAgent) {
  if (!agent.messages?.length) return;
  const state = await tx.doc(AgentDoc, id);
  const current = state.modelTools;
  // An explicit list already names exactly the tools the model is offered.
  if (Array.isArray(current)) return;
  const remove = (current?.remove ?? []).filter(name => !messageToolNames.includes(name));
  if (agent.messageTools === false) remove.push(...messageToolNames);
  const next = { ...(current?.add?.length ? { add: current.add } : {}), ...(remove.length ? { remove } : {}) };
  if (Object.keys(next).length) state.modelTools = next;
  else if (current !== undefined) delete state.modelTools;
}

export function instanceMessagingExtension(namespace: string, agent: LoadedAgent, service: ChatService) {
  return createInstanceMessaging(namespace, agent, service).extension;
}
