# Host and client contract

A host owns execution and the conversation store. A client lists agents, creates
or finds conversations, sends input, observes changes, reads receipts and explicitly
stops work. Clients never start, replace, upgrade or reopen an execution owner.

For a complete copyable application, begin with [Build your own agents](create-agents.md).
This page is the reference for host settings, client operations and network access.

## Provider setup

The [provider setup commands](providers.md), available since 0.20.0, save native
provider IDs or trusted factory bindings in `host.json`. `serve` and clients
discover that file from the project directory; `--config` selects a different file. Without a file,
the local launcher still derives built-in providers from the agent definitions.
For local socket hosts, `--state` derives another store/socket pair and `--socket`
selects an explicit socket. `--demo` retains its separate synthetic setup.

`startService` owns one shared set of provider resources across all its model
consumers and channel adapters. A binding's optional `process` launches a local
server, checks readiness and cleans up on shutdown or owner loss. Direct callers
of `connectHostModels` must close the returned connection. Setup remains local
administration and does not change the conversation command/watch contract.

With `"updateDefinitions": "live"`, ordinary chats use the deployed agent’s role, skill catalog and selected extensions whenever Pi prepares a request. The host refreshes their model, thinking level and instance-messaging selection when it opens the store. Other conversations, including named workers, keep their own configuration. Use this mode when deployed agent definitions own chat configuration.

When preparing a request, Runner shows only the current values of the
conversation’s role, skill catalog and repository instruction sections.
An update replaces the previous text even on providers that replay system
messages in order. Deleting a section removes its earlier text from the
request. The saved transcript, tool declarations, results, user messages and
queued work are unchanged. Summaries may still describe earlier plans.
Runner distinguishes those plans from authorized commitments. Check the
[definition update policy](upgrade.md) when a busy agent retains its previous
configuration.

## Start a host

For a local application with a root `agent.md` (or `agents/NAME/agent.md`), install
Runner and run `npx dispatch serve`. The launcher selects the definitions' built-in
Pi providers, uses saved sign-ins or API keys from the host environment and saves native work
in `.state/`. `npx dispatch chat` connects from the same application directory.
Use `--state DIRECTORY` on both commands to select another store. No JSON file,
application entry point or Nix environment is required. See the
[quickstart](../../../docs/quickstart.md).

Sign in with `npx dispatch login openai` before starting an OpenAI host, or supply
a provider API key. See [sign-in setup](sign-in.md).

For explicit custom provider, MCP, channel or network bindings, use `run({root,stateRoot,models,...})` from application code, or keep a `host.json` beside the definition and start `dispatch serve --config host.json` or `dispatch-service host.json serve`.

```json
{
  "modelProviders": [{
    "module": "@dispatch/runner/local-provider",
    "export": "localProvider",
    "args": ["openai"]
  }]
}
```

The CLI defaults `root` to the configuration file's directory, `cwd` to `root`,
`stateRoot` to `.state` beneath `root`, and the local socket to a private path
for that store. Use the same file with `dispatch chat --config host.json`.
An HTTP-only host opens only its configured network listener. Override `root`,
`cwd`, `stateRoot`, `socket`, `gateway.credentialFile`, `usersFile`, or `storage.urlFile`/`caFile` with a path relative to
the configuration file, an absolute path, or `~/` for the host account's home.
To store native Pi Durable state and artifacts directly in PostgreSQL instead of
local SQLite, install `@dispatch/postgres` alongside `@dispatch/runner` and set
`"storage": { "type": "postgres", "urlFile": "...", "prefix": "my-app" }` (optional
`"caFile"` and `"artifacts": "postgres" | "local"`).
Programmatic callers of `startService` continue to supply explicit absolute paths.

The binding above uses a saved sign-in or the selected provider's environment
API key. Existing `@dispatch/runner/environment-provider` / `environmentProvider`
bindings stay API-key-only. Application-owned provider bindings remain supported;
a gateway is optional. Run login as the host's OS user.
The socket's directory must belong only to its account (0700); the socket is 0600.
Runner creates an absent directory with those permissions. Keep it outside shared
`/tmp` itself. `root` contains application-owned `agent.md` or `agents/`; `cwd` is explicit tool
authority, not a sandbox. Defaults discover all agents. `names` selects a subset.
One definition is the default; with several, clients choose an agent or the
optional `factory.yaml` selects `defaultAgent`.

