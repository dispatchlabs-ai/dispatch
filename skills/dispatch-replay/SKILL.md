---
name: dispatch-replay
description: Clone a saved Pi Durable conversation from SQLite or PostgreSQL, fork at any recorded entry, and replay it against updated agent instructions, skills, or tools with safe dry-run interception.
---

# Dispatch Replay

Use `npx dispatch replay` to verify changes to `AGENTS.md`, `agent.md`, skills, or MCP tools against real saved conversations without mutating production stores, Slack/chat channels, or live external systems.

## Workflow

1. **Inspect entries to pick the fork point:**
   ```sh
   # From a local SQLite conversation store
   npx dispatch replay --db .state/agents/my-agent/session.sqlite --list

   # From a PostgreSQL store (requires @dispatch/postgres in the application)
   npx dispatch replay --postgres-url "$DATABASE_URL" --store "prefix:my-agent:chat:1" --list
   ```
   Use `--conversation N` (default `1`) to inspect another conversation in the same store, or `--json` for machine-readable output.

2. **Replay a recorded user turn against your local edits:**
   ```sh
   npx dispatch replay \
     --agent my-agent \
     --db .state/agents/my-agent/session.sqlite \
     --replay-entry 42 \
     --spy-writes
   ```
   - `--replay-entry ID` forks at the entry immediately preceding `ID` and resubmits that recorded user turn against your live local definitions (`updateDefinitions: "live"`).
   - To branch with a different or corrected prompt, pass `--at-entry ID --prompt "..."` instead.
   - Omit both `--at-entry` and `--replay-entry` to test a fresh conversation from turn 1.

3. **Protect live external systems during replay:**
   - `--spy-writes` intercepts common mutating MCP calls (non-GET `*_api`/`*_request` and create/update/delete/merge/post/send/save/publish/transition tools) and returns synthetic dry-run receipts.
   - `--spy-tool PATTERN` (repeatable, supports `*` wildcards) intercepts additional tools by name.
   - `--spy-module ./spy.mjs` loads custom hooks for application-specific fixtures:
     - `setup({ workspaceDir, root, agent, dbPath })`: seed or prepare the disposable workspace before the turn runs.
     - `mcpServers` / `extensions`: supply extra MCP connections or stubs (pass `--stub-missing-mcp` when replaying locally without every production MCP configured).
     - `interceptTool({ name, args, server, live })`: inspect, mock, or wrap individual MCP/agent tools (e.g. simulating an already-merged PR back to open/draft state).
     - `interceptExec({ command, cwd, options, live })`: intercept mutating shell commands (e.g. `gh pr ready`, deployment CLIs) while letting read-only commands run normally.

4. **Check workspace and path remapping:**
   - The source SQLite file or PostgreSQL store is read strictly read-only; all writes happen inside a disposable temporary SQLite copy and workspace.
   - Recorded `/workspace/<hex>` container paths and the saved `cwd` are remapped to the disposable workspace automatically. Add `--remap-cwd PREFIX` for additional saved path prefixes, `--workspace DIR` to copy a starting workspace, or `--keep-db PATH` to retain the replayed SQLite database for inspection.

5. **Compare before vs. after:**
   - Review `toolsCalled`, `toolErrors`, `interceptedWrites`, and `finalReply` against the original recorded turn (`originalReply` is included when `--replay-entry` is used). Pass `--json` to capture structured receipts.
   - Clean up any temporary tunnels, spy fixtures, or retained `--keep-db` files when done.
