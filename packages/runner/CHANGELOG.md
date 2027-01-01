# Changelog

## [Unreleased]

## [0.86.0] - 2027-01-01

- Read an [agent.md](docs/agent-format.md) without loading application code using `parseAgentMarkdown` from `@dispatch/runner/agent-format`.
- Run shared `@dispatch/workflow` files (workflows declaring `artifacts`, including `packages/workflow/workflows/coding.yaml` unchanged) alongside existing agent-only workflows, using the application's agents, `createRepositoryHost`, host `repository` settings (`host.json`) with startup validation and working-folder boundary checks, built-in `wait: time`, and `workflowPlans` opt-in (off by default). A policy's `target` must be the repository and base as `owner/name#base`, a run stays with the target it started with, and an agent controls only the runs it started.
- Allow channel adapters to pass `actor: "agent"` or `"runtime"` to `ChatService.prepareInput` so non-human senders are not stamped as `"user"`.
- Link the `dispatch` command in a fresh source checkout, before the first build. Installed packages work as before.
- Redact GitHub tokens, and variables named only `PASSWORD`, `SECRET`, `TOKEN` or `API_KEY`, when reading saved records.

## [0.85.0] - 2026-12-26

- Run [workflows](docs/workflows.md): authored steps in `workflows/NAME.yaml`, each done by its own agent. Checks can send work back for a limited number of rounds, and a pass covers one exact version. A workflow can include another one. Agents start them with `workflows: ["NAME"]`. Runs survive restarts.
- `busy()` no longer counts work that only waits for a person's message, so an isolated worker can exit and a reply can start another. `waitForIdle()` reports that wait instead of holding a drain open.
- Find a handoff's reply destination when its message is more than 30 entries back.
- Keep the progress instructions constant between requests so elapsed time no longer invalidates the prompt cache. When a sustained-work update is due and no authored note remains, add the reminder to the end of that request.

## [0.84.0] - 2026-12-23

- Use Pi 1.11.0 and its native Gemini client for Google gateway connections. Apply each named instruction update once and keep tool results intact.

## [0.81.0] - 2026-12-18

- Support optional `baseInstructions` in `defineAgent()` so reusable role packages can prepend shared instructions before an application's `agent.md` while including them in the agent fingerprint.

## [0.80.2] - 2026-12-18

- Show only the current instruction sections on resumed requests. Preserve user commitments, tool history and saved records, and distinguish proposed next steps from user instructions during compaction.

## [0.80.1] - 2026-12-18

- Read resource ownership without updating the directory and coordinate at shared changes. Clarify when to wait, request a reply or keep a receipt.
- Let a standalone late reply finish without a new completion record when no request remains open. Keep checks for unfinished work and new input.
- Guide agents to reuse evidence and schedule follow-ups only for expected changes or requested monitoring.

## [0.80.0] - 2026-12-18

- Expose `savedTimedReply` to verify the native answer behind a queued timed reply after its watcher finishes.
- Match saved sidebar activity to the catalog key for each agent, chat and child conversation. Keep unanswered chats visible when the owner is offline.
- Let a single manual agent reopen local stores with scheduling paused, then start recovery and intake separately.
- Report visible, settled SQLite chats with an unanswered last turn in `status` without counting them as busy.
- Let the outbound worker inspect an already-open chat without opening or activating a store or delaying idle close. Release watches on failed setup.
- Let the channel turn deliver a shared timed-check answer once in Teams, Google Chat and Messages.
- Preserve the first-open reservation of an isolated conversation until its identity is durable, including when Stop interrupts setup.
- Verify retained self-messages against their native delivery task on isolated Stop. Leave them queued for the next input.
- Distinguish withdrawal on a suspended, isolated chat from a human Stop. Preserve earlier requests and their questions. Include verifiably owned delegates, clones and their descendants; refuse mixed or unattributed work.
- Check the stored SQLite chat identity before recovery, receipt reads, Stop and origin adoption, including chats on the reopen list.
- Report held input that older local SQLite hosts left off the reopen list. Checking status does not activate those chats. Service-wide Stop includes verified dormant queues.
- Match the coding tools example to Runner’s Pi Durable 1.10.0 dependency and document recovery across store versions.
- Check saved model bindings before activating chats, compactions and peer deliveries. Keep suspended inspection and Stop independent of the catalog. Suspend calendar and message writers with their destinations at shutdown.

## [0.79.0] - 2026-12-18

- Support optional authored checkpoints for sustained work in a conversation-scoped runner.

## [0.78.0] - 2026-12-17

- Expose the owning work reference to trusted delivery connectors within their transaction.

## [0.77.2] - 2026-12-17

- Retain the time an explicit question was asked when a request waits for input.

## [0.77.0] - 2026-12-17

- Share the native run and work context with configured cloud tools, including calls inside delegates.

## [0.76.0] - 2026-12-17

- Carry opaque native run and work references through the cloud gateway transport. Preserve the originating work for new delegated runs and reviews.

## [0.74.0] - 2026-12-17

- Export the ScheduleSummary type for clients.

- Keep interrupted and transiently unavailable model requests on the original Pi submission by default, with capped backoff and explicit retry settings preserved. Include scheduled prompts and private gateway errors. Retain held chats for Stop and leave paused and terminal loops alone at startup.
- Wait for scheduled programs during restart drain. An interrupted command that may have launched now fails visibly instead of rerunning. Drain before upgrading and reconcile unknown outcomes by occurrence ID.

## [0.73.0] - 2026-12-15

- Allow an enrolled owner to inspect the current scheduled prompt. Keep command arguments private unless explicitly shared with a program reader or viewed by an operator.

## [0.72.0] - 2026-12-15

