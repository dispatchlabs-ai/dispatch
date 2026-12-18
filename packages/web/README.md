# Web

Agent Chat's generic React UI, integrated with reusable Dispatch backend
operations. Public name: **Web**. See [design](DESIGN_GUIDE.md),
[use cases](USE_CASES.md), [usage](docs/usage-guide.md),
[HTTP contract](openapi.yaml) and [component notices](THIRD_PARTY.md).

## Review a session

Select a session in history. **Inspector** shows searchable tool calls and their recorded inputs, results, live progress and errors. Use **Errors only** to find failed calls even if a later retry succeeded. **Notes** shows retained task inputs and notes. **Run** links related workers, artifacts and identifiable conversations. The Inspector docks when there is room and opens over the conversation on narrow screens.

Search by title, agent, source, ID or date (`YYYY-MM-DD`). Use the filter beside search to find active work, open questions or unanswered requests. Archive and restore buttons change only this browser’s view of the signed-in account. Active work and questions remain visible. A shared account can read all sessions that its host permits.

**Schedules** shows timing and last runs for accounts with schedule access. Select a schedule for the current assignment and earlier conversations recorded for that agent and schedule ID. Hosts can withhold individual prompts and command arguments.

## Upcoming schedules

`GET /api/schedules` lists the signed-in account's timers in next-run order.
It requires a connected host with [schedule summaries](../runner/docs/schedules.md#account-visibility).
A last run links to a conversation only if the caller can read it. The route
cannot edit or trigger schedules. Supply both query parameters, for example
`GET /api/schedules?agent=author&id=daily-review`, to include the current
definition of that one schedule. A missing or inaccessible schedule returns
an empty list. The host controls access to prompt text and command arguments.
See the [response schema](openapi.yaml).

## Private inbox

For Web connected to a local Runner socket with `--config`, set `DISPATCH_INBOX_USER` to the enrolled user ID. Private chats and runs that use Runner's `RequestCompletion` move to **Archive** when the latest input has a completed request and answer, with no unfinished tasks, deliveries or requests awaiting input. Older sessions without completion records stay visible. Search includes archived conversations. A follow-up returns the conversation to the main history until it completes again. The sidebar reads committed state and never moves or deletes history.

Only explicit owner questions get **Needs input**. The signed-in owner can
read them in catalog rows or subscribe to `GET /api/questions/events` for a
compact snapshot without transcripts or tool calls. Other dependencies keep
work open without sending an alert. The question and recommendation support
the same Markdown and link confirmation as replies. **Use recommendation**
adds the original Markdown to your draft for editing before you send it.

If your application stores decisions separately, set `DISPATCH_QUESTIONS_MODULE`
to an absolute trusted ESM file. Export `async function questions()` returning
the current array of `{ chatId, id, text, recommendation?, at? }`. Supply the
original question time in Unix milliseconds as `at` to place the question
among messages. Questions without a time appear after the saved messages.
Use a stable ID per decision revision. Return only current user-facing text. Web joins it to
visible private chats of the configured inbox owner. The provider runs on
catalog refresh, so bound any network reads and reuse unchanged results.

## iPhone dictation

On an authenticated HTTPS host, set `DISPATCH_VOICE_USER` to the allowed handle
and `DISPATCH_VOICE_KEY_FILE` to the absolute path of a private OpenAI API key file.
Set `DISPATCH_DICTATION=gpt-live-transcribe` and restart Web to enable metered
dictation for that user. Remove the dictation setting to disable it independently of calls.
Only that account sees the model in `GET /api/me` and can request a 30-second
connection token from `POST /api/dictation`. Treat the token as a secret.
The app streams microphone audio directly to OpenAI. The optional prompt carries
comma-separated spelling hints. The optional language is a two-letter code. The
session requests high delay so the model can hear more speech before emitting words.

Set `DISPATCH_DICTATION_AUDIO=1` to let the same account include the original
M4A recording when sending a dictated message. This is off by default. Recordings
are regular chat attachments visible to readers of that chat, including words
edited out of the draft. Only the submitted text reaches the model. Disabling
the setting prevents new uploads and leaves earlier messages intact.

## Quickstart

Use the [browser walkthrough](../../docs/web-quickstart.md) for both demo and live
hosts, or [Build your own agents](../runner/docs/create-agents.md) for a complete
application. No source build is required. From an existing application's directory
with Node 24.22.1 or newer and a complete `host.json`, install the matching Web
archive and add its npm command:

```sh
npm install https://github.com/dispatchlabs-ai/dispatch/releases/download/v0.81.0/dispatch-web-0.81.0.tgz
npm pkg set 'scripts.web=dispatch-web --config host.json'
```

Keep the agent host running with `npx dispatch serve --config host.json`. In another terminal run `npm run web` and open the printed address (normally http://127.0.0.1:4319). Open an existing CLI conversation in the sidebar or choose an agent and start a chat. For another port, use `npm run web -- --port 4329`. The explicit port takes precedence over `DISPATCH_PORT`. Ctrl-C closes the browser client process. CLI and Web share the host's saved conversations.

For an agent started with plain `dispatch serve`, run `npx dispatch-web` in the
same directory. For the quickstart's demo at `.demo/`, use the walkthrough's
`demo.json` and `npx dispatch-web --config demo.json`. Web has no `--state` flag.

`--config` selects the same socket or authenticated service URL as `dispatch chat`. Keep gateway and MCP credentials on the host. Existing Web installations can still supply `DISPATCH_CONFIG` for named installations and historical sources, or `DISPATCH_CENTRAL_CONFIG` for the central backend.

With a [roster-enabled host](../runner/docs/service.md#shared-human-identities), open the private sign-in file printed by the loopback Web launcher in the browser on that Mac or PC. Subsequent visits use the browser session. Hosted deployments select an authorization module via `DISPATCH_AUTH_MODULE`: the built-in `session-auth.js` (multi-user `{ users: { ... } }` or single-user scrypt credentials, per-IP/per-username rate limiting, and `/logout`), `basic-auth.js`, or `proxy-auth.js` (trusted reverse-proxy header with optional shared secret). Each module returns the verified `{ handle }` (or a custom module may do the same), which Web propagates as the authenticated actor over the service connection for per-user conversation isolation and exposes via `GET /api/me`. A boolean-only authorizer grants its existing installation access without identifying a human for roster-aware submissions.

For manual agent testing, run `npx dispatch preview --agent NAME` from the
application. Web opens the signed-in chat and identity picker for its isolated
preview conversations. See [Preview an agent](../runner/README.md#preview-an-agent).

For an agent portrait, place `avatar.png`, `avatar.jpg`, `avatar.jpeg` or
`avatar.webp` beside its `agent.md`, then restart the host and Web. Artwork loads
automatically through the host connection; no additional configuration is needed.

## History

Chats and runs share one list. A speech bubble identifies a chat, a clock a scheduled run, and a workflow icon another run. Hover over the symbol to see its source. Workers stay under their parent. The filter narrows history by activity, open questions or unanswered work. Archive opens separately. Search also includes archived conversations.

The composer expands for longer messages. A microphone appears when the browser reports an installed on-device recognizer for the current language. Dictated text goes into the draft for review. Web does not install language packs or send recordings to a speech service.

## Review components locally

In a source checkout, run `npm ci`, `npm run build`, and `npm run workshop` from the repository root in the Nix shell. Open [Storybook](http://127.0.0.1:6006) for interactive examples using synthetic data. Run `npm run workshop:build` to type-check and build the static workshop under `packages/web/.local/workshop`. The Web release does not serve the workshop.

### iPhone-inspired conversation layout

Open [Dispatch / Duo](http://127.0.0.1:6006/?path=/story/dispatch-duo--delivery-review&panel=false) to review the conversation layout. [Activity comparison](http://127.0.0.1:6006/?path=/story/dispatch-duo--activity-comparison&panel=false) shows the previous presentation and grouped activity with the same five steps and 83 calls. [Phone](http://127.0.0.1:6006/?path=/story/dispatch-duo--phone&panel=false) sets the Web viewport to 390 × 844.

- Expand **5 steps** inline. Open **6 failed**, search for `WH-4201`, then clear **Errors only** to see the receipt that resolves the timeout.
- In **Needs Input**, use the recommendation and edit it. In **Working**, type to steer the run or clear the draft to see Stop.
- Follow the parent link in **Read Only Worker** or open **Other runs** in **Schedule History**. Check a saved draft in **Reconnecting**, a long thread in **Long Conversation**, and the Inspector in **Night Shift**.

These stories reuse the Web sidebar, Inspector, message actions, schedule details and UI primitives. Web and Storybook share the transcript, composer, header and Inspector components. Example state lives under `workshop/duo`. Sending and stopping affect only the example, the attachment picker retains names only, and dictation inserts sample text. The preview has no Dispatch host connection.

In **Profile and usage**, open the sidebar profile in **Member**, **Manager** or **Admin**. Managers and admins can choose **Admin** to compare estimated weekly costs by agent. Select an agent to see delivered work, then select an item to inspect the cost of its individual services. Use the breadcrumbs to return without changing weeks. **Delivered Work** and **Cost Breakdown** also show these components independently. The workshop supplies fictional identities and reports. Google group mapping, server authorization and live usage are outside this preview.

Open **Budgets & alerts** as an admin to edit the monthly company budget, set or remove an agent limit, and choose which thresholds trigger email and Slack alerts. Managers see only their assigned agents’ budgets and cannot edit them. Changes last until you reload the story. The preview never pauses real work or sends notifications.

## Standalone usage and budgets

After installing dependencies at the repository root, run
`npm exec -- vite build --config vite.admin.config.ts` from this package.
Serve `dist/admin/admin.html` at the origin root with assets under
`/assets`. This optional entry needs no conversation or coordinator database
access. The regular Web build is unchanged.

The host supplies same-origin session, login, report, work, avatar,
settings and logout endpoints. Verify Google credentials and authorize
each operation on the server. Return only authorized estimates. Reports
use UTC weeks and USD micros. Managers see assigned usage and read-only
budgets. Admins can edit monthly limits and email milestones. Reload after
a version conflict to review newer settings.

With upstream sign-in, return the authorized profile directly from the
session endpoint. On logout, expire the application cookies and return
an optional `logoutUrl` for the browser to end the upstream session.
Use a fixed HTTPS address from trusted host configuration. Never derive
it from the request. An empty JSON object reloads the page as before.

## Build from source

The [synthetic local composition](../../examples/chat/README.md) includes a runnable demo.
`npm run build --workspace @dispatch/web` produces `dist/web` and
`dist/server`; `npm start` starts the built service. Dependency packages must
be built first. Current shadcn Chat/Prompt Input/Trace/Sidebar and Streamdown own presentation;
Runner/Pi own all execution and history. No AI SDK execution loop.

Selection/history/send/steering/streaming/activity/stop, native read-only histories,
uncertain request retention and reconnection are current scope. Retired workspace
screens, account management, projects and company settings are not hidden options.
Hosted authorization is a required installation binding, not a bundled identity UI.

MIT Agent Chat copyright and upstream component licenses are retained.
No private installation paths/configuration or operational data are included.

## Tools and input files

Open the step count below a reply to review provider-supplied summaries. Consecutive steps are grouped, including when the agent is still working. Redacted text and opaque signatures stay hidden. Select the tool count or failure count to open the Inspector for that turn. Select a call to see its input, result and native status. Choose **Show all turns** for the whole conversation.

Use Attach files for UTF-8 text/Markdown/CSV/JSON/source documents and PNG/JPEG/WebP
images; preview/remove files before Send. Images require an image-capable authored
model. Unsupported PDF/Office/binary files are explicitly rejected. Native input
entries retain the bytes and source metadata; saved history/downloads survive
service/worker reconnection without a host-local upload pathname.

Definite first rejections retain editable text/files. Uncertain sends lock the original
request identity/content in a per-tab browser outbox across reload. An exclusive
browser Web Lock claims the outbox before access; copied/duplicated live tabs get
independent records preserving the original pending identity and files. Browsers
without Web Locks fail closed rather than risk shared-record overwrite.
Reconnect never resends. Central **Check receipt** reads admission only, even
when the worker is offline. No receipt is inconclusive. **Review** separates
execution from lookup. Confirm authority and prior effects with the original
owner before **Retry and resume**. Stop remains separate. See [recovery](docs/usage-guide.md#native-ownership-and-recovery).
Clear browser site data only when no uncertain delivery or draft needs recovery.
Search histories by title/agent/source/session/ID; visible labels stay compact.
Named installation bindings are documented in [Backend](../backend/README.md).

## Shared service replacement

Use Backend's [shared-owner configuration](../backend/README.md#several-installations-and-saved-histories)
to attach Web and CLI to one maintained owner while browsing native history.
Stop explicitly targets this conversation. Accepted Stop feedback is distinct from
native `unanswered/aborted` turn markers, which remain visible after reopening;
`Turn completed` means a native answered turn, not a claim that project work is done.
Tool completion is labeled separately.

Start the owner explicitly and point Web at its socket or HTTPS connection.
Web shutdown closes its client; it does not stop the host. Named installations use
qualified IDs; installation configuration never supplies definitions or starts owners.
