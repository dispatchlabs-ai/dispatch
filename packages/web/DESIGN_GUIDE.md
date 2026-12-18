# Web chat design

- Consumer-authored native agents, credentials and authority stay outside Web.
  Runner/Pi owns execution, durable conversations, content blocks and recovery.
  Backend provides the same local and central PostgreSQL/outbound-worker operations.
- Current official shadcn Chat/Message/Message Scroller, Bubble, Trace/Code Block,
  Prompt Input/Input Group/Attachment and Sidebar menu primitives are composed
  with real APIs. See [notices and immutable sources](THIRD_PARTY.md). No Next,
  AI SDK, Gateway or second execution loop is imported.
- Stock shadcn neutral tokens and the vendored registry style (`src/shadcn-style.css`)
  style every primitive; `styles.css` holds app layout only. Readable streaming
  Markdown/code (wrapped, no line numbers), one circular composer action: Send,
  replaced by a circular Stop while work is active and nothing is drafted. Text
  or files bring Send back so steering stays available; the swap never stops
  work, and Stop ignores its first half second on screen so a repeated Send tap
  cannot cancel it. A locked uncertain outbox is not an editable draft: keep
  Stop independent, never submit from it, and separate receipt lookup from
  explicitly confirmed execution. One status line, at most one banner.
  The destructive colour is reserved for actual errors.
- Kinds: a **chat** was started by a person (human transport) and always steers;
  a **run** is agent/scheduled or unindexed work; a **worker** has a parent and is
  read-only. Show a single history with active work first, followed by date groups.
  Distinguish chats, scheduled runs and other runs by accessible icons in the second line.
  Keep type out of filters and tabs. Nest workers under their parent. A read-only conversation replaces the
  composer with one neutral bar stating why, plus Open parent for workers. Never
  redirect a message to another conversation while implying the worker got it.
- Actual tool IDs/turns/assistant entries, retained arguments/results/errors and
  native task/live state drive expandable activity. Missing result is unavailable,
  not success; only native evidence establishes cancellation, waits or parentage.
  No fake approvals or questionnaire parsed from ordinary prose.
- Files show removable chips/image previews before admission and retained download
  links afterward. Browser names are labels only. Supported UTF-8 documents and
  PNG/JPEG/WebP images enter native Pi blocks, not a shadow transcript/blob DB.
- Native submission lifecycle distinguishes completed versus stopped/unanswered turns,
  retained at their input and in idle activity. Stop acknowledgement is not a
  fabricated outcome; completed tools are not completed requests.
- Per-tab IndexedDB is only the local draft/uncertain delivery outbox. A lifetime
  exclusive Web Lock claims its identity before reads/writes; copied live tabs
  clone the record instead of overwriting it, while ordinary reload reclaims it. Preserve
  text, bytes and requestId across reload/rejections; replay explicitly with the
  original identity. Reconnect only observes. No arbitrary attachment/message caps;
  format/model/provider constraints remain explicit.
- Enter sends, Shift+Enter/IME do not. On touch-only devices Return adds a line
  and the Send button sends. Focus restores after send without stealing
  intentional navigation. Keyboard focus visible on search/tool/code controls;
  mobile drawer traps focus, Escape restores it, hidden areas inert.
- Configured installation/agent/conversation IDs stay exact. Compact visible
  labels do not erase identity; source/session/native ID remain searchable or in
  metadata. All native histories remain reachable, without truncation caps.
- Observe configured native history without owners/providers/resume. Only explicit
  compatible mutations reach the configured host; Web never opens a replacement
  owner. Retain definitions, host and state on mismatch. Host/Origin/Fetch Metadata and real hosted authorization protect every
  read/write/SSE operation, including new content. CSP allows same-origin/data
  image previews, blocks remote images/connections and arbitrary HTML execution.

Qualification is four viewports (1440×900,1280×720,768×1024,390×844) plus real
keyboard/mobile/scroll/recovery and native local+PG/worker interaction, not visual
resemblance or build success alone. Production tools/models/identity/TLS/cloud
installation remain consumer qualification; no unrelated deployment claim.

- Narrow/touch composers use 16px inputs and visual-viewport sizing for software
  keyboards; no zoom disabling. Compact title, messages and reachable Send take
  priority over desktop hints/idle bookkeeping. Request-status-only native calls
  stay inspectable under Request details on wide pointer layouts, hidden on
  narrow/touch, without an empty assistant bubble. Keyed item context is
  conversation content, not a composer banner. Hover-only image download is
  removed on no-hover devices rather than forced visible or left as an invisible target.
- Streamdown utilities are scanned from the workspace-hoisted dependency for both
  dev and Nix builds. External links use a focus-trapping native dialog, not an
  inline imitation; code/table/image controls retain actual behavior and CSP.

## Session review

- Reuse the application primitives and feature components in `src/components`. Keep the current session examples in `workshop/review.stories.tsx` and the shared iPhone-inspired Web layout in `workshop/duo.stories.tsx`. Use synthetic records and no host credentials. Use shared surface tokens and check both system appearances.
- Keep conversation, provenance and inspector selection together. Narrow screens use a dismissible dialog. Session links may only open authorized records. Unconfirmed routing envelopes remain intact. Missing tools, outputs and assignments are never inferred.
- Show exact times in archive and search. Place message actions with the timestamp. Show explicit questions and recommendations from the inbox only. Keep browser archive choices local and preserve pending deliveries.