- Report upcoming timers and the last scheduled submission or program result to eligible accounts without opening idle conversations.

## [0.71.0] - 2026-12-15

- Retain an M4A recording with a dictated message while sending only the reviewed words to the model.

## [0.69.0] - 2026-12-14

- Distinguish an explicit user question from an external dependency on a waiting request.

## [0.68.0] - 2026-12-14

- Read settled requests and outstanding input from saved private chats without starting an execution owner.

## [0.65.0] - 2026-12-14

- Let an enrolled owner delegate private work to an independent instance through an explicitly configured sender. Ordinary messages and direct user approvals retain their existing scope.

## [0.63.0] - 2026-12-13

- Reference dated memory through an existing read tool and compare both prompt choices privately on completed user requests.

## [0.60.0] - 2026-12-13

- Preserve scheduled `wait_until` timed checks across steering, follow-up turns, and restarts with a conversation-owned durable wake task (`cancel_wait` for explicit cancellation, rescheduling via `wait_until`, full `Stop` abort, and visible same-thread delivery).

## [0.59.0] - 2026-12-13

- Add optional MCP bindings, delegated task policies, private assignments and resource coordination through existing Pi documents and messages.

## [0.58.0] - 2026-12-13

- Let a worker pause for a private sender's answer and resume through a Pi Durable signal.
- Preserve public answers followed by status-only turns in peer, handoff and delegation receipts.

## [0.57.0] - 2026-12-11

- Upgrade the Pi runtime packages to 1.10.0, including GPT-6.3 Astra in the built-in OpenAI and Codex model catalogs.

- Clarify in `wait_until` that only the conversation and durable wait timer survive worker restarts or replacement, not background shell processes or unsynced local workspace files.

## [0.56.0] - 2026-12-11

- Support Microsoft Teams (`teams`) background handoff reply destination resolution alongside Slack and Google Chat.

## [0.55.3] - 2026-12-10

- Reject same-named application extensions that register different tool names within one root/delegate tree at startup, identifying the extension and both conflicting roles.

## [0.55.2] - 2026-12-09

- Clarify how agents deliver completed results before waiting for later work on channels with temporary progress indicators.

## [0.55.0] - 2026-12-08

- Add `dispatch replay` (`@dispatch/runner/replay`) to inspect and fork saved Pi Durable SQLite or PostgreSQL conversations into disposable local SQLite stores with `updateDefinitions: "live"`, automatic `cwd` remapping, and built-in `--spy-writes` / `--spy-tool` / `--spy-module` dry-run tool interception.
- Bundle `skills/dispatch-replay/SKILL.md` in `@dispatch/runner` and add `dispatch skills list|install|status` (project-local `.agents/skills/` default, `--global` for `~/.agents/skills/`).

## [0.54.0] - 2026-12-08

- Retain handoff progress on the active job when its destination displays status, and deliver the final result through the destination.

## [0.52.1] - 2026-12-08

- Pass the host `Models` registry into delegation and handoff extensions so unavailable gateway alias reasons survive Pi Durable's read-only `api.models` wrapper.

## [0.52.0] - 2026-12-08

- Isolate unavailable inference gateway aliases in `refreshGatewayModels` so unused aliases no longer fail unrelated agents or workers at startup; expose `inspectGatewayCatalog`, `unavailableGatewayAlias`, and `unavailableGatewayAliases` from `@dispatch/runner/gateway`, and surface the exact missing-alias reason when an agent, delegate, or handoff selects an unavailable model.

## [0.46.2] - 2026-12-07

- Refresh HTTP MCP `headersCommand` and `headerFile` credentials on every request (with automatic single retry and `DISPATCH_MCP_FORCE_REFRESH=1` on HTTP 401, plus connection reset on `McpAuthRequiredError`) in `connectMcpServers` (`packages/runner/src/mcp.ts`).
- Allow `request_status` `resume` to accept the current `needs_input` request ID on a fresh follow-up turn without throwing `"Resume a known waiting request in a new turn."` (`packages/runner/src/request-completion.ts`).

## [0.45.1] - 2026-12-06

- Export `prevScheduleAt` alongside `nextScheduleAt` so Cloud Coordinators share Runner's exact `missed: "latest"` and `endAt` occurrence resolution.

## [0.44.0] - 2026-12-06

- Support `replay: "safe"` for MCP tools automatically when a server advertises MCP `annotations.readOnlyHint: true`, and add per-server `mcpServers.<name>.replaySafe` (`boolean | string[]`) override with startup validation.
- Report `restartSafe` (and per-task `replay` / `restartSafe`) on `status`, add `drain` `mode: "restart"` (waiting only for in-flight restart-unsafe tools and busy adapters rather than restart-safe model turns, reviews, or parked work), and expose `dispatch-service CONFIG drain [idle|restart]`.

## [0.43.1] - 2026-12-06

- Bind local-socket terminal clients (`dispatch chat`, `dispatch-agent run`, and `dispatch-service connect`) consistently to the enrolled local user identity when `usersFile` is configured, preventing `Conversation not found` errors on non-operator user chats and avoiding hardcoded `user: "local"` on token-authenticated connections.

## [0.43.0] - 2026-12-05

- Add zero-dependency AWS IAM Inference Gateway authentication (`awsGatewayAuthorization`, `awsCredentials`, `signAws`, `gateway.auth: "aws"` supporting ECS task roles, EC2 IMDSv2, profiles, and `credential_process`).
- Export company-neutral durable `WaitUntil` extension (`wait_until` tool surviving worker restarts with early steering wake-up).

## [0.42.0] - 2026-12-05

