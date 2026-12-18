# Messages between independent instances

Use instance messages for assignments, handoffs and updates between separately
addressable agents. Unlike `delegate` or the private `handoff` helper, recipients
are ownerless top-level conversations with their own configuration, host adapters
and lifecycle. A sender may await their result without repeated model calls.
Pi Durable owns tasks, admission,
busy-input queueing and recovery; Runner adds routing, attribution and receipts.
There is no notes store, external broker, new scheduler or supervising LLM.

## Questions during work

A recipient of a reply-requested assignment can call `ask_sender` when the sender is a private user-owned chat. The tool posts a question with a stable ID and suspends on a Pi Durable signal. The sender asks its owner, then calls `answer_agent_question` with the ID and the owner's current full reply (without the voice prefix). The host verifies the chat, author, order and reply text before signaling the original task. Treat the reply as context within the existing assignment. Escalate ambiguous answers to the owner.

## Enable and send

Declare the agent types a definition may address:

```ts
export default defineAgent({
  trigger: { mode: "manual" },
  input: "Review the assigned changes.",
  messages: ["reviewer", "author"],
});
```

Open both definitions in one `ChatService` (or the installed service's `names`).
Missing recipients fail startup before stores are opened. An allowlist does not
silently enable definitions, and cycles between messaging definitions are valid.
Definitions without `messages` receive no messaging tools.

An agent that sends through the [Dispatch MCP connector](mcp.md#dispatch-messaging-through-mcp)
can set `messageTools: false` beside `messages`. Its model is then offered only
the MCP equivalents. `messages` still decides which agents it may address, and
the delivery task, receipts and automatic replies are unchanged. The native tools
stay registered and are hidden through Pi's saved `modelTools` filter: new
conversations get the setting at creation, existing ones when the definition
update applies, so a call saved before the change still recovers.

The enabled agent can use:

- `agent_instances`: its own ID, allowed agent names, capability descriptions and
  model selections, and addressable conversation identities. It does not expose
  other conversations' text or tool history.
- `message_agent({agent, instance?, title?, text, reply?, mode?})`: supply an existing
  instance ID or omit it (an empty string also means new) to create an independent instance. Include the
  scope and the context needed to do the work. History and authority are not
  inherited. `title` applies to new instances.
- `message_status({taskId})`: inspect one of its own message tasks when needed.
  Do not busy-poll for an automatic reply.
- `wait_for_agent({taskId})`: await the recipient's work, including native owned
  children, self-continuations, admitted peer handoffs and their replies. Returns
  its latest report when the related native work settles, or a blocked/held
  status. Prefer `reply: false` when waiting; automatic replies are still separate
  inputs. A wait for one's own instance is rejected.

The wait follows recorded outgoing message receipts and native ownership from
the admitted recipient, rather than waiting for every conversation in the
service. It subscribes to native commits without model polling, timers or a
second workflow store. Compatible recovery reconstructs the same work from the
retained message task. Repeating a wait submits no new assignment. Its `idle`
result is execution state, not a successful business outcome or acceptance
verdict; the caller must reconcile the final report and evidence with the goal.
`waiting_on_sender` returns control when a recipient needs the calling instance
to process a message; held inputs and blocked tasks remain explicit.
`input_pending` yields the wait when its caller has queued steering, so the
correction can be applied at the native tool boundary. Recipient work remains
admitted; the caller can forward the correction and resume observation.

The send tool returns `{messageId, from, to, taskId}` after durable admission.
That is not delivery or recipient completion. A native background task submits
the input with `whenBusy: "followUp"` by default: idle recipients wake and busy
recipients queue the message. Set `mode: "steer"` explicitly for a correction to
active work. Native Pi applies it at the next tool boundary; an active
`wait_for_agent` yields, while other running tools must finish or be cancelled
through their existing native owner. Ordinary replies remain follow-up inputs.

Every send gives the recipient work. Skip acknowledgments that require no action.
Omit `reply` or use `reply: false` to retain a receipt without waking the sender.
Use `wait_for_agent` if you need to wait in this turn. If a later turn must act on
the result, use `reply: true` and finish this turn. With [request completion](request-completion.md),
record `needs_input` when the reply is the only remaining dependency.

`reply: true` sends the recipient's answer (or explicit unanswered outcome) back
as a new, attributed input to the sender. The sender may react to it, so its
instructions should distinguish replies from new assignments. Replies never
request another automatic reply. Self-messages are allowed only with
`reply: false`; use the existing self ID rather than accidentally creating
another instance.

Local operator clients use the same admission and scope checks:

```sh
dispatch-service /srv/agents/config.json create reviewer "Review release"
dispatch-service /srv/agents/config.json ask author:9 reviewer:9 "Review revision abc123; report only."
dispatch-service /srv/agents/config.json message-status author:9 22
```

Use the actual IDs returned by `create` and `ask`. `message FROM TO TEXT` omits
the automatic reply; `ask` requests one. These commands explicitly act on behalf
of the chosen sender, using its allowlist. They are local operator operations,
not an unauthenticated remote impersonation API. The CLI generates a fresh
request ID for each intentional command.

Applications use `ChatService.message(from, message, requestId)` and
`messageStatus(from, taskId)`, or the corresponding `ServiceCommand` methods.
Retain a stable request ID for retries. Reusing it with different content fails;
the API can omit `instance` to create a new recipient, just like the agent tool.

`AgentClient.agentInstances(from)`, `messageAgent(from, message, requestId)`,
`messageStatus(from, taskId)` and `waitForAgent(from, taskId, signal?)` expose the
same operations over the shared host contract. The optional [MCP connector](../../mcp/README.md#native-messaging-and-automatic-replies)
adapts all four, including automatic replies. Runner binds MCP calls to their
actual sending conversation; external operator clients name the sender explicitly.

## Private assignments

For a worker that handles private owner assignments, set
`privateAssignments: { owner: "alex", from: ["assistant"] }` in the worker’s
definition. Enroll the owner for both agents. The sender still needs
`messages: ["worker"]`. Give the worker the tools its assignments require.
This setting restricts all incoming assignments to that worker type.

The sender’s native top-level `message_agent` tool verifies the current inputs
in the owner’s private chat. Each new worker chat belongs to the same owner
and is bound to that sending chat for corrections and follow-ups. Start fresh
for older unbound workers. Direct client messages, child calls and other
senders cannot issue private assignments.

The host records the owner on the admitted task. Its delivered assignment
and successful automatic reply can continue that work under
`requirePrivateAuthority`. Neither satisfies `requirePrivateUser`. Other
peer messages and questions carry no authority. Worker tools, instructions,
approval requirements and schedules remain separate application choices.

## Durability, cancellation and scope

The conversation-scoped request receipt and native delivery task are committed
atomically. Tool calls derive their request ID from the native tool task. Replay
uses the same recipient creation key and native submission request IDs, including
the reply. A restart between cross-store commits therefore reuses already
admitted inputs. Another intentional tool call is another message, even if its
text is identical. This deduplicates admission, not arbitrary recipient effects.

Native task checkpoints and entries record queued/delivered state, sender,
recipient, submission and final outcome. Provider errors and aborted inputs are
not reported as successful answers. Unexpected delivery faults appear in the
native task outcome; they are not a promise that an automatic reply arrived.

An ordinary sender turn can finish while delivery/outcome tracking continues.
Stopping its conversation with background cancellation stops that tracking, not
already admitted recipient work. Stop the recipient explicitly when intended.
Cancelling `wait_for_agent` cancels observation only, preserving that same
independent-recipient lifetime. The latest report can be a partial or failed
outcome; it never implies that every external effect has been verified.
Graceful service close suspends native work and compatible reopening resumes it.
Keep the namespace, adapters and both definitions available on recovery.

This is trusted, service-local routing, not cross-service transport or multi-tenant
authorization. An allowlisted agent type includes all its instances in that
service. It does not grant new filesystem, provider or human authorization.
Attribution is derived from the executing top-level conversation, not supplied
by the model. Model-facing messages are labeled as peer context.

`ChatService.open` installs the extension automatically. Domain services using
`ChatService.attach` must install the exported
`instanceMessagingExtension(namespace, agent, service)` on each participating
host before resuming it; the service reference must be ready before any task
runs. Standalone `openAgent` rejects opted-in definitions without that extension.
Private delegates cannot impersonate a top-level sender.

## Observe and upgrade

Use the existing service/transport conversation list to find both instances.
`snapshot` shows user/assistant text and active tool names, not complete tool
arguments/results. [Dispatch Watch](watch.md) reads saved tool calls and their results
without opening a second Harness owner. Message bodies and results can contain
sensitive repository or user data; protect the stores accordingly.

Adding `messages` changes the definition fingerprint. Update idle definitions
deliberately or use separate state, preserving backups and pending work. No live
installation changes merely because this source was published. Messaging does
not replace existing delegation/handoff APIs or migrate their saved histories.

## Qualification — October 25, 2026

On macOS Apple Silicon, Node 24 type/build checks passed. Manual synthetic
Astra/max conversations exercised tool-created independent recipients, client
admission, self-continuation, automatic replies, queued delivery while busy,
stable request replay and conflicting retry rejection. Scope checks rejected
ungranted senders/targets, mismatched addresses and automatic self-replies.
Stopping a sender left the recipient running; stopping a recipient returned an
explicit unanswered result. A pending message and its original submission
recovered after graceful service reopening, with history and receipts retained.
Native records included tool arguments/results and ownerless recipient identity.

These observations qualify messaging, not a particular business workflow.
Abrupt process-loss boundaries, other platforms and installation-specific
transport delivery were not exercised. No automated tests were added or run.
