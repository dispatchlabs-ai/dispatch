# Changelog

## [Unreleased]

## [0.86.0] - 2027-01-01

- Stamp messages from configured peer bots (`peerBotUserIds` / `peerBotNames`) with `actor: "agent"` instead of `"user"` so peer bots cannot answer paused workflow runs or impersonate human input.

## [0.83.0] - 2026-12-20

- Verify delivery receipts against thread, channel, visibility, author, and optional expected text in `findDelivery`.
- Add declarative `outputPolicy` config (`alertPrefix`, `suppressExact`, `suppressIncomplete`, `disableStreaming`, `disableStatus`, `dedupeAdjacent`) and `npm test` delivery contract tests.

## [0.80.0] - 2026-12-18

- Keep the originating inputs with streams, progress and file deliveries for the recovery check.
- Check cancellation during inbox transfer. Suppress authored progress for runtime inputs even across retries, restarts and later human steering.
- Verify the incoming task and original thread when withdrawing a continuation from a suspended worker.
- Keep runtime input out of the human Stop handler. Label idle thread continuations as runtime work, without sending startup, progress or technical failure notices. Keep runtime-only turns silent during history sync, including detached timed wakes, without withholding completed replies.

## [0.79.0] - 2026-12-18

- Opt into immediate authored thread updates and conditional follow-ups during sustained work instead of persistent tool narration on selected channels.

## [0.78.0] - 2026-12-17

- Report an optional work reference once a retained file is verified in its destination thread.

## [0.62.0] - 2026-12-13

- Expose configured channel exclusions to tools using the shared reader.

## [0.60.0] - 2026-12-13

- Keep a progress reply in the thread after about a minute and restore the live indicator. A public note recorded before a timed wait remains eligible. Subsequent replies require new progress.

## [0.59.0] - 2026-12-13

- Share channel and member lookup across Slack read tools.

## [0.57.1] - 2026-12-11

- Deliver a regular thread reply when Slack rejects a stream recipient. Keep reconciling uncertain sends by their original marker.

## [0.55.1] - 2026-12-09

- Deliver human message edits as corrections in their original conversations and deduplicate repeat deliveries.

## [0.55.0] - 2026-12-08

- Preserve inline, numbered-list, and mid-sentence self `@mentions` as `@Name (<@ID>)` in `formatSlackEventText` (stripping only a single opening self-mention prefix when not jointly addressed) and match `and` separators before whitespace in `parseSlackBotMentions` so joint multi-bot leads like `@A and @B` stay intact.

## [0.54.0] - 2026-12-08

- Add a Slack connection setting that displays background handoff progress in the native thread status and keeps final replies in the requesting thread.

## [0.53.0] - 2026-12-08

- Allow a direct `@mention` from a known workspace peer agent (including finalized streamed `message_changed` replies) to start a turn for the addressed agent while leaving ordinary peer posts as thread context and ignoring unknown bots.
- Preserve both addressed bots' readable names on joint multi-bot mentions, label peer-agent senders in prompt input (`peer agent @Name (<@ID>)`), and deliver replies to peer-bot turns via `chat.postMessage` without `chat.startStream`.

## [0.51.0] - 2026-12-08

- Parse leading bot-mention address groups separately from later reference mentions in `parseSlackBotMentions` / `inspectSlackEvent` / `slackEventInput`, add optional `peerBotNames` so receiving agents see readable peer bot names alongside Slack IDs, and add trusted `routed` support on `SlackThreadInput` for coordinator-routed untagged thread replies.

## [0.49.0] - 2026-12-07

- Include optional `localPath` and `size` fields on `sharedFiles` references when an adapter stages inbound attachments locally, and add native status descriptions for `fetch_slack_file` and `install_packages`.

## [0.48.1] - 2026-12-07

- Deliver shared Slack file IDs, names and media types with mentions, direct messages and eligible thread replies, including file-only messages.

## [0.46.1] - 2026-12-07

