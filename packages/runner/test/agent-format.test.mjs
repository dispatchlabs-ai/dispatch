import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentName, parseAgentMarkdown } from "@dispatch/runner/agent-format";
import { loadAgent, loadPreviewAgent } from "../dist/definition.js";

const text = `---
description: Reviewer
model: { provider: example, id: small }
mcp: [docs]
progressNotes: false
---
Review the change.
`;

test("editors see only the authored role; Runner adds inherited instructions", async t => {
  const root = await mkdtemp(join(tmpdir(), "agent-format-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "AGENTS.md"), "Shared rule.");
  await writeFile(join(root, "agent.md"), text);
  const role = parseAgentMarkdown(text);
  assert.deepEqual(role, { description: "Reviewer", model: { provider: "example", id: "small", thinking: "off" },
    instructions: "Review the change.", settings: { mcp: ["docs"], progressNotes: false } });
  const agent = await loadAgent(root, "agent");
  assert.deepEqual(agent.model, role.model);
  assert.deepEqual(agent.mcp, role.settings.mcp);
  assert.match(agent.instructions, /Shared rule\.[\s\S]*# Role instructions from agent\.md\nReview the change\.$/);

  await writeFile(join(root, "preview.ts"), "export default { extensions: [] };");
  const preview = await loadPreviewAgent(root, "agent");
  assert.equal(preview.agent.mcp, undefined);
  assert.equal(preview.agent.progressNotes, false);
});

test("the format rejects invalid IDs, unknown settings and missing instructions", () => {
  assert.match("review-bot", agentName);
  assert.doesNotMatch("review_bot", agentName);
  assert.throws(() => parseAgentMarkdown(text.replace("mcp:", "mcps:")), /unsupported frontmatter key mcps/);
  assert.throws(() => parseAgentMarkdown(text.replace("Review the change.", "")), /requires .*instructions/);
});
