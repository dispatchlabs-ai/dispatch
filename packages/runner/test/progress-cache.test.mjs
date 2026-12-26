// Ensures the `public-progress` system section stays byte-for-byte identical across
// turns, elapsed time, and Progress doc updates — including when collapsed for models
// without mid-conversation system messages (Gemini, Grok, Mistral, Bedrock, older Claude).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { resolveTranscript } from "@earendil-works/pi-ai/utils/transcript";
import { createProgress } from "../dist/progress.js";

function fakeRenderInput(progressState, liveInput = 1) {
  return {
    conversationId: 1,
    read: {
      async snapshot(doc) {
        if (doc.kind.endsWith(".progress")) return progressState;
        return { run: { inputs: [liveInput] } };
      },
    },
  };
}

function leadingSystemText(sectionText) {
  const collapsed = resolveTranscript(
    {
      messages: [
        { role: "system", content: sectionText, timestamp: 0 },
        { role: "user", content: "hello", timestamp: 1 },
      ],
    },
    false,
  );
  return collapsed.messages[0]?.content;
}

describe("public-progress system prompt prefix stability", () => {
  for (const [label, intervalMs] of [
    ["default mode (no intervalMs)", undefined],
    ["interval mode (60s)", 60_000],
  ]) {
    it(`stays byte-for-byte identical across time and cadence changes in ${label}`, async () => {
      const { ProgressTools } = createProgress("dispatch", true, intervalMs);
      const section = ProgressTools.sections.find((s) => s.key === "public-progress");
      assert.ok(section, "public-progress section must exist");

      const realNow = Date.now;
      try {
        const outputs = [];
        for (const [now, progress] of [
          [1_000_000, { summary: "", sequence: 0 }],
          [1_018_000, { summary: "checking", sequence: 1, at: 1_000_000, cadence: { input: 1, elapsed: 18_000, notes: [] } }],
          [1_065_000, { summary: "still checking", sequence: 2, at: 1_020_000, cadence: { input: 1, elapsed: 65_000, notes: [] } }],
        ]) {
          Date.now = () => now;
          const rendered = await section.render(fakeRenderInput(progress), BACKGROUND_CONTEXT);
          assert.ok(typeof rendered === "string" && rendered.length > 0, "section must render non-empty text");
          assert.ok(!/\bseconds ago\b/i.test(rendered), "must not embed ticking seconds ago");
          assert.ok(!/\bactive seconds until\b/i.test(rendered), "must not embed ticking countdown");
          outputs.push(leadingSystemText(rendered));
        }
        assert.strictEqual(outputs[1], outputs[0]);
        assert.strictEqual(outputs[2], outputs[0]);
      } finally {
        Date.now = realNow;
      }
    });
  }

  it("still mutes the section when host progress notes are disabled", async () => {
    const { ProgressTools } = createProgress("dispatch", false, 60_000);
    const wrap = ProgressTools.wraps.find((w) => w.kind === "section" && w.section === "public-progress");
    assert.ok(wrap, "muted wrap must target public-progress");
    const base = ProgressTools.sections.find((s) => s.key === "public-progress");
    const wrapped = wrap.wrap(base);
    const result = await wrapped.render(fakeRenderInput({ summary: "", sequence: 0 }), BACKGROUND_CONTEXT);
    assert.strictEqual(result, undefined);
  });
});
