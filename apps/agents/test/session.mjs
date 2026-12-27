// Turns a saved session into the model's side of it, and plays that back in place of the model providers.
// Only the models are replaced. The tools they call run for real, so a session has to come from the scene it is played in.
import { readFileSync } from "node:fs";
import { replayDocument } from "@dispatch/runner/records";
import { readSqliteSnapshot } from "@dispatch/runner/replay";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

/** Stands for the scene's folder, which is different in each run. */
const placeholder = "%SCENE_FOLDER%";
const agentIn = instructions => /# Role instructions from agents\/([a-z-]+)\/agent\.md/.exec(instructions)?.[1];
const text = ({ content }) => typeof content === "string" ? content : content.filter(part => part.type === "text").map(part => part.text).join("\n");

/** What one chat's saved session holds: the person's requests, the workflow runs, and by agent the model's answers and
 * the tool results it saw. `handoffs` pairs what each step reported with what the next one was shown. `failures` lists
 * the tool calls and `errors` the model calls that failed. */
export function readSession(file) {
  const { documents, documentRevisions, entries } = readSqliteSnapshot(file);
  const document = kind => documents.filter(item => item.kind === kind).map(item => ({ owner: item.owner_id, value: replayDocument(
    documentRevisions.filter(revision => revision.document_id === item.id).map(revision => ({ ...revision, content: JSON.parse(revision.content) }))).value }));
  const agents = new Map(document("pi.agent").map(({ owner, value }) => [owner, { name: agentIn(value.instructions), cwd: value.cwd }]));
  const places = [...new Set([...agents.values()].map(agent => agent.cwd))];
  const folder = places.length === 1 && /^((?:\/private)?\/tmp\/dispatch-agents-[^/]+)\/dispatch$/.exec(places[0])?.[1];
  if (!folder) throw new Error(`This session worked in ${places.join(" and ")}. Only one from the tests' own repository can be played back.`);
  const session = { requests: [], runs: Object.values(document("dispatch.workflows")[0]?.value.runs ?? {}), answers: {}, results: {}, handoffs: [], failures: [], errors: [] };
  for (const entry of entries) for (const message of JSON.parse(entry.record).model ?? []) {
    const { name } = agents.get(entry.conversation_id);
    if (message.role === "user" && entry.conversation_id === 1) session.requests.push(text(message));
    else if (message.role === "user" && session.handoffs.length) session.handoffs.at(-1).shown ??= text(message);
    if (message.role === "toolResult") {
      const results = session.results[name] ??= [];
      results.push(text(message));
      if (message.isError) session.failures.push({ agent: name, call: results.length, text: text(message) });
    }
    if (message.role !== "assistant") continue;
    // Pi leaves these out of what the model is shown next, and asks again.
    if (["error", "aborted", "deferred"].includes(message.stopReason)) {
      session.errors.push(`${name}: ${message.errorMessage ?? message.stopReason}`);
      continue;
    }
    const answer = message.content.flatMap(part => part.type === "text" ? [{ text: part.text }]
      : part.type === "toolCall" ? [{ tool: part.name, arguments: part.arguments }] : []);
    for (const part of answer) if (part.tool === "finish_step") session.handoffs.push({ ...part.arguments });
    (session.answers[name] ??= []).push(JSON.parse(JSON.stringify(answer).replaceAll(folder, placeholder)));
  }
  return session;
}

const fake = models => fauxProvider({ api: "faux", models: models.map(id => ({ id, reasoning: true })) });
/** By agent, because two of them can be at work at once. Every provider in the host shares them. */
let queues;

/** A model provider that gives each agent its recorded answers, in order. An agent that asks once too often gets an error. */
export function recordedModels(models, file, folder) {
  queues ??= new Map(Object.entries(JSON.parse(readFileSync(file, "utf8").replaceAll(placeholder, folder)).answers).map(([agent, answers]) => {
    const queue = fake(models);
    queue.setResponses(answers.map(answer => fauxAssistantMessage(answer.map(part => part.tool ? fauxToolCall(part.tool, part.arguments) : fauxText(part.text)),
      { stopReason: answer.some(part => part.tool) ? "toolUse" : "stop" })));
    return [agent, queue.provider];
  }));
  const { provider } = fake(models);
  const queueFor = ({ messages }) => {
    const prompt = messages.filter(message => message.role === "system").flatMap(message => [text(message), ...Object.values(message.sections ?? {})]).join("\n");
    return queues.get(agentIn(prompt)) ?? provider;
  };
  return { ...provider,
    stream: (model, context, options) => queueFor(context).stream(model, context, options),
    streamSimple: (model, context, options) => queueFor(context).streamSimple(model, context, options) };
}
