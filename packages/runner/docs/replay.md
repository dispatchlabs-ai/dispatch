# Replay saved conversations and install bundled skills

`dispatch replay` forks a saved Pi Durable conversation from SQLite or PostgreSQL into a disposable local SQLite store, loads your current `AGENTS.md`, `agent.md`, skills, and tools (`updateDefinitions: "live"`), and replays one turn without modifying the original store or live channels.

## Inspect entries

List entries in a saved conversation to find the entry ID to fork or replay:

```sh
npx dispatch replay --db .state/agents/agent/session.sqlite --list
npx dispatch replay --postgres-url "$DATABASE_URL" --store "prefix:agent:chat:1" --list
```

Reading from PostgreSQL uses `@dispatch/postgres` from your application's `node_modules` inside a single repeatable-read read-only transaction.

## Fork and replay a turn

```sh
# Re-run recorded user entry 42 against your current local edits
npx dispatch replay \
  --agent agent \
  --db .state/agents/agent/session.sqlite \
  --replay-entry 42 \
  --spy-writes
```

Or fork at an explicit entry with a custom prompt:

```sh
npx dispatch replay \
  --agent agent \
  --db .state/agents/agent/session.sqlite \
  --at-entry 41 \
  --prompt "Check the status and finish the authorized step." \
  --spy-writes
```

### Key options

| Flag | Purpose |
| --- | --- |
| `--db FILE` | Clone from a local SQLite store read-only. |
| `--postgres-url URL --store ID [--pg-ca FILE]` | Export one PostgreSQL store read-only into a disposable SQLite copy. |
| `--replay-entry ID` | Fork immediately before recorded user entry `ID`, resubmit its prompt, and include `originalReply` in output. |
| `--at-entry ID --prompt TEXT` | Fork at exact entry `ID` and submit a custom prompt. Omit both for a fresh turn. |
| `--spy-writes` | Intercept common mutating MCP calls (`create_*`, `update_*`, `delete_*`, `merge_*`, non-GET `*_api`/`*_request`, etc.) with dry-run receipts. |
| `--spy-tool PATTERN` | Repeatable tool name or `*` glob to intercept with dry-run receipts. |
| `--spy-module FILE` | Load an ESM module exporting optional `setup`, `mcpServers`, `mcpStdioEnv`, `extensions`, and `interceptTool({ name, args, live, recordWrite })` hooks for custom fixtures or shell (`bash`) interception. |
| `--stub-missing-mcp` | Stub MCP servers required by the agent that are not configured locally. |
| `--workspace DIR` / `--remap-cwd PREFIX` | Seed the disposable workspace or remap additional saved working-directory prefixes (saved `cwd` and `/workspace/<hex>` are remapped automatically). |
| `--keep-db FILE` / `--json` | Keep the disposable replayed SQLite file or emit machine-readable JSON. |

## Install bundled Dispatch skills

`@dispatch/runner` bundles agent skills such as `dispatch-replay`. Install them into your project (`.agents/skills/` by default) or globally (`~/.agents/skills/`):

```sh
npx dispatch skills list
npx dispatch skills install
npx dispatch skills install --global
npx dispatch skills status
```

External skill installers can also install directly from the repository root (`skills/dispatch-replay/SKILL.md`), for example `npx skills add dispatchlabs-ai/dispatch`.