- Delay opening a Slack live stream until at least 1 s of text has accumulated at a sentence, line, or word boundary; deliver short replies that finish before streaming starts directly via `chat.postMessage` (avoiding the temporary `"Agent response"` stream header and mobile `startStream` → `stopStream` → `update` repaint stalls).
- Flush any remaining streamed text delta and delivery `metadata` directly inside `chat.stopStream` before finalizing with `chat.update` so mobile clients never lock onto a truncated stream snapshot.

## [0.45.3] - 2026-12-06

- Add built-in public-safe `defaultDescribeTool` labels/subjects for files, skills, workspace commands, and connected MCP tools so Slack’s live loading indicator advances visibly across steps without repeating a single cached narration phrase; coalesce rapid status transitions at 1 s intervals and reserve LLM narration for generic states without a concrete subject.

## [0.43.0] - 2026-12-05

- Add optional `reactions` (`processing` / `completed`) support to `SlackConfig` and `reactions.add`/`reactions.remove` to `SlackWebApi` and `createSlackWebApi`.

## [0.42.0] - 2026-12-05

- Upgrade to Pi Durable 1.8.0 and replace 200 ms status polling with watch-driven completion.

## [0.41.1] - 2026-11-20

- Keep thread status visible when a progress note exceeds Slack’s rotating loading-line length limit.

## [0.41.0] - 2026-11-20

- Show current public progress notes in the loading indicator by default and narrate observed activity using a lightweight model on the agent’s provider. Reuse generated lines across refresh and recovery.

## [0.40.0] - 2026-11-19

- A reply's delivery identity names its chat, so two agents answering in one thread cannot mistake each other's posts for their own.
- Works with the runner's per-chat stores: each turn is created in its chat's store and per-thread state lives there. Slack ran against a live channel in this layout: two threads, with a host restart between requests.

## [0.36.0] - 2026-11-18

- Read monitored workspaces and named follow-up threads through the Slack Web API with a verified user OAuth grant for each workspace.

## [0.23.0] - 2026-11-16

- Resolve authenticated workspace members through the shared roster and attribute cross-client posts to their authors.

## [0.17.3] - 2026-11-13

- Make mirrored user messages distinct with bold source attribution and a quoted
  body on every delivered part. Retain Markdown for complete blocks and keep
  oversized partial blocks visibly quoted. Preserve blockquotes and literal code
  in assistant streams as well as final replies. Keep tables outside the user
  quote so Slack renders them, while retaining the original shared Markdown.

## [0.17.1] - 2026-11-13

- Mirror Web and CLI messages and public agent replies into their existing Slack
  thread. Use one native history cursor and durable ordered delivery queue, label
  human source clients, recover missed history after restart, and retain existing
  response identities without echoing Slack input or exposing tool/thinking data.

## [0.17.0] - 2026-11-13

- Document ordinary `host.json` setup, DM permissions and shared-client history
  using the published package archives. Record live DM and cancellation checks.

## [0.13.0] - 2026-11-13

- Prepare a public reusable package. Admit channel input through shared host validation and preserve native transactional continuation and delivery receipts.

## [0.8.0] - 2026-11-12

- Align shared Pi dependencies with Runner at 1.5.2 for native Fable 5.2 support; existing installations remain pinned.

## [0.7.0] - 2026-11-09

- Separate durable Stop cancellation progress from retryable acknowledgement delivery, so transport failures cannot cancel newer common-client input.

- Preserve every public native assistant response separately across tools, steering, completion continuations and restart. Replace run-wide mutable progress prose with ordered response identities; Stop closes only current streams. Native slack-turn task version2 requires idle upgrade from version1.

- Carry trusted common-client text/image bytes through existing native admission and delivery; declare explicit background reply transport.

- Include a known remaining answer suffix when closing an uninterrupted stream,
  exposing the completed first message before its canonical update. Consume the
  suffix durably before sending so uncertain stops and recovery cannot replay it.

- Deliver initial partial text without waiting for a sentence or status API call.
  Renew and clear thread indicators in a recoverable native background task.
  Preserve ordered acknowledgements for successful tool-requested termination
  without a duplicate reply or false empty-answer notice.