For MCP tools, configure `mcpServers` here and select named connections with
`mcp: [name]` in each agent's Markdown frontmatter. The host connects them before
recovery; callers use the existing client contract. See [MCP connections](mcp.md)
for stdio/HTTP settings, authentication and lifecycle boundaries.

Start and stop this process with your application supervisor. SIGTERM/SIGINT
close it gracefully and preserve unfinished native work. Restart with the same
state and configuration to recover. Pi and the store owner lock prevent a second
writer. A failed connection never triggers replacement or writer takeover.
Before restarting during active work, `status` reports `restartSafe` (and per-task
`replay` / `restartSafe`), and `dispatch-service host.json drain restart` waits
until no restart-unsafe tools, scheduled programs or busy adapters are in
flight. It does not wait for restart-safe model turns, evaluations or parked
tools to finish. It does not pause intake.

An application may call `serveService(host.service, socket, host.adapters,
{stateRoot})` after `run()`. Closing that listener disconnects clients only;
the application still closes its host. The JSON launcher uses these same APIs.

## Recovering interrupted requests

Runner now retries transient model failures on the same native submission by
**default**, including [scheduled prompts](schedules.md). Pi stores the next
attempt before sleeping. Backoff starts at two seconds, doubles to a one-minute
cap and stays capped. `snapshot` shows `retry.at` in epoch milliseconds. A
sleeping retry is busy but restart-safe. Stop cancels the work; disconnecting a
client or shutting down the host does not. No client needs to resubmit input.

To limit retries, set `"retry": { "maxRetries": 3 }` in the host configuration
for three retries after the first attempt, or `"retry": { "enabled": false }`
for none. The default `"persistent"` uses the largest safe integer count.
`baseDelayMs`, `maxAgentDelayMs` and optional downward `jitter` tune the wait.
Programmatic hosts can override the native retry settings directly.

Model retry doesn't reopen terminal submissions or restart paused, failed or
cancelled loops. A held follow-up stays queued under Pi's `afterFailedRun`
policy (default `keep`); a later input can release it. Stop withdraws ordinary
queued input, not [instance messages](instance-messages.md) explicitly queued
with `onAbort: "keep"`. This includes self-continuations, replies and questions.
They can run with a later input. Stopping a sender does not stop work already
admitted by an independent recipient.

On a drained or fenced single-chat store, `savedSelfMessage` from
`@dispatch/runner` checks a queued or placed input against its original
same-chat delivery task and the native inbox or entry. It does not authorize
execution, establish settlement or cover messages from other chats.

