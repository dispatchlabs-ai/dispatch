# Repository guidance

- Use [CONTRIBUTING.md](CONTRIBUTING.md) for startup, checks and publication,
  and [OSS.md](OSS.md) for public package standards. Keep private data out of
  source, history and artifacts; review staged and outgoing content before publishing.
- Work in a task worktree from the freshly fetched target. Safely synchronize the
  canonical checkout before work and after publication; preserve unrelated edits
  and commits and coordinate with active owners.
- Read affected package contracts when changing behavior. Historical handoffs are
  evidence, not current scope; label draft decisions and unresolved requirements.
  Keep code, specifications, guides and changelogs with their owning package.
- Preserve the consumer contract: ordinary npm installation, small application-owned
  agent definitions, one explicit host shared by clients, and normal dependency
  upgrades. Optional capabilities extend this model.
- Implement reusable connection, lifecycle and setup behavior in Dispatch or the
  appropriate upstream component. Consumers select capabilities and supply settings
  without implementing generic adapters or startup glue.
- Nix may build environment artifacts and optional application packages. Adding a
  Nix-built environment must not require replacing the consumer's existing
  application runtime or startup path.
- Review setup changes from the consumer's perspective. Explain any additional
  required file, dependency, configuration value or command by the user need it
  serves; remove avoidable assembly steps.
- Use stock Pi Durable's public interfaces for durable execution and recovery.
  For package structure or publishing changes, inspect the pinned Pi source using
  [the packaging reference](CONTRIBUTING.md#pi-as-the-packaging-reference).
- Use the source/type/build checks and real interactions appropriate to the change.
  Record observed results and gaps in the task report, not a separate validation plan.
- For browser UI changes, use the affected package's design guide and
  [browser verification procedure](.pi/skills/interactive-testing.md).
  Web's current guide is [packages/web/DESIGN_GUIDE.md](packages/web/DESIGN_GUIDE.md).
- Before completing an implementation, apply [deslop.md](.pi/prompts/deslop.md).
  Read other [workflow prompts](CONTRIBUTING.md#agent-workflows) only when relevant;
  the Markdown procedures also work outside Pi.
- Carry authorized work through the releases and upgrades needed to deliver the
  requested result. Use the established publication and deployment procedures for
  applications and installations within the task's scope, without requesting
  separate approval for those steps. Honor explicit source-only limits. Follow
  [release.md](.pi/skills/release.md) through publication and verification; report
  specific access blockers and continue unblocked channels.
- When writing agent instructions, including `agent.md`, skills and runtime prompts,
  follow the [instruction authoring guide](packages/runner/docs/instructions.md).
- Keep automated gates green before reporting done: `npm run check` runs
  `check:pinned-deps`, `check:runtime-deps`, `build`, and `typecheck` across all
  workspaces. Pin exact versions (no `^`/`~` ranges) in `dependencies` and
  `devDependencies`.
- Avoid `any` in non-test source, compare structured values field-by-field rather
  than with `JSON.stringify`, split files by concept (not line count), and never
  use fixed `setTimeout` sleeps in tests where a state poll or event wait works.
- Before refactoring `packages/workers/src/cloud-coordinator.ts`, follow the
  behavior-preserving slice plan in
  [packages/workers/docs/design.md](packages/workers/docs/design.md): one slice per PR,
  no unrelated behavior changes or dependency bumps.