- Remove temporary progress messages after the ordered final reply is delivered,
  instead of leaving a canned completion message. Resume cleanup retries without
  reposting the answer; preserve commentary and failure details.

- Reuse Runner thread supervision while preserving Slack process, route, profile
  and cancellation recovery behavior.

- Add trusted channel profiles, pinned per supervised thread, while preserving
  string channel routes and keeping capability grants with host policy.
- Allow host-injected thread execution and a token-free worker Web API relay;
  preserve local process defaults, native delivery tasks and existing release pins.

- Preserve retained thread identities when routes change, and optionally pin immutable application entrypoints and Node executables for recovery.

- Share one reply when a follow-up joins active work. Persist commentary cursors
  on first use and claim each native message once across observers and recovery.

- Resume unfinished requests from trusted workflow results after active work and
  human input settle. Revalidate admission and preserve answer ownership on recovery.

- Retain completed public commentary as ordered replies before the final answer,
  using native entry cursors and delivery receipts across restart. Add durable
  editable workflow statuses with coalesced updates and metadata-based recovery.

- Use Pi 1.5 for native execution and transport integration; upgrade the runner and adapters together. Preserve TypeBox tool schemas through a direct dependency.

- Show native tool activity in progress and loading messages, with an optional
  trusted host formatter for readable operations and selected public subjects.
  Keep the subject visible between tool rounds and buffer unfinished sentences.

- Compose the existing thread-process protocol through `runSlackHost`, preserving
  native state, durable Stop, stream receipts and host-owned workspace cleanup.

- Resume unfinished external uploads when Slack reports their allocated IDs as
  `file_deleted`; retain the same ID and still require a verified thread share.
- Add a host evidence gate for partial model text without hiding native activity.
- Retry retained Stop cleanup on supervisor recovery before restarting thread work.

- Deliver retained artifacts with Slack's external-upload API, installed file
  scopes and exact originating-thread receipts. Preserve allocated file identities
  across retry/restart; never report queued or failed uploads as sent.
- Optional per-thread process routing with durable cancellation cutoffs and recovery; busy messages steer the active run without duplicate answers.

- Hand event-scoped search credentials to an optional trusted host callback
  without recording bearer tokens in native transcripts or model context.

- Keep the native thread working indicator alive across tool work and stream
  rollover, clear it on completion, and preserve delivery when status calls fail.
  Read fresh native state when queued or completing turns refresh thread status.
- Show current-round tool counts, retry/context state and elapsed time during
  otherwise silent execution, without exposing reasoning or tool contents.
  Preserve literal Markdown characters in editable progress instead of escaping
  the same text twice.

- Convert tool-backed or long-running streams into editable progress messages
  before Slack's expiry; show later model responses and resume progress updates
  after restart without restarting the underlying work.
- Preserve Markdown formatting when finalizing streamed replies and when posting
  completed replies without a stream, instead of displaying formatting markers
  as literal text.

- Match the runner's Pi Durable/Chord 1.4.0 peers. Keep document changes as deltas
  and use durable sleeps for admission and delivery retries without changing
  saved checkpoint shapes or at-least-once delivery semantics. Upgrade both
  packages together; Pi 1.4's SQLite schema upgrade cannot be rolled back to 1.3.

- Save incoming messages before Slack thread lookups, retry lookups durably,
  and preserve admission order within each thread across restarts. Retain
  existing deduplication keys when upgrading the inbox.
- Recover deleted stream messages by posting the completed answer as an ordinary
  thread reply, and admit human replies sent with "Also send to channel".

- Allow wildcard channel routes, explicit peer-bot addressing, and mention-only
  participation in threads started for another bot, preserving ordinary replies
  in the bot's own threads and DMs.

- Render user mentions as Slack members in streamed and final replies, while
  keeping broadcast tags literal and preserving mentions across chunk boundaries.
- Extract optional Socket Mode routing, native incoming-turn admission, streamed
  receipts and reply recovery into `@dispatch/slack`.
- Bind published report roots to shared conversations with domain origins and
  support idempotent registration of retained report receipts on startup.
