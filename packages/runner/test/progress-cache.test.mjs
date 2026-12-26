// Runs real requests and compares them as sent to models without mid-conversation
// system messages, where any system update rewrites the start of the prompt.
import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { resolveTranscript } from "@earendil-works/pi-ai/utils/transcript";
import { createRegistry, defineExtension, defineTool, Harness, LiveDoc, MemoryStorage } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { createProgress } from "../dist/progress.js";

const interval = 60_000;
const isReminder = message => message.role === "user" && JSON.stringify(message.content).includes("progress update is due");

/** Report progress if allowed, then call one tool per step. Each step advances the clock and patches the saved cadence. */
async function run(t, { intervalMs, progressNotes = true, steps }) {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const { Progress, forAgent } = createProgress("dispatch", true, intervalMs);
  const pending = [...steps];
  const Work = defineExtension({
    name: "test.work",
    tools: [defineTool({
      name: "work", description: "Work", parameters: Type.Object({}), replay: "safe",
      async execute(_, api) {
        t.mock.timers.tick(18_000);
        const step = pending.shift();
        await api.commit(async tx => {
          if (!step) return;
          const progress = await tx.doc(Progress, api.conversationId);
          const input = (await tx.doc(LiveDoc, api.conversationId)).run.inputs.at(-1);
          progress.cadence = { input, notes: [], ...step };
        }, context);
        return { output: [{ type: "text", text: "Checked" }] };
      },
    })],
  });
  const calls = [
    ...progressNotes ? [fauxToolCall("report_progress", { summary: "Checking the export" })] : [],
    ...steps.map(() => fauxToolCall("work", {})),
  ];
  const requests = [];
  const respond = message => transcript => {
    requests.push(structuredClone(resolveTranscript(transcript, false).messages));
    return message;
  };
  const faux = fauxProvider({ provider: "faux", models: [{ id: "faux" }] });
  faux.setResponses([
    ...calls.map(call => respond(fauxAssistantMessage(call, { stopReason: "toolUse" }))),
    respond(fauxAssistantMessage("Done")),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const extensions = [forAgent({ id: "agent", progressNotes }), Work];
  const registry = createRegistry();
  for (const extension of extensions) registry.install(extension);
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  t.after(() => harness.close(context));
  const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux" }, extensions } });
  const settled = await (await root.submit({ type: "input", content: "Check the export" }, context)).wait(context);
  assert.equal(settled.status, "done");
  assert.equal(requests.length, calls.length + 1);
  assert.equal(requests.at(-1).filter(message => message.role === "toolResult" && !message.isError).length, calls.length);
  return requests;
}

/** Every request must extend the previous one, apart from a reminder at its end. */
function assertStablePrefix(requests) {
  assert.match(JSON.stringify(requests[0][0].sections), /report_progress/);
  for (const [index, request] of requests.entries()) {
    assert.ok(!request.slice(0, -1).some(isReminder), "a reminder belongs at the end of one request");
    if (index) {
      const previous = requests[index - 1].filter(message => !isReminder(message));
      assert.deepEqual(request.slice(0, previous.length), previous);
    }
  }
}

const reminded = requests => requests.map(request => isReminder(request.at(-1)));

test("elapsed time leaves the prompt prefix unchanged", async t => {
  const requests = await run(t, { steps: [undefined, undefined, undefined] });
  assertStablePrefix(requests);
  assert.deepEqual(reminded(requests), [false, false, false, false, false]);
});

test("a due update adds a reminder without changing the prompt prefix", async t => {
  const requests = await run(t, { intervalMs: interval, steps: [
    { elapsed: interval - 1 },
    { elapsed: interval },
    { elapsed: interval, notes: ["Comparing the page boundaries"] },
    { elapsed: interval, notes: [], pending: "checkpoint:1:1" },
    { elapsed: interval, input: -1 },
    { elapsed: 0 },
  ] });
  assertStablePrefix(requests);
  // The first two requests precede any step. Authored, queued and earlier-input notes need no reminder.
  assert.deepEqual(reminded(requests), [false, false, false, true, false, false, false, false]);
});

test("an agent with progress notes off gets neither instructions nor reminders", async t => {
  const requests = await run(t, { intervalMs: interval, progressNotes: false, steps: [{ elapsed: interval }] });
  assert.deepEqual(reminded(requests), [false, false]);
  assert.equal(requests[0][0].sections?.["public-progress"], undefined);
});
