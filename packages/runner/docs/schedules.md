# Agent-local schedules

An agent owns its named schedules for prompts and programs. Runner calculates
calendar occurrences; stock Pi Durable owns the persisted timers, program tasks,
conversations, submissions and recovery.
There is no second database, system cron entry or per-agent timer process.

## Definition and activation

```ts
schedules: [{
  id: "daily-review",
  cron: "0 3 * * *",
  timezone: "America/New_York",
  instance: { mode: "new" },
  missed: "latest",
  input: "Perform the assigned daily review and report the findings.",
}, {
  id: "refresh-data",
  cron: "*/5 * * * *",
  timezone: "America/New_York",
  missed: "latest",
  command: ["node", "jobs/refresh-data.mjs"],
}],
```

Keep this list in `agents/<name>/agent.ts`, or import an ordinary adjacent
`schedules.ts`. Prompt entries share the role's model, instructions and grants.
Program entries execute directly in its execution environment, without a model
call or a new chat. Relative paths use that environment's working directory
(normally the host's configured application directory), not the agent folder.
Supply the program file and its runtime through the application's normal setup.
The optional field is validated by `defineAgent`; imported schedule values also
contribute to the loaded definition fingerprint. Existing definitions need no
change. `trigger: { mode: "manual" }` disables the legacy loop, not calendars.
Service startup resumes live loops, but does not replace a paused or terminal
loop. Start it explicitly when appropriate.

Enable the owning agent in `factory.yaml` (for example `agents: [author]`) and
serve it with `run()` / `ChatService.open()` or `dispatch-service CONFIG serve`.
Applications using `dispatch serve` keep their usual `npm start` command and host
configuration; programs need no extra service or scheduling dependency.
The installation must keep that service available. `run()` starts native recovery
after host bindings and adapters are ready. All addressed roles must be
served. Merely loading the definition, terminal chat, history mode and
`resume: false` do not activate calendar admission. A custom `ChatService.attach`
does not activate calendars on application-owned hosts.

The first occurrence is strictly after activation. Installing a new schedule
after today's time does not retroactively run it. Use the native calendar for a
future verification occurrence, not a manually submitted substitute.

## Contract

- `id`: unique within the agent, lowercase letters/digits/hyphens, starting with a
  letter. Keep it stable across ordinary edits.
- `owner` on a new prompt conversation selects an enrolled user for private agent
  tools. The host attributes the scheduled input to its calendar and verifies
  the owner for this agent. `requirePrivateAuthority` accepts that input.
  Operations requiring the person's own reply still use `requirePrivateUser`.
- `cron`: five fields, minute through weekday, interpreted by pinned
  `cron-parser`. Seconds and `@daily` shortcuts are rejected. Day-of-month and
  weekday follow the parser's standard OR rule; names and supported extensions
  are accepted. Hashed fields use the schedule ID as their deterministic seed.
- `timezone`: explicit IANA timezone, validated before state opens. Calendar
  arithmetic follows that zone, not the service machine's timezone or a fixed
  24-hour interval. DST behavior follows the pinned parser: nonexistent local
  times shift forward through the gap; repeated clock times do not imply two
  daily occurrences. Review the actual next UTC deadline when choosing a time
  inside a DST transition.
- `instance`: for prompts only, explicitly `{ mode: "new" }` for a fresh independent conversation
  per occurrence, or `{ mode: "existing", id: "author:2" }` for an exact existing
  instance of the owning agent. The latter queues with native `followUp` when
  busy. New instances may overlap; there is no imposed concurrency cap.
- `input`: nonempty assignment, sent unchanged. The role still owns its workflow,
  authority, self-continuation and handoffs. Scheduling grants no new tools.
- `command`: alternative to `input` and `instance`. A nonempty array containing
  the executable and literal string arguments. No shell expansion is performed;
  use an explicit shell command if needed. It uses the agent's execution
  environment and inherited environment variables, plus
  `DISPATCH_SCHEDULE_OCCURRENCE` (stable occurrence ID) and
  `DISPATCH_SCHEDULED_AT` (scheduled time in ISO UTC). Programs run independently;
  a slow run does not postpone the next occurrence. No concurrency cap or timeout
  is imposed. The application supplies any domain-specific overlap policy.
- `missed`: required. `skip` discards past calendar minutes; `latest` admits only
  the most recent missed occurrence, never a backlog. A delayed wake within the
  due minute is still that occurrence. These rules apply before admission;
  already admitted work always follows native recovery.
- `endAt`: optional exclusive absolute expiry with `Z` or an explicit offset.
  After expiry no waiting occurrence is admitted, even with `latest`. An admission
  phase already in progress recovers its saved identity. This permits a bounded
  calendar verification without leaving an annually repeating test behind.

## Recovery and changes

Each occurrence uses `schedule:<agent>:<schedule-id>:<UTC epoch milliseconds>` as
its stable identity. For prompts this is both the conversation key (for `new`)
and native request ID. If a process stops
between creation, submission and receipt recording, replay addresses the same
conversation and input. The timer never waits for the model's answer. External
agent effects still need their own domain receipts; this is not an exactly-once
banking or shell guarantee.

A program's native task and the timer's admission receipt commit together.
**Interrupted programs no longer automatically rerun after a possible launch.**
Use `drain restart` before upgrading. Runner records intent immediately before
launch. If the process stops before that record, recovery can start the command.
After that record, a missing outcome means the command may have run. Recovery
marks the occurrence failed for reconciliation, even if shutdown happened just
before execution. Older unfinished tasks without this safeguard are also
uncertain. Inspect the command's own receipts using the occurrence ID before
retrying or rolling back. A failed occurrence doesn't stop future occurrences;
programs must still handle independent runs and external effects safely.

Unchanged schedules preserve their saved deadline across restart. Schedule edits,
removal or agent disablement are reconciled before native work resumes: pending
calendar tasks are aborted and changed/re-enabled schedules start at the next
future occurrence. Previously admitted prompts and program tasks remain independent
and are not cancelled. Removed schedule metadata and last admission remain
inspectable. Definition updates use the existing deliberate idle-update policy;
waiting calendar tasks alone do not prevent updates. An in-progress admission or
ordinary agent work still counts as busy.

A native calendar failure remains visible; restarting an unchanged definition
does not create a replacement task. Fix the cause, then deliberately disable and
re-enable the schedule or change its definition. Before retrying, inspect its
conversation/request identity. The service remains the sole owner of its stores.

## Inspect and verify

```sh
dispatch-service /srv/agents/config.json schedules
dispatch-service /srv/agents/config.json status
dispatch-service /srv/agents/config.json snapshot author:2
dispatch-service /srv/agents/config.json receipt author:2 7
```

`service.schedules()` and the versioned local API's `{ "method": "schedules" }`
return each agent-local definition, enabled flag, next deadline, native task state
and last admission. Prompts identify their conversation and submission; programs
identify their native task and current state. A finished program includes its
start/finish timestamps, exit code (`null` on launch error), stdout and stderr in
the task outcome. Each admission also
appends a native `schedule-admission` entry in the owning root conversation for
history inspection. `last` means admitted, not successfully completed;
inspect the linked submission or program task outcome for success.
Future sleeping timers alone do not make `status` / `idle` busy; ordinary work,
active admission and adapter work do.

Exercise a synthetic short schedule, inspect its native receipt, close/reopen the
service and inspect the retained identities before live deployment. Interrupt
an isolated command after it writes the occurrence ID to a scratch file. On
restart expect one line and a failed task with an unknown outcome. Also inspect
missed occurrences, disable/re-enable, bounded expiry and timezone transitions.
Follow the repository's manual verification policy; no automated functional test
suite is shipped. Source publication does not upgrade installed services.

## Cloud Coordinator (ECS Fargate)

ECS deployments running `@dispatch/workers/cloud` (`dispatch-coordinator` +
`dispatch-cloud-worker`) reuse the same `schedules` declarations in
`agents/<name>/agent.ts` without duplicating cron rules in Terraform or EventBridge.
Enable the owning agents via `scheduledAgents` in the Coordinator config:

- The singleton Coordinator persists next/last run state in PostgreSQL
  (`dispatch_cloud.schedules`), prevents overlapping ticks per schedule, enforces
  `missed: "latest" | "skip"` and `endAt` across restarts, and exposes schedule
  status on `/health`.
- Each due occurrence dispatches to an isolated, zero-secret Fargate worker over
  the Coordinator's model/MCP bridge (reusing the warm pool and on-demand burst).
- Reserve external cloud schedulers (for example AWS EventBridge Scheduler) for
  batch-only deployments that have no always-on Coordinator and need to scale to
  zero between runs. See [`@dispatch/workers`](../../workers/README.md#cloud-coordinator-ecs-fargate-and-scheduled-agents).

## Prior decision

The October 26, 2026 document accepted agent-local ownership and proposed the API,
but explicitly shipped no cron implementation. This implementation supersedes
that status. It retains Runner admission and Pi recovery ownership; it does not
move schedules into `factory.yaml` or add a workflow supervisor.

## Account visibility

The host's `schedule-summary` command requires an enrolled person. An ordinary
user sees owned prompt schedules for their allowed agents. Programs are private
to operators unless the agent definition includes a `programScheduleReaders`
map such as `{ "nightly-export": "sam" }`. This grants one enrolled user with
access to the agent visibility into that program's timing and result, including
the last run. It does not grant execution authority or change the timer.
Enrolled operators see all current definitions. Removed entries remain available
only in operator history. Delegates cannot request summaries.

The list shows the stored next deadline, not a client estimate. Paused, ended
and failed timers have no next deadline. A failed occurrence is separate from
a failed timer. The last occurrence uses its scheduled time and the exact
submission or program task. A completed prompt has an answer, not necessarily a
finished project. An unavailable receipt has unknown status. Prompt occurrences
require current chat access. Lists identify prompts and commands but omit inputs, command arguments and output.

Pass `detail: { agent, id }` to `schedule-summary` for one current definition.
A missing or inaccessible schedule yields an empty list. Enrolled operators and
authorized prompt owners can read the exact scheduled input and conversation
mode, including before a first run. This is the current assignment, which may
differ from earlier requests. It excludes system instructions and tool output.

For a reviewed command safe to share, set
`programScheduleReaders: { "nightly-export": { user: "sam", showCommand: true } }`.
This lets the named reader inspect the executable and every argument. Keep
secrets out of these arguments. String grants remain timing and outcome only.
Neither form grants permission to run or edit the schedule.
