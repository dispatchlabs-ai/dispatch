# Usage

## Start development

Use [the local composition](../../../examples/chat/README.md), which includes a
synthetic provider and instructions for both native local and PostgreSQL/worker
modes. Use Node 24.22.1, optionally supplied by `nix develop`. Build the packages,
start the explicit host, then start Web with its client configuration.
Open http://127.0.0.1:4319, not localhost. Override `DISPATCH_PORT` if occupied.
Do not stop another installation to free a port.

## Configuration

`DISPATCH_CONFIG` selects an absolute consumer-owned JSON file containing a
`service` connection or named `installations`, each with its own service connection.
Use a private Unix socket or authenticated HTTPS. Optional read-only `sources`
include an installation ID, label and absolute existing path. See
[Backend configuration](../../backend/README.md). Definitions, working directories
and model-provider bindings belong to the host, not Web.
`DISPATCH_CENTRAL_CONFIG` instead selects the [central contract](../../backend/README.md).
Only the service reads PostgreSQL secrets; workers initiate authenticated connections.

Hosted use additionally sets HTTPS `DISPATCH_ORIGIN` and absolute
`DISPATCH_AUTH_MODULE`. The ESM module exports async `authorize(request, response)`
and must validate credentials/session and authorize every configured run. Return
true only for authorized participants. Existing request-only modules remain
compatible. To challenge a browser, end the response (for example with 401 and
`WWW-Authenticate`) and return false; otherwise false produces 403. There is no
per-user grant product in this UI. The adapter receives Node's IncomingMessage
(cookie/authorization headers) and ServerResponse before any API request or shell
is served. Do not send API credentials in URL query strings.

For normal browser sign-in, select shipped `session-auth.js` beside `main.js`
and set `DISPATCH_SESSION_AUTH_FILE` to the same credential format described
below. Also set `DISPATCH_SESSION_STATE_FILE` to a stable absolute state file, for
example `/var/lib/example/web-auth/sessions.json`, outside the deployment/Nix tree.
Create its canonical, owned parent directory with mode 0700; Web atomically creates
and maintains an owned regular 0600 file. Run only one hosted Web writer.
Anonymous page visits redirect to `/login`, a native HTML form; API/SSE
requests return 401 without a Basic challenge. Sign-in sets a host-only
`__Host-dispatch_session` cookie (Secure, HttpOnly, SameSite=Strict) for thirty
days. Authenticated requests renew durable expiry and the cookie at most once per
day; SSE observation alone does not renew. This gives roughly 29–30 days of
inactivity before another sign-in, not everlasting access. Sessions survive Web
restart/redeploy when the same state file, credential values and origin remain.
POST `/logout` durably revokes that session and closes its streams. Expired streams
close within a minute, using current durable expiry rather than an old timer.
Only SHA-256 token digests/expiry and a credential/origin binding are persisted,
never raw tokens. State is sensitive: keep it private and do not restore an old
backup (which can restore old sessions). Corrupt/insecure/missing-at-runtime or
unwritable state fails closed; repair deliberately before restarting. Credential
or origin changes discard saved sessions at startup. Rotate credentials and restart
to revoke all sessions. Deleting state deliberately while Web is stopped also
revokes all sessions. Existing pre-persistence in-memory sessions cannot migrate;
one next sign-in is needed after rollout. Visit `/login` while signed in to open
the sign-out control.
The server uses `Referrer-Policy: same-origin` so native form POSTs retain the
exact Origin required by the existing protections; proxies must preserve that
policy. Login requires the exact Origin and form encoding, with a small bounded
credential body, 15-second upload deadline and six attempts/minute across the single
participant. Upload/credential verification never holds the durable-state queue;
only fresh session reads/updates are serialized. Only an
app-shell conversation link is accepted as a return destination; arbitrary return
URLs are not accepted. Sessions do not transfer drafts or native state, and sign-out
does not clear browser drafts or stop agent work.

For non-browser clients that explicitly support HTTP Basic, the optional
`basic-auth.js` module beside `main.js` remains available. Some embedded browsers
do not expose its challenge dialog; prefer session authentication for browser use.
Set `DISPATCH_BASIC_AUTH_FILE` to a private absolute JSON file with `username`,
`salt` (16 random bytes, lowercase hex) and `hash` (64-byte Node scrypt result,
lowercase hex). Generate the hash using `scrypt(password, Buffer.from(salt, "hex"),
64, callback)` with Node defaults; keep the original password in your private
credential manager. Every protected request, including SSE, validates it. All
configured runs share that participant's authority. The proxy must pass
Authorization unchanged and must not log it. Basic auth has no app logout button;
close the browser session to forget cached credentials, or rotate the credential
file and restart Web to revoke access. Never reuse a provider/service credential.
TLS termination/proxy must preserve exact Host/Origin; backend binds loopback by
default, or explicit `DISPATCH_HOST` in hosted mode. `/health` reveals readiness
only and is unauthenticated. Browser SSE uses the same cookie authorization.

## Messages during work

