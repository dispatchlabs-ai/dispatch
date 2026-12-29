# The `agent.md` format

Put `agent.md` in `agents/reviewer/` for an agent named `reviewer`, or at the
application root for the ID `agent`. IDs start with a lowercase ASCII letter
and contain only lowercase ASCII letters, digits and hyphens.

```markdown
---
description: Reviews changes for regressions
model: { provider: openai, id: gpt-6.1-sol, thinking: low }
---
Report the smallest example that reproduces each regression.
```

The YAML header requires nonblank strings for `description`, `model.provider`
and `model.id`. `model.thinking` defaults to `off`; other values are `minimal`,
`low`, `medium`, `high`, `xhigh` and `max`. The nonblank Markdown body is the
agent's instructions. Unknown header and model keys are errors.

Editors can import `parseAgentMarkdown` and the `agentName` pattern from
`@dispatch/runner/agent-format`. `parseAgentMarkdown(text)` returns `description`,
`model`, the trimmed body as `instructions`, and any `mcp`, `optionalMcp`,
`environment` or `progressNotes` entries as `settings`. These are declarations,
not grants. [Runner](../README.md) validates them together with `agent.ts`.
Parsing text neither runs that code nor adds inherited `AGENTS.md` instructions.
