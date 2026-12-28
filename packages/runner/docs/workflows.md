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

## Restarts and updates

Pi Durable owns each run, so runs survive restarts. A run that waits for a person
needs no process: an isolated worker can exit, and the reply starts another. A
drain that waits for idle reports that the work is waiting for a person.

A run keeps the steps it started with when you edit its workflow. Each step uses its
agent's current definition whenever it starts or continues. If a step's model fails, give
the agent another model, restart the host and reply to the paused run. Finish or stop open runs before
removing the workflow or its agents.

## Shared workflows (with `artifacts`)

A workflow file that declares `artifacts` runs on the shared `@dispatch/workflow`
engine (the same format Pi Roam runs). Files without `artifacts` keep running on the
agent-only engine described above. An agent may list both formats in `workflows`;
`start_workflow`, `message_workflow`, and `stop_workflow` route by workflow name and
run ID (integer IDs for legacy runs, `r1`/`r2` for shared runs).

```yaml
description: Change a repository, from its tests to main
workspace: git
artifacts:
  change: git.commit
  pr: github.pull-request
steps:
  - tests: { agent: test-lead, produces: change }
  - code: { agent: coder, produces: change }
  - qualify: { action: ci.qualify, uses: change, sendBackTo: { failed: code, dependencies: code, setup: tests }, maxRounds: 3 }
  - review: { agent: code-reviewer, checks: change, sendBackTo: code, maxRounds: 3 }
  - open: { agent: pr-maker, uses: change, produces: pr }
  - merge: { action: repo.merge, uses: [change, pr], sendBackTo: code, maxRounds: 3 }
```

What differs from the earlier format:

- **Host-verified revisions.** Producer steps (`produces`) do not self-report a
  version; the host reads the exact Git commit or pull request head from the
  worktree before `finish_step` counts. Check steps (`checks`) receive a detached
  checkout at that exact commit.
- **Actions and waits.** Steps can run host actions (`ci.qualify` via `@dispatch/ci`,
  `repo.merge` via exact forward-only push) or wait steps (`wait: time` with a
  `timeout` duration such as `30m` and optional `with: { until }`).
- **Host repository settings and target policy.** Configure one optional `repository`
  object in `host.json` with `name` (`owner/repo`), `checkout`, optional `remote`
  (default `"origin"`), optional `base` (default `"main"`), `worktrees` (a folder
  outside `checkout`), `requiredChecks`, `ci` (the `dispatch-ci` config path, or
  `{ config, command }`), `trustedKeys` (worker name to Ed25519 public key files)
  and optional `policy` (`{ target, allows, requires }`). Without `policy`, nothing
  merges. The policy's `target` must be this repository and base, written as
  `owner/repo#base`, such as `example/app#main`. The host does not start with any other.
- **A run stays with its repository.** Each run keeps the target it started with. If
  you change `name` or `base`, or remove `repository`, an open run pauses and says
  which target it works on. It never moves to another repository, and a step that was
  at work can use no tool but `finish_step`. To go on with it, set them back, restart
  the host and answer the run. You can also stop it. Its branch
  and worktree then stay where they are, and the thread names them.
- **Without `repository`** the host still opens an agent whose workflow needs one. That
  workflow cannot be started, and the agent says why. Its earlier runs can still be
  seen and stopped.
- **An agent controls the runs it started.** It cannot see, answer, change or stop the
  runs of other agents in the same conversation. The agent people talk to may also see
  and stop runs that its delegates started, even when it starts no workflows itself.
- **Settings belong to the host.** Neither an agent definition nor a workflow plan
  can supply repository, CI, key or policy settings. Runner rejects `ci` or
  `trustedKeys` files inside `checkout`, `worktrees` or `cwd` at startup (and
  `host.json` inside `checkout` or `worktrees`). Agents with a shell still run as
  the host's user, so they can read or change host files and sign in with its
  credentials; these checks protect against mistakes, not real isolation. Real
  separation needs another OS user, container or machine.
- **Agent-written plans are off by default.** An agent with `workflows: [...]` can
  only start those predefined workflows by name. Set `workflowPlans: true` in
  `agent.ts` to also allow inline `start_workflow({ definition })` and `change_plan`.
  When `workflowPlans` is on, a new plan from `change_plan` can also restart a
  paused run, except when the run paused because it hit a limit (such as `maxRounds`,
  `sendBacks`, or `starts`), which always requires a person's answer first. Target
  `policy` still governs every merge.
- **Stopping the conversation** stops its runs too, also one that waits for a person.
  If the cleanup fails, it is tried six times over about two minutes. The thread then
  says which files were left.
- **Idle and busy reporting.** A run paused for a person's answer is not `busy()`
  (`awaitingPeople()` is true and `waitForIdle()` reports the wait). A run waiting
  on CI or on a `wait: time` step is `busy()` and `waitForIdle()` waits for it.
- **Only a person can answer a paused run.** Messages from peer bots or other
  agents are stamped as `actor: "agent"` and cannot resume a paused run. The step
  gets the exact words of the newest message from a person that the starting agent
  has read, followed by that agent's own note. One message answers one pause.

## Limits

Steps run one at a time. An agent doing a step cannot start a workflow. Only a main
conversation can start one without `artifacts`; a delegate can also start one with them. Dispatch doesn't check that a summary is true. Give
checks the tools to verify the work themselves.
