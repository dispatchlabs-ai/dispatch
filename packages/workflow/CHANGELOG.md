# Changelog

## [Unreleased]

## [0.86.0] - 2027-01-01

- Add `@dispatch/workflow`: plans of agents, actions and waits that a file, a person or an agent can write, with exact revisions, target policies and limits that belong to the run.
- Merge only the exact commit that CI and the target's reviewer have passed. The target moves forward only, so competing merges never lose a change.
- Save runs with the host's own Pi Durable (`@dispatch/workflow/durable`). They survive crashes, can be changed while they run, and are answered or stopped directly.
- Ship the coding workflow as `workflows/coding.yaml`.