- Upgrade Pi Durable, Pi AI, Pi MCP, Pi TUI and Chord to 1.8.0 (SQLite schema v3 compatibility, `FileSystem.flushDir`, WASM `@earendil-works/pi-images` fitting extension, `onAbort: "keep"` on peer messages).
- Add multi-user network identity grants (`http.clients`: `operator`, `web-bridge`, `user`), `whoami`, per-user chat ownership/visibility isolation, bounded HTTP request limits, and `ClientConnection.tokenFile`.
- Support direct PostgreSQL storage and artifacts in `host.json` (`storage.type: "postgres"` with `@dispatch/postgres`).
- Support native HTTPS MCP `headerFile`, configurable coding `branchPrefix` with graceful missing `factory.yaml`, fix `chatStore()` open-failure recovery and `onActionableReview.paused` sleep storms.

- Hosts can set `updateDefinitions` to `"live"` so retained chats use the deployed role, skill catalog, tools, model and thinking level. Private Messages checks support operator-verified authorship of individual pre-enrollment entries.

- Let native prompt schedules use private agent tools for their enrolled owner.

- Applications can enroll a credentialed service account for an owner’s private agent workflows. Delegated inputs retain their own identity and conversation.

## [0.41.0] - 2026-11-20

- Associate committed public progress notes with the active input so channel adapters can distinguish new requests and steering.

## [0.40.1] - 2026-11-19

- Start workspaces after a chat's SQLite store closes and reopens. Record the guest before startup so a later host can reclaim it, and allow idle suspension of workspaces with a Git repository that has no commits.

## [0.40.0] - 2026-11-19

- A chat's workspace is suspended after 15 minutes without a shell or file request (`workspace.suspendAfterMinutes`; `0` keeps it running). Its files under `/workspace` are checkpointed, and the chat's next request restores it. The host records its running workspaces so a restart still suspends them.
- Track an independent message separately from a request awaiting input. Recover the turn's reply for channels that deliver after request-status bookkeeping.
- A host whose storage cannot give each chat its own store sets `refusesChats` on its `StorageFactory`. `ChatService.create` then refuses the chat before it writes the chat list or the reopen mark.
- Refuse to ensure a disposable workspace unless the Dispatch-managed nftables table contains the expected isolation rules.
- **Breaking:** each chat now has its own store under `<stateRoot>/<agent>/chats/<n>`. An agent's own store keeps its chat list, schedules and channel adapter state. A chat's store opens on first use, closes when nothing there is runnable or sleeping, and reopens after a restart if the chat has unsettled work. Chat IDs keep their form; the number is now a chat number. Chats saved by an earlier release are not converted: the host refuses that state folder and asks you to move it aside or choose a new `stateRoot`.
- `ChatService` adds `inChat`, `resume`, `onChatOpen` and `stores`, and the runner exports `ChatIdentity`, the record in a chat's store of its chat, channel and origin. A `StorageFactory` receives the chat ID for a chat's store and must return a different store for each. The watch reader reports each conversation's store and names conversations other than a chat's own as `<store>/<number>`. `dispatch review` accepts a chat ID.

- `workspace: "chat"` in `defineAgent`, with a `workspace` host setting, gives each chat of that agent its own disposable workspace under `dispatch serve`. The workspace starts on the chat's first shell or file tool call, and delegated children of the chat share it. The host refuses a delegation or an embedding host that could not provide it. Automatic suspension and per-chat desktop tools are not included.

## [0.39.2] - 2026-11-18

- `skills` in `defineAgent` also accepts a list of skill IDs, such as `["company/code-review"]`. That agent's catalog, `read_skill` and fingerprint then cover only the listed skills, so a shared skill meant for other agents stays out of its instructions. `skills: true` still means the whole catalog.

## [0.39.0] - 2026-11-18

- Agents post short progress notes in their current chat by default. Notes appear during running tools, survive reconnects and use Pi's retry-safe writes. Hosts and individual agents can turn notes off with `progressNotes: false`.

## [0.38.1] - 2026-11-18

- Send concurrent gateway model requests on independent streams or connections, including POSTs from parallel agent conversations.

## [0.38.0] - 2026-11-18

- Group draft proposals by top-level run, compare findings with current open PR diffs and allow hosts to pause publication while retaining reviews.

## [0.37.0] - 2026-11-18

- Carry optional keyed conversation settings from the shared host file to its clients.

## [0.36.1] - 2026-11-18

- Review long runs in model-sized sections, reuse their frozen evidence on retry and publish assessments only after a complete model answer.

## [0.36.0] - 2026-11-18

