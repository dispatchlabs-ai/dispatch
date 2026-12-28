# Use cases

- **WFL-001 — One format for every author:** A file, a person or an agent submits a plan, and each gets the same checks and the same result.
- **WFL-002 — Merge only what was checked:** A commit reaches its target only when CI and the reviewer named by the target have passed that exact commit.
- **WFL-003 — Compete for one target:** Two runs, or a run and an outside push, reach the target at once. One lands, and the other is checked again on top of it.
- **WFL-004 — Fix a failure where it can be fixed:** A failed check, a missing check command and a broken worker each go to a different place, with the evidence.
- **WFL-005 — Change the plan during a run:** An agent adds steps for something it found. Finished work stays and the affected checks run again.
- **WFL-006 — Stop without losing work:** A person stops a run. Nothing new starts, and uncommitted or unmerged work is still there.
- **WFL-007 — Always come to an end:** Agents that never agree end up asking a person, whatever plans they submit.