Messages always steer active work, like native Slack input. Send a correction
while the agent is busy; it reaches the model at the next native tool boundary,
not only after its final answer. In-flight tools are not interrupted. Pending
input may briefly have native status `queued` until that boundary. Idle messages
start normally. There is no queue/steer selector; Stop remains explicit. While
work is active and the composer is empty, Stop takes Send's place; start typing
or attach a file and Send returns. Clear the draft to reach Stop again.

In central mode, **Suspended** means work is saved but the connected worker
is not scheduling it. Reconnecting or opening the chat does not restart it.
Use **Stop** with an empty composer or a locked uncertain delivery to request
cancellation of current conversation work. Stop does not clear the outbox.
Stop does not resume other suspended chats, wake a sleeping calendar or
cancel future occurrences. Unverified chat records, pending agent input or
other unfinished agent work can still block Stop. A rejected Stop leaves
the work unresolved. Check the native turn outcome; **Interrupted · partial
reply** marks a retained fragment, not a second answer.

Other chats or a sleeping calendar can still block **Send**. If admitted,
Send may resume earlier work or start other service loops before the new
message is processed. Confirm that scope and reconcile prior effects first.

## Native ownership and recovery

Browsing includes configured CLI/workflow-child SQLite histories and committed
WAL without acquiring native locks, opening Harness, connecting models, migrating
or resuming work. Canonical file identity deduplicates overlapping sources.
Send/Stop require a native Chats entry. Task-run workers (conversations with a
parent) are read-only: their owning task parses their output, so a human message
would break its contract. Open the parent and steer it instead. The read-only bar
states the actual reason: worker, internal service conversation, another process
owns it, or the service is unreachable.
Send and Stop route to the configured host through the common client contract.
The host owns definitions, adapters, native recovery and input validation. Web
never acquires execution locks or opens replacement owners. Unavailable owners
leave retained histories read-only until they reconnect. Stop affects the selected
ownership tree, not independent recipient work. No principal-wide concurrency cap.

The browser keeps selection in localStorage and a per-tab key in sessionStorage.
IndexedDB retains draft, original composed text, files and uncertain request ID,
not a transcript. A definite first rejection restores an editable draft. Uncertain
delivery locks the original payload across reloads and later refusals. The pending
chat takes priority over a link. Open the link again after reconciliation. Keep
the tab open: closing it can lose access to its outbox.

- **Check receipt** (central only) reads native admission without resending or
  starting a worker. A matching receipt clears the outbox, even for queued or
  unanswered input. Check the actual turn and effects separately. A missing
  receipt or failed lookup leaves delivery uncertain.
- **Review** shows the original target, request, text and file names. Check the
  original owner, in-flight attempts and effects. Only if execution is authorized,
  confirm and choose **Retry and resume** on the connected writable chat. This
  reuses the exact ID and content. It can admit input or restart earlier work,
  even if deduplication prevents a new submission. Never retry as a probe.

## Operation and limits

Stop service owners before closed-state backup; retain state, definitions,
workspaces/artifacts and credentials together. Never remove live locks. Uncertain
remote storage reservation/effects require confirmed old-executor termination and
offline retirement, not a lease timeout. No automatic migration or takeover.

Local observed qualification uses a synthetic provider, not external inference,
real tools, hosted identity or live infrastructure. Those are consumer-specific
qualification requirements, not promises made by type/build checks.

## Dependency updates and later deployment

Use the measured dependency-hash procedure in [CONTRIBUTING](../../../CONTRIBUTING.md).
Build immutable artifacts once per relevant input set. Source publication, npm
packing and local archive creation do not deploy anything.

### Current source qualification gaps

The [verification record](../../../docs/qualification.md) gives dated platform,
browser, package and dependency-audit results. The current host/client change was
exercised with a local synthetic provider on Apple Silicon. Linux execution,
central PostgreSQL, live channel delivery, hosted TLS and external provider/tool
execution were not requalified for this change.

## Open a conversation link

Use `https://chat.example.com/?installation=studio&chat=helper%3A42` with the
exact configured installation name and URL-encoded native chat ID. Sign-in with
the shipped session module retains these fields through success or a rejected
password. An unavailable installation/conversation shows an explicit error and
Retry link, never a replacement conversation. Links only observe: opening,
reloading or reconnecting never creates work or resends a message. Reply uses the
existing native conversation and request identity. Unsupported custom runtime
adapters report an explicit link error.

A pending uncertain outbox takes priority; resolve it before opening a different
linked conversation. Existing draft text/files are retained. Selecting a sidebar
conversation leaves the link and resumes ordinary selection behavior. A service
configured without creation hides New conversation and is excluded from the new
conversation agent picker; existing histories/replies and Stop remain available.
New conversation stays visible while any agent allows creation, whatever is selected.

## Live navigation and presentation bindings

The sidebar subscribes to authenticated `/api/sidebar/events`. Initial and reconnect
frames contain the full agent/history/source catalog; later frames coalesce native
observations shared by all browser clients. One history includes conversations and
automated work. A speech bubble marks a chat, a clock marks a scheduled run and a
workflow icon marks other runs. Hover over a symbol for its source. Expand the
count on a parent to see its workers. The selected conversation's ancestors open
automatically. Active work stays
above history grouped Today/Yesterday/Earlier, ordered by creation (not streaming
chunks); "Show older" limits rendering only. Working/Waiting come from native
tasks; a hollow dot means unconfirmed while the stream reconnects. Search covers
every kind, labels workers "worker of …" and also matches exact agent, source,
session, native title and conversation IDs. Source issues remain visible.