- Move Slack monitoring to the optional Slack package. Monitors, follow-ups and draft PRs use the application’s recipient-bound notification destination. See the [0.35 upgrade notes](docs/upgrade.md#upgrading-monitors-from-035).
- Give distinct review proposals separate pull requests when they replace the same source passage with different changes.

## [0.35.0] - 2026-11-18

- Application tools can verify a user's private request with `requirePrivateUser` and read the originating tool and task of an owned assignment with `requireDelegatedTask`.

## [0.34.0] - 2026-11-18

- Let applications handle completed reviews, prepare a checked patch, open a same-repository draft PR and notify a configured recipient.

## [0.33.1] - 2026-11-18

- Return follow-up creation and stop receipts before closing their native transaction.

## [0.33.0] - 2026-11-18

- Add persistent, owner-requested follow-ups across selected sources, with evidence for each answer and recoverable notification delivery.

## [0.32.0] - 2026-11-18

- Review completed SQLite runs in an independent native conversation. Enable automatic reviews with `DISPATCH_EVAL=1` or inspect a retained submission with `dispatch review`.

## [0.31.0] - 2026-11-18

- Add owner-scoped attention monitors with deterministic SlackGo polling, independent private reviews, request-level state, consolidated notices, scheduled briefings and durable delivery/cancellation.
- Preserve Slack coverage across UTC/calendar boundaries, retain independent workspace checkpoints, and skip unchanged inactive search results.
- Keep user-request completion hooks out of task-owned reminder and monitor reviews so restricted evidence tools can complete their structured answer.

## [0.30.0] - 2026-11-17

- Allow agent-local cron schedules to declare a program with `command` instead of a prompt. Run it through the agent's execution environment with durable admission/recovery, stable occurrence IDs, exit status and captured output.

## [0.29.0] - 2026-11-17

- Discover raster avatars beside each agent definition and expose their bytes through the shared authenticated client contract, without changing model instructions or definition fingerprints.

## [0.28.0] - 2026-11-16

- Add owner-scoped reviewed reminders with code-only polling, private review connections, durable delivery, read-only live preview and HTTPS credential helpers.

## [0.25.0] - 2026-11-16

- Preview the normal agent definition, host tools, installed environment and working directory under the selected roster identity. Keep per-person conversations separate from prior fixture histories.

## [0.24.0] - 2026-11-16

- Add `dispatch preview --agent NAME` with isolated per-person service connections, `dispatch chat --preview NAME --as USER`, optional Web and application-owned sample tools.

## [0.23.0] - 2026-11-16

- Link authenticated people across supported clients with an optional application roster and private Markdown context for each model request.

## [0.21.0] - 2026-11-15

- Add a shared architecture reference and correct provider setup availability in the READMEs and guides: the commands shipped in 0.20.0.
- Send each `AGENTS.md` to the model once. The per-request repository section omits a file only when the conversation holds this definition's copies and the file's complete current text matches; an edited, shortened or replaced file is shown in its current version, marked as replacing that copy. Nested working-directory guidance is unchanged.
- **Breaking:** reject unsupported `agent.md` frontmatter keys at load. Earlier versions ignored them but still changed the definition fingerprint. Move Dispatch settings to `agent.ts`, descriptive notes such as `writes:` into the instructions, and configuration your application reads into an application-owned file with its reader. See the [upgrade guide](docs/upgrade.md#unsupported-frontmatter-keys).
- Add `messageTools: false` for agents that message through the Dispatch MCP connector. It hides the native message tools through Pi's saved `modelTools` filter, applied when a conversation is created or its definition updates; the tools stay registered, so saved calls recover across the change. `messages` keeps granting recipients and delivery.
- Warn at host startup when `updateDefinitions: "when-idle"` defers a changed definition, stating that existing conversations keep the saved definition until a later idle start.
- Correct guides: install examples use the current archives, `dispatch-native-tools` is a Nix package command, and removed `artifacts`/`workspace` host settings are replaced by the embedding options that remain.
- Release preparation updates every documented archive URL and the current-release pointer only, rejects stale install URLs, and leaves dated version references unchanged.

## [0.20.0] - 2026-11-15

- Add optional Nix-built execution environments with shared tools and Cua desktop builders, application-owned recipes, integrated setup and private per-agent bindings. Docker supplies the Linux builder; npm installation and the existing host/client commands remain unchanged. Reuse existing registered Cua desktops, containers, sandboxes and VMs.
- Bind environment MCP calls to the assigned Space through Pi's existing client. Keep persistent browser homes across stop/start and explicit rebuilds, and refresh managed registrations on host startup.

- Add generic `providers add/list` and `models list/use` commands using Pi's native provider registry, authentication, credentials and discovery. Verify a response before saving connections; share `host.json` automatically across the local host and clients.
- Add Apple local as a native Pi provider and manage `fm serve` through a generic host-owned process supervisor, with readiness, cancellation, restart and descendant cleanup. Custom provider bindings can use the same process settings.
- Fit native compaction defaults to small model contexts while preserving explicit host budgets and native conversation model overrides.

## [0.19.0] - 2026-11-14

- Add `dispatch login`, `auth` and `logout` using Pi's native provider authentication. Local hosts can use saved subscription sign-ins with Pi-owned token refresh and private, locked credential storage; environment-only and gateway bindings remain available.
- Use current OpenAI and Claude models in setup examples; make ChatGPT sign-in the main setup path and document Claude eligibility and API-key alternatives.
- Document a complete two-agent application with model credentials, coding tools, MCP replies, shared clients and definition updates; separate demo and live state in the root quickstart.

## [0.18.0] - 2026-11-13

- Share native agent-instance discovery and message-work waits with clients and MCP, reusing the existing delivery tasks and automatic replies.
- Bind MCP messaging calls to the executing top-level conversation; reject cross-host bindings and private-child impersonation.

## [0.17.2] - 2026-11-13

- Remove the inherited 30-second deadline from MCP tool calls unless the host explicitly configures a timeout. Long agent-to-agent waits remain cancellable without resubmitting work.

## [0.16.1] - 2026-11-13

- Show agent/chat selection on the terminal intro and render native provider thinking summaries in live and retained chats; exclude redacted content and replay signatures.

## [0.16.0] - 2026-11-13

- Use the existing Pi TUI dependency for interactive chat: retained Markdown
  history, multiline editing/paste, searchable agent and conversation pickers,
  expandable native tool activity, and scrolling above a fixed composer.
- Preserve drafts and view state while switching conversations; reconnect to the
  original host and explicitly retry uncertain sends with their original request
  identities. Cancel client I/O on exit without stopping host work. Keep the
  existing plain path for one-shot, history, file and redirected commands.

## [0.15.0] - 2026-11-13

- Export `readClientConnection` from `@dispatch/runner/client` for CLI and Web clients sharing a host file, including authenticated loopback HTTP listeners.

## [0.14.1] - 2026-11-13

- Use one checked-in host settings file across checkouts. The Runner CLI derives
  local state, working directory and socket defaults from the file location,
  and accepts relative or home-relative paths for the gateway credential file.

## [0.14.0] - 2026-11-13

- Preserve Pi's strict tool-schema default for Codex models routed through a gateway Responses pool, so optional arguments can be omitted when calling tools.

- Connect configured MCP servers through Pi MCP 1.5.2 and register discovered tools
  with Pi Durable. Select named connections with `mcp` in Markdown and configure
  stdio or Streamable HTTP under host `mcpServers`; no agent-specific adapter is
  required. Preserve native cancellation, recovery and complete returned results.
- Add optional tool selection, startup validation and host-owned connection
  cleanup. Interactive OAuth sign-in and non-tool MCP features remain outside
  this initial integration.

## [0.13.1] - 2026-11-13

- Start a local host with `dispatch serve` from one root `agent.md`; provider bindings
  and private local paths are inferred. `dispatch chat` reconnects to the same
  host and retained main conversation. No scaffold, host JSON or Nix is required.
- Remove the Node major-version ceiling; the local host also runs on Node 26.
- Add explicit credential-free demo mode, actionable startup errors and a short
  socket path for deeply nested applications. Preserve existing named definitions,
  library APIs, host configurations and client ownership rules.

## [0.13.0] - 2026-11-13

- One Markdown file can define a conversational agent; TypeScript, triggers and
  factory configuration are optional.
- Share AgentClient operations and native watch streams over embedded calls,
  Unix sockets and authenticated HTTPS. Centralize retained document reading and
  channel input validation; allow new transport names without runtime edits.
- Remove detached CLI owners, embedded terminal owners, machine version takeover
  and the upgrade command. Applications update their dependency and restart their host.
- Remove the starter kit, overlay composition, kit configuration/lock records and
  flake templates. Application releases contain their complete supplied definitions;
  runtime upgrades do not change agent instructions. No migration layer is included.
- Export `dispatch-agent` alongside the service and watch commands; Node and Nix
  installations use the same CLI and explicitly started host.

## [0.12.3] - 2026-11-13

- Remove reasoning-level silence deadlines from gateway streams. Quiet provider work remains attached until the caller cancels or the gateway reports a failure, avoiding premature retries and uncertain usage.

## [0.12.1] - 2026-11-13

- Inspect each directory in JSON `PATH` values during machine upgrades instead of reporting the search path list as one missing file.

- Document who owns a delegated child since 0.11.1 and what persists across an interrupted wait, for hosts that authorize a child's tools by following task owners.

## [0.12.0] - 2026-11-12

- Add `environmentProvider`, a host model provider that binds one of Pi's built-in providers and authenticates it from that provider's own environment variable. `modelProviders.module` accepts a Runner export such as `@dispatch/runner/environment-provider` as well as an absolute path.
- The default release launcher repeats the kit composer's warnings before `NAME catalog`.

## [0.11.2] - 2026-11-12

- Include process discovery's `lsof` dependency in Nix agent/watch commands and the development shell.

- Correct public setup commands, current runtime/distribution guidance and the replacement of Agent Scaffold by the Dispatch Kit.

## [0.11.1] - 2026-11-12

- Handle large inventory arrays, inspect declared systemd template instances, keep disabled services stopped during upgrades and backups, and record and restore state ownership and permissions before replacing the original root.
- Let new coordinator input release a `delegate` or `clone_agent` wait while its
  owned native worker continues. Add scoped `steer_child`, `cancel_child` and
  interruptible `wait_for_child` controls; retain results through restart without
  automatic transport callbacks. Recover older foreground-owned calls without
  duplicating their children; those calls retain their original blocking wait.
- Share read-only unfinished-store inspection with Fleet and allow trusted fenced workspace release rebinding without losing source or artifacts.

## [0.11.0] - 2026-11-12

- Add `dispatch-upgrade` (and `NAME upgrade` in a release's default launcher): from one machine declaration of the selected releases and their consumers, report what is installed where (`status`), check readiness without changing anything (`preflight`), take a verified closed-state backup of each state root (`backup`, `restore`), and move profiles, supervised launchd or systemd services and session owners to the selection, remove what it supersedes and verify that nothing installed or running can load another Pi Durable (`converge`), with a JSON receipt per run. See [upgrading a machine](docs/upgrade.md). `selectRuntime` accepts `beforeSelect`, run under the state root's lock before the version is recorded.

## [0.10.2] - 2026-11-12

- Kit composition accepts `models` in `kit.json`; see the [kit](https://github.com/dispatchlabs-ai/dispatch/blob/v0.12.2/packages/kit/README.md).

## [0.10.1] - 2026-11-12

- Fix `withEval` releases whose definitions import `@dispatch/eval`: the package is in place before the catalog is built.

## [0.10.0] - 2026-11-12

- Kit composition accepts `omit` in `kit.json` and `DIR/NAME.company.md` addenda for any kit Markdown file; see the [kit](https://github.com/dispatchlabs-ai/dispatch/blob/v0.12.2/packages/kit/README.md).
- `mkAgentRelease` accepts `withEval = true`: the release builder installs the [evaluation package](../eval/README.md) under `lib/NAME/eval` with `bin/dispatch-eval` and a Python interpreter carrying the engine's dependency, and records it in `release.json` under `eval`. It requires the builder's own Runner version. Releases built without it are unchanged.
- Export `sessionAgent`, which retains a session's initial agent selection, for hosts that open an ordinary session directory themselves.

## [0.9.0] - 2026-11-12

- `mkAgentRelease` accepts `withKit = true`: the release builder composes the [kit](https://github.com/dispatchlabs-ai/dispatch/blob/v0.12.2/packages/kit/README.md) of starter agents and skills under the company tree, appends `agents/ROLE/company.md` to that kit role, fails on a company file at a kit path unless `kit.json` declares the replacement with a reason, and records the kit in `release.json` and `share/NAME/kit.json`. Releases built without it are unchanged.

## [0.8.0] - 2026-11-12

- `publishReply` accepts optional `details` (label and text): kept on the background-reply entry and in the model message, so the replying agent reads them, and projected on the chat message with the reply's time (`at`) so clients can show them collapsed.

- Run exactly one Pi Durable version per state root. `stateRoot/.runtime.json` records it under a lock: an older runtime refuses to open stores, and any other runtime first closes every live process of another version that owns stores there, waits for all of them, and only then selects itself; interrupted session work is resumed on the selected runtime afterwards. The CLI and `run`/`ChatService.open` (`runtimeRoot`) share the check.
- Let ordinary sessions follow the selected release instead of stranding on the one that created them: owners exit after `ownerIdleMinutes` (default 60), an idle owner with another identity is replaced, a busy owner is joined only when it differs in definitions and not in host configuration, and changed definitions apply once saved work is idle (unfinished work continues with its stored conversation configuration). `--update-definitions` and `--replace-owner` are no longer required.

- Abandon a gateway model request whose stream shows no progress for 3 minutes (minimal/low), 5 minutes (medium) or 10 minutes (high thinking) and let Pi's retry send a fresh one. Stalled Codex requests previously waited for the gateway's 900-second upstream limit; xhigh/max and unstated levels keep that limit. Empty or whitespace-only deltas are not progress (stalled requests streamed such tool-call argument deltas for 15 minutes).

- Patch the packaged Claude Code provider so replayed requests keep signed thinking from earlier assistant turns. Claude Code's history replay dropped it at every tool-use boundary; the same upstream revision is retained with one source patch.

- Avoid sorting entry payloads during saved conversation discovery and selected-history polling, reducing large-history loading cost without truncating history. Catalog entries report chat-index registration and originating transport.

- Restrict bookkeeping termination to the immediate native answer/continuation/status-only sequence, so earlier progress cannot suppress findings after work.

- End status-only completion bookkeeping through native tool termination after a delivered answer, without suppressing unfinished work or new input responses.

- Expose read-only task/submission sidebar states without fetching conversation transcripts.

- Always steer active work for ordinary user chat input at native boundaries; keep internal peer/schedule policies and explicit Stop unchanged.
- Use released Pi 1.5.2 for native Claude Fable 5.2 metadata, thinking levels and pricing. Preserve the Claude Code provider source pin, existing release pins and native session state; live discovery selects the current Fable model. Move Chord foundation types to their public subpaths.

- Make ordinary CLI sessions detached shared owners in their exact native state; discover safely, preserve native receipt/drain/history/replay, and recover existing work without another prompt.
- Project native input/continue submission lifecycle in live and retained chat snapshots, distinguishing stopped turns from tool or request narration.

## [0.7.0] - 2026-11-09

- Bind local commands atomically to expected installation metadata and render retained prompt answers on request replay without resubmitting.

- Share one supervised native owner with CLI and Backend clients; preserve native receipts, Stop, recovery, attachments and tool observations. Add explicit multi-adapter reply routing and conversation-only schedule policy.

- Match JSON-encoded native SQLite tool-task kinds in read-only projection, restoring live task state and retained nested call identity without acquiring ownership.

- Port reviewed native chat improvements: installation-scoped routing and read-only catalogs, retained tool traces and UTF-8/image input/recovery through local and central workers; refresh current shadcn Web compositions.

- Prepare public npm metadata and the complete reusable runtime closure with dependency-order archives and a separately authorized publishing path.

- Export the shared public native message projection for live and saved-history adapters, retaining errors/commentary/timestamps.

- Expose supported host-model, settings and read-only watch-reader subpaths; trusted provider-only hosts no longer require a gateway.


- Align the remaining terminal UI dependency to Pi 1.5.0 and refresh shared locked build inputs alongside Remote and Observer. Web retains its separate Pi 1.4.0 pins. Existing alpha archives and installed runtimes are unchanged.

- Record accepted portable-agent principal, capability, conversation and package
  goals, with linked Remote, Fleet and Slack scope and Pi-based publishing
  guidance; this documentation does not implement or release those additions.

- Run the on-demand launcher and service from their configured host directory,
  so provider subprocesses survive removal of the caller's directory. Watch
  reports a settled unanswered turn as Not answered with its native reason.

- Allow trusted host-owned native Pi provider factories in the service and
  on-demand CLI, including stable aliases for existing agent model selections.
  Package a pinned experimental Claude Code subscription provider separately
  through Nix; keep credentials with the official CLI and preserve native tools,
  state and upstream billing guards.

- Preserve the caller's abort signal across authenticated gateway requests and
  retries, including after response headers arrive and temporary requests expire.

- Include native queued/placed receipt states in handoff progress and distinguish
  requested changes from verified work. Suppress progress during cancellation
  and publish one stop confirmation after native work drains. Acknowledged stops
  settle without a redundant model round; empty acknowledgements do not terminate.

- Keep chat models available in provider pools when another model type shares
  the same ID.

- Accept renewable authorization callbacks for gateway catalog and inference
  requests, including provider pools; refresh once on an authentication rejection
  before admission, with cancellation and same-origin credential confinement.

- Record explicit Stop in unfinished request summaries, including owned children
  and paused-store recovery. Preserve completed requests and ordinary suspension;
  prevent cancelled input from reopening a request while abort takes effect.
- Finish native cancellation before acknowledging Stop even after a worker has
  exited or exceeded its cooperative cleanup deadline.
- Retain the actual Stop input for thread cleanup recovery and acknowledgement
  identity, preserving the thread's originally selected agent.

- Share durable thread-process supervision across delivery adapters; carry terminal
  workflow status explicitly without changing existing Slack routes or identities.

- Compose optional immutable Fleet application releases; allow isolated native
  tools to use host-supplied Pi Storage and execution environments.
- Support one exact root-owned persistent workspace bind for fleet recovery,
  retaining default disposable-workspace behavior for other installations.

- Select `factory.yaml` defaultAgent for new CLI sessions and retain the initial selection when resuming.
- Apply trusted host bindings recursively to private workers; accept broker-backed workspace transports.

- Let direct CLI installations select a trusted artifact source factory so
  files on an authenticated remote computer use the native publication path.

- Hide Watch's scrollbar when the content fits; show it while scrolling longer
  session lists, histories and details.

- Open agent lists at the first conversation and retain unassigned or unavailable
  agent hosts in the full list on narrow terminals.

- Make Watch readable during long runs: keep the latest public update and current
  activity visible, group and pair tool calls/results, add searchable history,
  an error filter, mouse navigation and a responsive agent sidebar.

- Discover direct and nested native service stores as well as on-demand sessions,
  so the shared terminal watcher can serve different company applications.

- Add a separate read-only terminal watcher for local application sessions,
  with process discovery, agent activity, navigable history and matching tool
  results. Viewer exit leaves execution untouched. Nix application releases can
  add this companion while retaining an explicitly pinned execution runtime.

- Yield peer-work waits to queued steering and allow explicit steering messages
  for corrections to active instances, preserving ordinary follow-up delivery.

- Support one editable workflow status and atomic returned-result handoff to the
  supervisor. Retain a stable request identity through follow-ups.

- Publish new public workflow evidence from all participating sources, deduplicate
  repeated milestones, and route quiet heartbeats to an optional editable status
  sink. Preserve narration timestamps and provider commentary labels; suppress
  stale reports while human steering is queued and seed upgraded live cursors.

- Use Pi 1.5 for native execution and transport integration; upgrade the runner and adapters together. Preserve TypeBox tool schemas through a direct dependency.

- Preserve each conversation's exact extension selection when installing host
  summary and reference tools on reopen; registry-only worker capabilities no
  longer become enabled on coordinators or other saved roles.

- Add `wait_for_agent` for existing instance-message assignments, following native
  child ownership and peer handoffs through settlement without model polling.
  Expose recipient capabilities in discovery and drain admitted peer work before
  on-demand CLI exit. Preserve independent lifetimes and distinguish idle work
  from successful acceptance; expose the trusted session path to inspection tools
  and packaged workflow references to every on-demand participant.

- Add opt-in request completion records with Pi Durable's native end-of-answer
  continuation. Preserve the original goal and remaining work through follow-ups,
  compaction and recovery; require a current completion or explicit input/cancel
  assessment before a model answer can end the run.

- Expose configured delegates through `list_agents`, with model/thinking,
  declared tools, host catalog pricing and observations from retained receipts.
  Return child-subtree usage and elapsed-time receipts on delegated results
  without duplicating native usage accounting; retain selection rationales.
  Pricing is estimated and returned answers are not quality verdicts.

- Add opt-in digest-pinned disposable development desktops with host-owned release
  bindings, streamed native tools, verified source checkpoints, explicit cleanup,
  and on-demand CLI recovery through the original runtime and definitions.
  Keep packaged workflow references available through a bounded read-only
  resource tool, and stream checkpoints through the live guest filesystem.

- Use native terminal submission/loop outcomes for exit status; an earlier
  recovered provider error no longer turns completed work into a failed command.

- Separate summary output allowance from compaction trigger reserves without
  modifying Pi Durable. Preserve the working context and model/thinking, recover
  incomplete summaries through smaller sections, and keep summary work, usage,
  provider retry deadlines and cancellation in native owned tasks.

- Observe separately hosted workflows with native durable progress tasks, atomic
  reply queuing, milestone updates and optional regular progress reports.

- Expose native compaction budgets and failed-run inbox policy in service
  configuration. Add same-conversation manual compaction and report held input,
  compaction progress and failures without resubmitting work or resetting state.

- Pin agent releases to patched Node 24.22.1 and patched shared TLS, Brotli and
  c-ares dependencies; expose the same runtime toolchain for application builds.

- Add model-free native tool workers/proxies, host definition preparation and
  per-input authenticated knowledge gates.
- Compose optional Slack and separately locked business dependencies in agent
  Nix releases; export the native tool launcher.

- Detach retained-artifact results before native transactions settle so
  deduplicated publication and explicit delivery retries return usable metadata.
- Retain documents/images independently of workspace lifetime; expose scoped
  downloads and native delivery receipts across clients, including owned children.
  Add explicit failed-delivery retries without regenerating bytes. First adoption
  requires an idle definition migration.
- Make company instruction provenance definition-root-relative so changing a
  release store path does not invalidate unchanged definitions. Preserve absolute
  target-checkout guidance and explicit idle migration for changed definitions.
  Earlier absolute-path fingerprints require a one-time explicit migration.
- Add a focused Nix Runner package and shared agent-release builder with copied
  definitions, source provenance and build-time catalog loading. Agent repos own
  locked composition; hosts retain secrets/state. The on-demand CLI isolates
  named session stores and uses the terminal client without calendars/listeners.
- Allow terminal hosts to include instance-message recipients in the same
  process without starting their autonomous schedules.
- Manual Linux x86_64 qualification observed parallel streaming processes,
  retained native skill calls/results, history reopening and same-store owner
  rejection. Linux x86_64 and macOS arm64 packages built; other platforms and
  live provider/business workflows remain unqualified by this work.

- POSIX owned process groups with concurrent IPC, enforced tree termination and paused-store cancellation cleanup.

- Move Gmail implementation and its MIME dependencies into `@dispatch/email`.
  Retain an asynchronous `@dispatch/runner/gmail` compatibility entry point;
  installations must include the email package. Email owns sending enablement,
  general outbound tools, uncapped content handling and native delivery recovery.

- Add agent-local cron/timezone schedules with explicit missed-run and instance
  policies, optional expiry, native timer recovery and idempotent admission.
  Expose next/last occurrence and native task state through the service/CLI.
  Waiting timers do not block idle definition updates; existing work survives
  schedule edits and disablement. No external scheduler or concurrency cap.
- Manual macOS/Node 24 observation verified timed synthetic inputs, multiple
  schedules, existing-instance admission, latest-only offline recovery, unchanged
  restart identities, disabled/re-enabled timers, expired activation, and Eastern
  DST calculations. Killing the owner after submission but before receipt recording
  recovered the same input and conversation. These are bounded mechanics checks,
  not an automated suite or a claim about financial side effects or all crash modes.

- Read HTML-only mail without loading remote resources; prefer plain-text
  alternatives and send safe rendered HTML plus plain-text fallbacks.
- Download authenticated-message attachments into private per-message storage,
  expose manifests to native file/document tools, and add `email_attach` for
  user-requested reply files. Preserve file hashes, native turn recovery and
  sender-only delivery, with no automatic execution.

- Reconcile uncertain Gmail sends by a stable delivery header in the Sent thread,
  rather than an RFC Message-ID which Gmail can rewrite. Document alias-sender
  filter conditions to keep sent replies out of the catch-all label.

- Add an optional Gmail adapter with alias/thread/sender conversation bindings,
  authenticated sender restrictions, native durable admission and final replies,
  labeled incoming/sent mail and uncertain-send reconciliation without blind
  resending. Reply-all and unsolicited background email are excluded.

- Pass installation model-retry policy through to stock Pi Durable, with sustained
  capped backoff, optional jitter and native pending-retry details in snapshots.
  No replacement task loop or workflow resubmission is introduced.

- Add opt-in `clones: true` and `clone_agent` for parallel coordinator assignments.
  Children inherit the stored native agent configuration without copying history
  or widening tool filters. Native ownership and stable submissions preserve
  cancellation/recovery; domain instructions own QA expectations and acceptance.

- Document the accepted agent-local scheduling design and proposed API. Cron,
  timezone scheduling and the `schedules` field remain unimplemented; existing
  triggers and live installations are unchanged.

- Add opt-in service-local messaging between independent top-level instances,
  native replay-safe delivery/outcome receipts and optional replies. Recipients
  retain their own configuration, host adapters and cancellation lifecycle.

- Add an independently installed agent service, a private Unix-socket client API
  and CLI, optional transport adapters, and separate runtime/definition pins.
  Share one native owner across clients and publish conversation-list changes.

- Document installation-owned runtime dependencies and separate company definition checkouts, including immutable deployment and native schema migration boundaries.

- Upgrade the runner's Chord, Pi AI and Pi Durable dependencies to 1.4.0.
  Declare explicit delta-only document checkpoint policies and use native durable
  sleeps for schedules and handoff progress, preserving existing checkpoint shapes.
  Opening SQLite upgrades its schema to version 2; back up closed stores before
  upgrading because Pi 1.3.0 cannot reopen them. Published alpha.4 is unchanged.

- Accept an optional application-owned Storage factory in headless, chat and
  individual-agent entry points, including remote SQLite stores. Preserve the
  default local storage path and working-directory ownership checks.

- Run continuous terminal work in the selected named conversation, retaining the
  initial goal and native loop checkpoints across restarts. Each final answer
  advances to the next pass; `pause_loop` records an explicit blocker. Preserve
  suspended work and reject accidental single-turn or different-session reuse.

- Supply repository `AGENTS.md` instructions to every directory-defined role and
  refresh target-repository guidance before model requests. Add an explicit saved
  working directory and native foreground delegation to named agents.

- Run natively on Windows with automatic private state/configuration ACLs and
  built-in Credential Manager access. Use the same terminal workflow without
  WSL, administrator privileges or an additional native runtime. Strip helper
  credential environment variables case-insensitively on Windows.

- Secure new and existing conversation directories with owner-only POSIX modes
  before opening SQLite, including databases, sidecars and status files. Reject
  unsafe file links and ownership. The subsequent Windows implementation above
  replaces the initial Windows rejection.
- Render terminal control characters as visible escapes in streaming responses,
  completed answers, history, diagnostics and returned errors. Preserve the
  original conversation text in storage and keep ordinary Unicode, tabs and
  newlines readable.

- Withhold raw chat-provider error details before durable storage while preserving
  Pi retry and context-overflow categories.

- Add optional host-owned API-key sources and terminal setup: native stores,
  external vault helpers, session-only input and explicit environment use.
  Source metadata stays outside the project, and native/helper failures do not
  fall back to plaintext. Helpers resolve on demand; OAuth storage is separate.

- Add opt-in company and agent skill catalogs with on-demand text reads, scoped
  IDs, startup snapshots and definition/content revision tracking.
- Add a direct streaming terminal client with named persistent conversations,
  one-shot prompts, history and interruption recovery.
- Distribute an integrity-pinned runner-only source snapshot for the standalone
  agent scaffold, without requiring checked-in archives or npm publication.

- Accept the native Pi `max` thinking level in agent definitions.

- Extract standalone directory definitions, native schedules, shared conversations
  and private handoffs into `@dispatch/runner` on Pi Durable 1.3.0.
- Add headless adapter lifecycle, existing-host attachment and domain origin
  initialization while preserving configurable native persistence identities.
