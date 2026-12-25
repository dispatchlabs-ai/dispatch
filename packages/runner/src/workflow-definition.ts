import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";

export type WorkflowStep = {
  name: string; agent: string;
  /** What this step must do, beyond the agent's own instructions. */
  task?: string;
  /** Makes this step a check. It can return the work to this earlier step. */
  sendBackTo?: string;
  /** How many times a check may look at the work before a person decides. */
  maxRounds?: number;
};
export type WorkflowDefinition = { name: string; description: string; steps: WorkflowStep[] };

const name = /^[a-z][a-z0-9-]*$/;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Read `workflows/NAME.yaml`. Its steps run in the order they are written, with an included workflow's steps in its place. */
export async function loadWorkflow(root: string, id: string, within: string[] = []): Promise<WorkflowDefinition> {
  const source = `workflows/${id}.yaml`;
  if (within.includes(id)) throw new Error(`Workflows include each other: ${[...within, id].join(", then ")}.`);
  const text = await readFile(join(root, "workflows", `${id}.yaml`), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") throw new Error(`Missing ${source}.`);
    throw error;
  });
  const fail = (message: string): never => { throw new Error(`${source}: ${message}`); };
  const file: unknown = parse(text);
  if (!isRecord(file)) return fail("expected description and steps.");
  const extra = Object.keys(file).find(key => !["description", "steps"].includes(key));
  if (extra) fail(`unsupported setting ${extra}. A workflow accepts description and steps.`);
  if (typeof file.description !== "string" || !file.description.trim()) fail("description is required.");
  if (!Array.isArray(file.steps) || !file.steps.length) return fail("steps must list at least one step.");
  const steps: WorkflowStep[] = [];
  const add = (step: WorkflowStep) => {
    if (steps.some(other => other.name === step.name)) fail(`step ${step.name} appears twice.`);
    steps.push(step);
  };
  for (const item of file.steps) {
    const entries = isRecord(item) ? Object.entries(item) : [];
    if (entries.length === 1 && entries[0][0] === "workflow") {
      const included = entries[0][1];
      if (typeof included !== "string" || !name.test(included)) return fail("include another workflow as `- workflow: NAME`.");
      (await loadWorkflow(root, included, [...within, id])).steps.forEach(add);
      continue;
    }
    if (entries.length !== 1 || !isRecord(entries[0][1])) return fail("write each step as `- name: { agent: AGENT }`.");
    const [step, settings] = entries[0] as [string, Record<string, unknown>];
    if (!name.test(step)) fail(`invalid step name ${step}.`);
    const unknown = Object.keys(settings).find(key => !["agent", "task", "sendBackTo", "maxRounds"].includes(key));
    if (unknown) fail(`step ${step} has an unsupported setting ${unknown}. A step accepts agent, task, sendBackTo and maxRounds.`);
    const { agent, task, sendBackTo, maxRounds } = settings;
    if (typeof agent !== "string" || !name.test(agent)) return fail(`step ${step} needs an agent.`);
    if (task !== undefined && (typeof task !== "string" || !task.trim())) return fail(`step ${step}'s task must be text.`);
    if (sendBackTo !== undefined && !steps.some(other => other.name === sendBackTo)) fail(`step ${step} can only send work back to an earlier step.`);
    if (maxRounds !== undefined && (sendBackTo === undefined || !Number.isSafeInteger(maxRounds) || (maxRounds as number) < 1))
      fail(`step ${step}'s maxRounds must be a positive whole number, on a step with sendBackTo.`);
    add({ name: step, agent, ...(task ? { task: task.trim() } : {}),
      ...(sendBackTo ? { sendBackTo: sendBackTo as string, maxRounds: maxRounds as number | undefined ?? 3 } : {}) });
  }
  return { name: id, description: (file.description as string).trim(), steps };
}