The application supervisor must restart the **same owner** with bounded backoff
if the process exits, including on failed provider discovery. Confirm the old
process has exited first. Fix persistent configuration or access errors; don't
replay the last prompt. For [private provider errors](credentials.md#provider-error-privacy),
registered local providers and gateway connections retain transient retry signals.
A trusted custom factory without `credentials: "local"` owns its error handling;
use `withPrivateProviderErrors` to opt in.

To verify recovery, use a disposable host with a synthetic provider and no
external tools. Return a temporary model outage until the one-minute cap.
Restart mid-sleep, check the deadline and submission ID, restore the provider
and verify one answer. Repeat with Stop and confirm no further model call.
With a one-retry limit, queue another input before exhaustion. Leave it idle
through a sweep, restart and confirm `status` still shows the held input and
Stop withdraws it without inference.

Older local SQLite hosts could close a chat with held input and omit it from
recovery. At startup Runner checks each indexed chat absent from the reopen
list once, read-only. A queue with no unfinished tasks appears in `status` as
`paused`, `held`, busy and restart-safe. This check does not create a host,
load a model for the chat or change the reopen list. A later ordinary open
replaces this observation. Custom storage and attached hosts are unchanged.
If a store cannot be verified, or has unfinished tasks without a reopen mark,
`status` and drain report an error rather than certifying idle. Runner refuses
to open the unverified chat or cancel the whole service. Stop a separately
verified chat by its exact ID if needed. New SQLite chats get a reopen mark
in the same commit as their index entry, so recovery can finish creating them.
A missing file with no mark on an older installation could also be lost data.
Check the host log and the [closed backup](upgrade.md#recovering-across-pi-versions)
before continuing. Do not use `receipt` or `snapshot` to discover dormant work on a
running service: they can activate a chat.

A reopen mark is not proof of identity. Before recovering a local SQLite chat,
Runner checks its stored ID, source, owner, visibility and delegate against the
index. A mismatch blocks opening, reading scheduled receipts, adopting an
origin and stopping that chat. A refused Stop has not cancelled the work.
Preserve the database and its logs for reconciliation. A missing marked file
can still look like interrupted creation; the mark cannot rule out data loss.

To check an upgrade, repeat the failure above on the older host. Leave another
chat generating and close cleanly. On the new host, check `status` twice across
a restart before any chat lookup. Only the interrupted turn should recover;
verify the original held IDs and no extra calls or chat-open callbacks for
the dormant chat. On a separate copy, substitute a different held chat’s
file. Check that status, reads, Stop and bulk cancellation refuse it without
changing either store. On the intact copy a different user must not see or
stop the chat. Stop as the owner, restart and verify the ordinary input
remains aborted. Also interrupt creation after the index commit but before
first open. On restart, retry the same key and check for a single chat.

Before recovery, restore the catalog for both current definitions and saved
work. A missing pinned model prevents activation rather than failing the
submission. With `resume: false`, reading receipts or snapshots and calling
`cancelService(service, chatId)` need no model. The optional exact ID includes
an owned chat missing from an older host's reopen list; cancellation still
covers **all** stores in that service, including verified dormant queues.
For one chat use `service.stop(chatId)`.

For outbound polls use `service.observeOpen(chatId)`, not `snapshot` or
`watch`. It never resolves a chat, starts scheduling or extends the idle
clock. A live frame comes from that exact open host. `false` means absent or
paused here, `"idle"` means an enabled scheduler with no unfinished tasks or
submissions at inspection, and `null` or an error means unconfirmed. None
proves a previous executor stopped. A settled store can close while its
saved history stays on screen. Real watches still keep their store open.

Attach listeners before `resume()`. They run on activation, not on suspended
inspection. A live wait, submission, compaction or instance message can start
native work before `resume()` and requires its models. Direct users of native
handles must respect the same ordering.

For a recovery check, interrupt a compaction or handoff before it finishes,
change the live definition and omit the old model. Check that execution stays
paused, even with a chat-open listener. Restore the old model and confirm the
original task finishes. Repeat with an unavailable message recipient, then
with Stop instead of recovery. Close while a calendar or peer is admitting
work and confirm the original request ID recovers once, without a faulted
writer. Shutdown keeps reopen marks until a later idle sweep verifies settlement.

### Parked local recovery

For a supervised handoff of one manual SQLite agent, use `openParked` from
`@dispatch/runner`. This is not a read-only probe. First exclude other
owners and launches, preserve the original state and take independent custody
of new requests and Stops. Opening may migrate stores and checkpoint tasks.
Use canonical absolute paths, the existing definitions, tools, roster and
models, an owner abort signal and at most one adapter with `prepareParked`.
Do not use this path for schedules, coding environments, peer messaging,
background scanners or workers. Normal `run` startup is unchanged.

1. Compare `host.head` with the original agent, stores, active work, held
   inputs and intake position. Verify old effects at their destinations.
   Keep private snapshots out of logs. Do not proceed on uncertain ownership,
   an unresolved Stop or work that must stay paused.
2. `await host.start(canRecover)` connects tools and delivery, then resumes
   the whole saved execution set. It can send replies. It does not subscribe
   to new messages or start a listener. Check actual progress independently.
3. `await host.startIntake(canRunAndAdmit)` releases intake and returns the
   service operations for the authenticated listener. Intake can start before
   this call returns. Both predicates must check current permission
   synchronously. On revocation abort the owner signal immediately. Observe
   `host.signal` for connection or lock loss; already issued effects may finish.
4. To hand off again, gate the listener including connected clients. Call
   `await host.sealIntake()` and verify its last complete position. It joins
   admissions, not controls, observers or pending replies. Keep receiving and
   reconciling Stops independently. Drain the remaining handlers and await
   `host.close()` to suspend, not cancel. On failure reconcile before reopening;
   never infer an empty queue or a safe rollback from a dropped connection.

## Run reviews

Start the SQLite host with `DISPATCH_EVAL=1 npm start` (or `DISPATCH_EVAL=1 npx dispatch serve`). Each answered or tool-terminated working run queues a background review. Unset the variable or set it to `0` to disable new reviews. Failures and aborts in the working agent do not trigger Pi's `afterRun` hook.

To review a retained request, run `npx dispatch review --agent NAME --submission ID` in the application directory. Supply `--config HOST.json` to select a host configuration. This local administration command needs read access to the source SQLite store and a configured model connection. Older continuations and tool-terminated runs require their recorded hook boundaries.

The evaluator uses the owning agent's model connection in an independent, read-only session. It reviews the run's instructions, submissions, messages, calls, results and task outcomes through the completion boundary. The console prints the assessment and the path to `review.md` under the agent's private `evaluations/` directory. The same directory holds the redacted evidence and the evaluator's native session. Long traces are read in sections sized for the model and synthesized from completed evidence notes. A partial model answer cannot finish a review or trigger an action. Repeating the command retrieves the saved result for that instruction revision. A revised evaluator prompt produces a separate assessment. Each new evaluation consumes model tokens.

### Choose what happens after a review

An application can select a review policy once in its host file:

```json
{
  "onActionableReview": {
    "openDraftPR": { "repository": "example-org/example-agents", "paths": ["agents", "skills"] },
    "onPROpened": { "notify": "./notifications.js" }
  }
}
```

With `DISPATCH_EVAL=1 npm start`, draft publication groups the completed reviews of a top-level run and its task-owned descendants. The top-level action waits for admitted worker reviews and makes one decision for that request. A later turn in the same conversation has its own decision. Private reports and custom completion handlers remain per run.

The proposer compares material findings with the current default branch and the actual diffs of open PRs targeting it, including contributions from forks. It reads changes inside the configured source paths. Reusing a PR requires citing a changed line and explaining what it covers. The publisher requires Git and GitHub CLI access to the selected repository with Contents and Pull requests write permissions. It checks the edits against the source and runs `git diff --check`. Its only branch write is creating a new `dispatch-eval/…` reference, and it opens a draft against the default branch. GitHub credentials with Contents write may have broader permissions than this operation. Repository-level rules can restrict that credential independently. Source files provide evidence to a proposer with no shell or publishing tools. Choose the application paths it may edit. A compatible GitHub plan is required for native drafts.

Set `onActionableReview.paused` to `true` and restart the host to hold publication and its notifications. Private reviews continue and pending top-level actions remain durable. Clear the setting and restart to resume.

The optional `notify` setting names an application module (relative to the app root) or an installed package. Its default export is the same recipient-bound [notification destination](monitors.md) used by monitors. It receives a stable event ID and the confirmed HTTPS draft PR link. Returning a provider receipt records delivery. Omit `onPROpened` for proposals without notifications, or omit `onActionableReview` for saved reviews only.

A custom policy can set `"onReviewComplete": "./review-completed.mjs"`. Export a default function conforming to `ReviewCompletedHandler` from `@dispatch/runner`. It receives the agent, stable review ID, run boundaries, private report path and text, coverage status, and an abort signal. The host saves its receipt after the handler returns. Use the review ID as the idempotency key for external effects.

For a retained review, use `npx dispatch review --agent NAME --submission ID --prepare` from a Git checkout to inspect an offline patch privately (without the current open PRs), or `--actions` to run the configured handlers and publisher. Repeating `--actions` recovers the saved proposal and notification receipts. The command without either option displays the assessment. Publication receipts live under the top-level report’s `actions/` directory. A private preparation uses its own `preview/` directory.

## Shared clients and company compositions

The optional [MCP connector](../../mcp/README.md) exposes these conversation
operations to MCP clients over stdio or authenticated Streamable HTTP. It uses
`AgentClient`, keeps native conversation/request identities and never starts a
second owner. An agent can select that connection to ask another agent in the
same host. See the connector guide for tool names, authorization and continuation.

```js
import { connectClient } from "@dispatch/runner/client";
const client = await connectClient({ socket: "/srv/example/run/agent.sock" });
const chat = await client.create("helper", "custom-client", "thread-1", "Question");
const watch = await client.watch(chat.id, snapshot => console.log(snapshot));
const turn = await client.submit(chat.id, "Hello", "request-1");
const receipt = await client.wait(chat.id, turn.submissionId);
await watch.stop();
await client.close();
```

`run().client` uses this exact API in process. `connectInTerminal({client,agent})`
can display an embedded client without becoming a host. For a separate process:

```sh
dispatch-agent --socket /srv/example/run/agent.sock run --agent helper --session main
dispatch-agent --socket /srv/example/run/agent.sock run --session main --prompt Hello --request-id request-1
dispatch-agent --socket /srv/example/run/agent.sock run --session main --history
```

A session key finds the same conversation, including after a host restart or
a change to the default agent. `--agent` scopes that lookup. `--history` never
creates a conversation. One-shot CLI commands print request and submission
identities and return a nonzero exit status on failure. Untrusted terminal
control characters are rendered as visible escapes; stored text is unchanged.

Use `dispatch-web --config host.json` to connect Web to the same host as `dispatch chat --config host.json`. Both clients use the same socket or service URL. An HTTP host bound to loopback can use its own listener port and token file in this configuration.

Web's Backend connects with `openServiceRuntime({socket})`. Web does not launch
owners or import agent definitions. A channel adapter may map its external thread
key to the same chat. Sources are open strings; adding a client requires no Runner
source-code change.

### Shared human identities

Set `"usersFile": "users.local.json"` in the host config to enable a private application roster. Each record links authenticated channel identities to a stable person and lists the agents they may contact. Keep real rosters and Markdown private.

```json
{
  "users": {
    "riley": {
      "name": "Riley Example",
      "agents": ["helper"],
      "contextFile": "users/riley.md",
      "identities": [
        { "channel": "local", "handle": "riley" },
        { "channel": "slack", "scope": "TEXAMPLE", "handle": "UEXAMPLE" },
        { "channel": "imsg", "handle": "+12025550101" }
      ]
    }
  }
}
```

Use the operating-system login for Pi chat and the signed-in loopback Web client on an owner-private socket. For a hosted Web participant, link `{"channel":"web","scope":"https://chat.example.com","handle":"riley"}` to the account verified by the Web authorization module. A shared service bearer alone identifies an installation. Slack uses the authenticated workspace/member pair. Messages uses the sender handle and checks all remote participants in a group.

A missing or ambiguous configured identity prevents admission on these human channels. A missing or malformed roster fails host startup. Agents, schedules and machine clients retain their own provenance. The agent's tools remain in its definition. The roster supplies attribution and prose guidance for agent judgment. Existing installation-level read access still applies to trusted clients.

In an application tool, `await requirePrivateUser("riley", api, ctx)` verifies
that the current run includes an authenticated direct input from Riley and
that the conversation's human messages are private to Riley. Import it from
`@dispatch/runner` and supply the roster ID from application policy. The check
uses the attribution recorded at admission and rejects owned child conversations.
Pass a fourth argument for a custom Runner namespace.

`contextFile` is optional and relative to the roster. Edit the Markdown to change the guidance on the next model request, including a tool follow-up. Restart the host to apply roster changes. Public messages retain the sender name and ID; private notes are supplied to inference separately.

A private adapter can enroll its own service account under the owner's roster
record in `privateDelegates`. Each entry maps a unique delegate ID to
`{name, agents, credentialSha256}`. Supply the lowercase SHA-256 of a dedicated
high-entropy credential held by that adapter. Over the owner-private socket,
create a chat with source `delegate` and origin `{delegate: id}`. Submit with
the same source and `{channel: "delegate", handle: id, credential}`. A grant
authorizes private reviews for the listed agents. Application tools that accept
this authority call `requirePrivateAuthority`. Keep `requirePrivateUser` for a
human-only decision. Each admitted turn records the delegate and its owner
separately. Removing the grant and restarting prevents new delegated inputs;
previously admitted work retains its original attribution.

### Interactive terminal UI

The intro advertises agent and conversation selection. Chat messages expose
optional `thinking`, and snapshots expose `partialThinking` for the native live
generation. These are provider-visible summary text, separate from commentary
and answers; redacted blocks and opaque replay signatures are excluded. They
remain in the saved native transcript and require no client-side history store.
A model may return no summary even when thinking is enabled.

Runner 0.16.0 connects Pi's editor, Markdown, scrolling and pickers to
`AgentClient`. It runs as one foreground client of the host that owns execution.

| Command | Behavior |
| --- | --- |
| `/new` | Create a conversation with the selected agent |
| `/chats` | Search and open retained conversations |
| `/agents` | Choose an agent and open its terminal session |
| `/history` | Refresh the watch and scroll to the beginning |
| `/stop` | Cancel the selected conversation's owned work |
| `/reconnect` | Reconnect observation to the original host identity |
| `/retry` | Select an uncertain send and reuse its exact payload/request ID |
| `/help`, `/quit` | Show commands/shortcuts or disconnect |

Enter sends; Alt+Enter or Ctrl+J adds a newline. Up/Down browses input history.
F1 opens commands, Ctrl+P opens conversations and Ctrl+G opens agents without clearing the draft.
PgUp/PgDn and the mouse wheel scroll; Ctrl+Home/End jump to the beginning/latest.
Ctrl+O expands tool results and supporting details; individual tool headings are
clickable. Ctrl+Shift+F searches the transcript. Escape closes menus/search.
Ctrl+C copies a selection, closes autocomplete, or clears a draft, then exits
when empty. Ctrl+D exits from an empty editor. None of these keys sends Stop.

Full watch snapshots include retained history and messages from other clients.
Updates preserve the editor, scroll anchor and tool expansion; switching keeps
drafts and view positions per conversation. Tool completion/failure comes from
native results, not assistant narration. Retry/compaction errors and queued or
unanswered input remain visible. Catalog model metadata is not presented as the
effective configuration of an older conversation.

Reconnect never resubmits a mutation. A definite rejection restores the draft;
a lost acknowledgement retains the original request and payload for `/retry`.
A later rejection does not erase an earlier uncertain admission. On exit,
unresolved sends print their identities and text; inspect history before using
the same payload with `--request-id`. Quitting aborts client requests and watches,
while admitted host work continues. `connectClient(connection, signal?)` also
accepts cancellation during the initial connection.

One-shot prompts, `--history`, files, redirected input/output and `TERM=dumb`
use the existing plain path. Its interactive commands remain `/new`, `/history`,
`/stop` and `/quit`, and Ctrl+C disconnects.

## Authenticated network connections

A host may expose the same protocol behind HTTPS:

```json
"http": {"host":"127.0.0.1", "port":4320, "tokenFile":"/srv/example/secrets/client-token"}
```

Both HTTP token paths accept `~/`. Relative `http.tokenFile` paths use the host
working directory. A relative `tokenFile` in a URL client file uses the invoking
terminal's working directory.

Place TLS termination in front of this loopback listener. A single `tokenFile`
grants full operator authority over the installation's exposed catalog. For
multi-user hosted access, configure `"clients"` entries with distinct grants:
`"kind": "operator"`, `"kind": "web-bridge"` (with an origin `"scope"` so Web
forwards verified user identities), or `"kind": "user"` (bound to a single
enrolled `"userId"`). When `usersFile` is configured, each chat records its
`ownerUserId` and `visibility` (`"private"` by default; `"shared"` for
multi-participant channels); non-operator callers can only see and write their
own or shared conversations. Users with `"role": "operator"` in `usersFile`
retain installation-wide visibility. Clients may pass `"tokenFile"` directly in
a URL connection object as an alternative to `headers`.
For custom authorization use `serveService(service,{host,port,authorize},...)`.

```js
const client = await connectClient({
  url: "https://agents.example.com",
  headers: async () => ({authorization: `Bearer ${await readPrivateToken()}`})
});
```

HTTPS is required for network clients; HTTP is allowed only on loopback for local
composition. Redirects are not followed. For the CLI use `--config CLIENT.json`
with `{"url":"https://agents.example.com","tokenFile":"/private/client-token"}`.
Only the client needs this token; it never receives model credentials or state paths
as filesystem access. Hosted Web's participant authorization remains its own layer.

## Operations and wire format

`AgentClient` exposes `info`, `agents`, `avatars`, `list`, `find`, `create`, `submit`, `snapshot`,
`watch`, `receipt`, `wait`, `artifact`, `stop` and `close`. `command()` exposes
additional host operations including status, schedules, compaction and instance
messaging. Exact inputs/results are the exported `ServiceCommand` and
`ServiceResults` types in `@dispatch/runner/client`.

A running local SQLite owner can include `unanswered` in `status`: visible chat
IDs with no unfinished work whose latest root input or continuation ended
unanswered. These IDs do not count as busy or affect restart safety. Reading
status does not activate the chats. Older hosts may omit the field.

`agents` advertises `avatar: true` when definition artwork is available. `avatars`
returns those agents' IDs, image MIME types and base64 bytes, without filesystem
paths. It uses the same authenticated connection as the other read operations.
Clients of older hosts without that catalog field keep their placeholders or
explicit artwork bindings.

- `POST /v1/commands` accepts `{command,expected?}` and replies `{result}` or
  `{error}`. `command.method` selects the operation. Artifact bytes use base64.
- `POST /v1/watch` accepts `{id,expected?}` and returns newline-delimited JSON,
  `Content-Type: application/x-ndjson`. Its first frame and subsequent native
  changes are `{snapshot}`. A terminal observation failure is `{error}`.
  The stream has no automatic reconnect or history polling. Reverse proxies must
  permit long-lived streaming and disable buffering.
- Both routes use the same operations and expectations on Unix sockets and HTTP.
  Unauthorized network requests return 401; changed owner expectations or rejected
  content/capabilities return 409; malformed commands return 400. Unknown routes
  return 404 and a starting host returns 503.

Every owner exposes a stable `identity` or `stateRoot`. `connectClient` binds to
that value (or checks your explicit `expected`) and includes it on every request.
A reused socket/URL serving another installation rejects commands before effects.
Custom facades must supply stable metadata. Identity comparison is not authorization.

## Admission, observation and recovery

Creation keys and request IDs are caller-owned identities. A retry with the same
key/ID reattaches to native work. If transport fails after a send, admission is
uncertain: retain the request ID, inspect the receipt/history, and deliberately
retry the same request if needed. No client automatically resends a mutation.
A 409 describes this attempt; it cannot disprove an earlier uncertain admission.

Human input steers active work at its next native boundary. Internal agent or
schedule input can select follow-up semantics. Validated attachment bytes and
source metadata are retained with that input. The host checks image support
against the agent's authored model. A snapshot is a projection of native records,
not a second transcript. A closed watch does not mean the agent finished.
`wait` resolves to the durable submission receipt; `done` and `unanswered` are
terminal outcomes, with failure/cancellation details retained by Pi.

`stop(id)` cancels that conversation's owned work; it does not undo external effects
or cancel independent recipient agents. Closing a client or stream never sends Stop.
Closing the host suspends work for restart. Do not change definitions beneath active
work; configure `updateDefinitions` explicitly when changing authored definitions.

## Optional channel extensions

Install `@dispatch/slack`, `@dispatch/google-chat` or `@dispatch/email` alongside
Runner and configure their account routing. `run({adapters})` registers delivery
extensions before starting recovery. The JSON launcher accepts
`adapters:[{module:"@dispatch/email",optionsFile:"/private/email.json"}]` for a
module exporting `createAdapter`. Slack, Google Chat and Email all expose that
factory. Relative module paths resolve from `root`; package names resolve in the runtime
installation through normal ESM imports.

These integrations retain native inbox/outbox tasks for durable delivery, stop
acknowledgements and channel-specific effects. Their input drafts go through
`ChatService.prepareInput`, also used by ordinary client sends, before native
transactional admission. Trusted workflow continuations retain their atomic
request check; they are recorded as runtime evidence, not new human authorization.
Email serializes per-thread handling to preserve reply identity and attachments.
Account credentials, routing and delivery formats belong to each connector.
New CLI, web or other interactive clients need only the public client contract.

For a saved timed reply, `savedTimedReply` checks the watcher, its settled
input and wake entry in the running task's store. It returns the answer entry
ID and whether a channel input shares it, or `undefined` if the identity cannot
be verified. Messages checks this against its saved delivery keys, including
terminal tasks. A completed watcher alone is not evidence of a second send.
A conflicting send sleeps without a deadline; `status` lists it as unfinished
work, not a held inbox input. Inspect the original chat before using Stop.
