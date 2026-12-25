# Workflows

A workflow is a list of steps, each done by an agent. Dispatch runs them in
order and passes each result to the next step. Use one when the same handoffs
should happen every time: one agent writes a change, a second reviews it, a third
releases it. For a one-off assignment, [delegate](parallel-children.md) instead.

## Write a workflow

Create `workflows/ship-change.yaml` in your application:

```yaml
description: Write, review and ship a change
steps:
  - write: { agent: author }
  - review: { agent: reviewer, sendBackTo: write, maxRounds: 3 }
  - ship: { agent: deployer }
```

Each step names an agent from `agents/`. A step accepts these settings:

| Setting | Meaning |
| --- | --- |
| `agent` | The agent that does the step. Required. |
| `task` | What this step must do, in addition to the agent's own instructions. |
| `sendBackTo` | Makes the step a check. It can return the work to this earlier step with findings. |
| `maxRounds` | How many times a check looks at the work before a person decides. The default is 3. |

Use `- workflow: NAME` to run another workflow's steps at that point. A debugging
workflow can reproduce a bug, include the whole coding workflow, then deploy the fix:

```yaml
steps:
  - reproduce: { agent: reproducer }
  - workflow: ship-change
  - deploy: { agent: releaser }
```

The included steps join the same run, so every step name must be different. Later
steps see their results, and can send work back to them.

Let an agent start the workflow in its `agent.ts`:

```ts
import { defineAgent } from "@dispatch/runner";

export default defineAgent({ workflows: ["ship-change"] });
```

People then ask that agent for the work in any channel. The agent that starts a
workflow cannot also do one of its steps.

## What happens in a run

The starting agent calls `start_workflow` with the complete request, then ends its
turn. The conversation stays free for questions while the run continues.

Each step works in its own conversation, with its own agent's instructions, model
and tools. It receives the original request and the results of the earlier steps. It cannot
see the conversation that started the run. It ends by calling `finish_step`:

- **done** passes the work on. For a check, the work passes.
- **changes** sends the work back with findings. Only a check can use it.
- **blocked** pauses the run and asks for help in the original conversation.

A step that gets work back continues in its own conversation. Every later step then
runs again in a fresh conversation and sees its own previous result.

Dispatch posts each handoff and the final result in the original thread. People see
the opening paragraph of a step's summary. The next step gets all of it. Set
`progressNotes: false` on the starting agent to post only pauses and the result.

### Versions

Work that can change should have an exact version, such as a full commit SHA. When a
step hands on a version, a check can only pass that same version. A later step cannot
replace a version that has passed. Sending the work back clears the pass.

### When a run needs a person

A run pauses when a step is blocked, when a check still wants changes after
`maxRounds`, or when a step ends without a result. The thread shows why. Reply
there, and the starting agent passes your answer on. It cannot continue a paused
run until someone has replied. Ask it to stop the run at any time, or stop the
conversation.

## Require approval

An agent's own definition says which of its tools need a person's approval. The
workflow sets the order of work. The agent that acts sets what it may do.

```ts
import { defineAgent } from "@dispatch/runner";

export default defineAgent({
  mcp: ["github"],
  approvals: {
    mcp__github__merge_pr: ({ repo, pullNumber, sha }, { passed }) => {
      if (repo === "docs-site" && passed(sha, "review")) return "none";
      return { from: ["slack:U0123ABCD"], ask: `Merge ${repo}#${pullNumber} at ${sha}?` };
    },
  },
});
```

Each key is a tool name. Its value is a rule, or a function that receives the call's
arguments and returns one:

- `"none"` runs the call at once.
- `{ from, ask }` waits for one of the people in `from`. `ask` is the question they see.

`from` accepts user IDs from the host's [users file](service.md) and channel
identities: `slack:U0123ABCD`, `google-chat:users/123` or `teams:ID`.

`passed(version, step)` is true when a check in this run passed exactly that
version. It is false when the version is missing.

Dispatch posts the question in the conversation. The person replies `approve` or
`hold`, with the number shown if several questions are open. The reply must contain
nothing else. Dispatch matches it to the sender's verified identity before any model
sees it. An agent can't approve a call, and neither can anyone outside `from`. An
approval covers one call with those exact arguments.

In the agent's own conversation, any other message releases the waiting call without
running it, so the agent can answer. A call made in a workflow step keeps waiting.

Dispatch refuses to start when a rule names a tool the agent doesn't have. A call is
blocked when its rule returns nothing, throws, or runs in a scheduled conversation
where nobody can reply.

These rules guard the named tools. They can't guard an equivalent route, such as a
shell with a token that can merge. Give a deploying agent only the tools you guard.

## Restarts and updates

Pi Durable owns each run, so runs survive restarts. A run that waits for a person
needs no process: an isolated worker can exit, and the reply starts another. A
drain that waits for idle reports that the work is waiting for a person.

A run keeps the steps it started with when you edit its workflow. Each step uses its
agent's current definition whenever it starts or continues. If a step's model fails, give
the agent another model, restart the host and reply to the paused run. Finish or stop open runs before
removing the workflow or its agents.

## Limits

Steps run one at a time. An agent doing a step cannot start a workflow. Only a main
conversation can. Dispatch doesn't check that a summary is true. Give
checks the tools to verify the work themselves.
