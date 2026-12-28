# @dispatch/workflow

The rules of a workflow, shared by Dispatch and other hosts built on Pi Durable: what a plan may say, what happens next, what a merge needs, and how a run treats a Git repository.

**Workflows orchestrate the work. CI establishes the evidence. Target policies enforce it.**

Dispatch's Runner runs these workflows from [an application's `workflows/`](../runner/docs/workflows.md#shared-workflows-with-artifacts) when a file has `artifacts`. Files in the earlier format keep their own engine. A plugin for another Pi Durable host can run the same files.

It imports no Pi package. A host must use one copy of Pi Durable, and some hosts supply their own, so the part that saves a run takes Pi Durable from the host.

## A definition

```yaml
description: Change a repository, from its tests to main
workspace: git
artifacts: { change: git.commit, pr: github.pull-request }
steps:
  - tests:   { agent: test-lead, produces: change }
  - code:    { agent: coder, produces: change }
  - qualify: { action: ci.qualify, uses: change, sendBackTo: { failed: code, dependencies: code, setup: tests } }
  - review:  { agent: code-reviewer, checks: change, sendBackTo: code, maxRounds: 3 }
  - open:    { agent: pr-maker, uses: change, produces: pr }
  - merge:   { action: repo.merge, uses: [change, pr] }
```

The coding workflow ships as `@dispatch/workflow/workflows/coding.yaml`, and as `workflows.coding` from `@dispatch/workflow/workflows` for a host that is bundled.

`readDefinition(data, catalog)` checks it. A file, a person and an agent all go through the same call and get the same result. A definition names agents, actions, waits and a workspace the host already has. It cannot define one, and it cannot contain a command.

| Step | Settings |
| --- | --- |
| Agent | `agent`, `task`, and either `produces` or `checks` |
| Action | `action`, `with` |
| Wait | `wait`, `with`, `timeout` |
| Any | `uses`, `sendBackTo`, `maxRounds` |

## A run

`start` makes a run and `apply(run, event)` gives its next state and what the host must do: start a step, cancel one, post an update or release what the run owns. Neither reads a clock, a file or anything else, so an event applied twice from the same state gives the same answer.

- **Exact revisions.** Each artifact has its own revision, read by the host. A step's result counts only for the revisions it worked from. When one changes, every step that used it runs again.
- **Causes.** A step says why work did not pass: `changes`, `failed`, `setup`, `dependencies`, `timeout` or `infrastructure`. Each goes to the step that can fix it. Timeouts and broken workers are tried again and never count against the work. A cause without a target pauses the run with its evidence.
- **Limits belong to the run.** A new plan cannot reset them. Only a person's answer does. One of them counts every step started, because a plan can keep putting its own finished steps out of date.
- **A new plan** can change steps that have not finished. It takes effect when the current step ends. Finished work stays as it is.
- **Stopping** waits for the current step to end and records what it did, so a merge that went through is not reported as stopped.

## A policy

`missing(policy, run, action, artifact, verify)` says what still stands in the way of an action. The policy belongs to the target. It names the reviewer who counts, so a plan cannot bring its own.

The host must ask again right before the action, and check a receipt's signature in `verify`.

## Git

`@dispatch/workflow/git` takes a function that runs `git`.

- `mergeExact` pushes the checked commit itself, forward only. The remote refuses it if anyone has moved the target since. No lock is shared, and the commit on the target is the one that has the receipt. If the target has moved, `updateFromBase` makes a new commit, which needs checking again.
- `handOver` reads the commit a step hands over and refuses uncommitted work.
- `openCheckout` gives a reviewer one commit in a folder that belongs to the run. End everything working there before `closeCheckout`, which removes the folder with its scratch changes. It refuses a folder that is on a branch.
- A run keeps the target it started with, as `owner/name#base`. If the settings change, its work stops with a clear message instead of going to another repository.
- `releaseWorkspace` removes a worktree only when everything in it is on its branch. It keeps an unmerged branch. Files that Git ignores are removed with the folder.

## Durable execution

`@dispatch/workflow/durable` exports `createWorkflows(durable, host)` with zero runtime imports from Pi Durable so every host supplies its own copy.

- One session document holds the runs; one native task owns each run, applying events from `src/run.ts` atomically with queued effects and sleeping on signals between results.
- Step conversations receive `finish_step({ result, summary })` (never a revision argument). Unread messages refuse `finish_step`, batched tool calls still terminate immediately, and the first accepted result is final.
- Starting conversations (not assumed to be `ROOT_CONVERSATION_ID`) receive `start_workflow`, `workflow_status`, `message_workflow`, `change_plan` and `stop_workflow`, all replay-safe across crashes.
- Actions ask `confirm(input, ctx)` after a restart before running again (`"unknown"` becomes `lost`), re-check `policy(action, input)` via `missing()` right before running, and record what really happened when stopped.
- Stopping ends every conversation and task the run owns, then calls `release(run)`. A failed cleanup is tried six times over about two minutes, also across restarts. After that the run ends all the same, and its last post says that files were left and why.
- A host calls `attach(harness, context)` once for each harness it opens, and nothing else. Pi Durable can end a run's task without the run being over, and `attach` then gives the run a new one. If tasks keep dying at the same point, that step is lost and the run is paused with the reason. A cleanup is given up in the same way.

See [spec/README.md](spec/README.md) for the bounded TLA+ model of concurrent overlaps and recovery.

## Limits

Steps run one at a time. The rules can show which revision passed and who checked it. They cannot show that a review was good. An agent with its own access to a target can still go around them, so protect the target too.