Prompts submitted by a task appear as collapsed "Task input" rows; their text
loads only when expanded. An unchanged selected conversation sends one frame, then
keepalives only.

Drag the desktop divider to resize navigation; Left/Right, Home and End work when
it has keyboard focus. Width is remembered locally and constrained only to leave
a usable message pane. Small screens keep the focus-trapped drawer.

Web automatically uses `avatar.png`, `.jpg`, `.jpeg` or `.webp` beside each
connected host's `agent.md`, in that order. The host supplies the image bytes over
its existing connection; Web does not need access to the definition directory.
This also works for named installations and applications nested in larger repos.
Restart the host and Web to load changed artwork. Missing or invalid images keep
the initials.

Optional trusted server overrides, never browser-supplied paths:

- `DISPATCH_AVATARS`: absolute JSON file with `agents` mapping **exact public agent
  IDs** to approved absolute PNG/JPEG/WebP paths, plus optional `user` artwork.
  For example `{"agents":{"studio~helper":"/opt/studio/art/helper.png"}}`.
  Explicit entries override discovered artwork and can add user artwork or serve
  installations whose hosts do not supply images. Files are loaded at startup,
  served same-origin under existing authorization, and never copied into public
  Dispatch packages. Missing/failed images use the same placeholder. A background
  author's role resolves in the conversation's installation, not the main agent.
- `DISPATCH_TITLES`: absolute private JSON file with `directory` (persistent private
  metadata directory), `host` (the supported Backend/Runner `HostModelsConfig`
  gateway or modelProviders binding), and `model: {provider,id}`. Select an existing
  authorized small inference model. The model sees the opening request (up to
  8,000 characters) or the supplied task name for an automated assignment,
  without tools or binary attachments. Standard scheduled runs use the
  schedule name directly. Workers retain their native names. New generated
  titles target 2–4 words and fit within 36 characters. Titles
  are persisted by exact public conversation ID, shared by browser/API clients and
  retained across Web restarts. They stay stable during later work. Original
  titles remain `nativeTitle` metadata/search input. Failure retains the native
  title and retries later; truncation is never presented as AI summarization.
  This binding is compatible with existing owners: it never rewrites native
  transcripts, opens a writer, resumes work or changes an agent's model. Keep the
  metadata directory when upgrading/rolling back Web. Absence leaves native titles
  unchanged. Inference is background presentation work and is cancelled on Web
  shutdown, independently of explicit native Stop.

### Keyed item links

On a single host, set `"keyedCreation":{"agent":"helper","keyPrefix":"item:"}` in the same host configuration used by Web and the CLI. An item link such as `/?key=item%3A42&title=Review+report&context=Choose+a+format` opens or reopens its conversation. An existing native conversation opens with `/?chat=helper%3A42`.

A named installation can explicitly enable keyed chat links while ordinary creation
remains disabled. For example, set its trusted service binding to
`"keyedCreation":{"agent":"helper","keyPrefix":"attention-item:"}` alongside
`"capabilities":{"create":false,"attachments":false,"artifacts":false}`.
Use `https://chat.example.com/?installation=studio&key=attention-item%3Aitem-42&title=Review+report&context=Choose+a+report+format`.
Build URLs with `URLSearchParams`; keep the exact stable item key on every open.
The item ID suffix is opaque and nonempty: punctuation, slashes, spaces and Unicode
are preserved exactly, without trimming or normalization. C0/C1 control characters
are rejected. Native `chat` and keyed `key` fields cannot be mixed.

After sign-in the explicit keyed link POSTs to `/api/chat-link`, opening the
configured agent's native conversation with that key/title. Native key replay
keeps reopen/reload/two tabs on one conversation; no browser or Backend deduplication
store is added. Ordinary page loads and GET APIs never create a conversation.
The native owner must support idempotent create by key and title. Unsupported or
disallowed installations/keys fail explicitly; New conversation stays disabled.

Until the first message, `context` is shown as the item's title, summary and source
at the top of the conversation (labelled `Title:`, `Summary:`, `Source:` and
`Source URL:` lines are displayed as content), retained in the URL through sign-in
and reload. On your first explicit send, if a fresh native snapshot has no user
message, Web prepends an “About this item” block containing title/context
to your text in one normal message. The transcript shows that complete text.
Later messages are unchanged. Nothing is sent or modeled on open/reload/reconnect;
the composer starts empty unless this tab already has a retained draft.
Same-origin tabs serialize first-send observation/admission; external clients can
still race that observation. Uncertain retries use the exact retained composed
payload and request ID, never prepend context again. Existing drafts and
uncertain deliveries are preserved; resolve a pending message before opening a
keyed link. The context disappears on ordinary sidebar selection. Avoid secrets in
URLs: browser history and operator access logs may retain link fields.
