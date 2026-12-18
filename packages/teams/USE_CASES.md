# Use cases

- **MT-001 — Conversation:** A user addresses an existing agent in an allowed
  Microsoft Teams 1:1 chat, group chat, or channel thread and receives its
  response in the same conversation/thread.
- **MT-002 — Steering:** A follow-up addressed to the bot reaches active native
  work as steering, preserving the original definition and conversation history.
- **MT-003 — Recovery:** A host restarts with retained native state and resumes
  admitted work and safe pending deliveries. Unconfirmed activity creation
  requires [manual review](README.md#recovery-and-uncertain-delivery) instead of automatic resend.
- **MT-004 — Stop:** An authenticated participant stops the conversation and its
  host-owned execution; a later message can resume with saved history.
- **MT-005 — Multi-tenant isolation:** A host routes distinct customer Entra
  tenants or pinned conversation IDs to separate scoped agent definitions and
  worker profiles while rejecting unconfigured tenants, conversations, and users.

Not supplied: Graph API channel-history scraping, user-delegated file uploads,
Azure Bot provisioning, or company agent definitions.
