import { createHash } from "node:crypto";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Why a step did not pass. Each cause can go to a different step; `changes` is a reviewer's findings. */
export const causes = ["changes", "failed", "setup", "dependencies", "timeout", "infrastructure"] as const;
export type Cause = typeof causes[number];
/** Causes that say nothing about the work itself, so the same step is tried again before anyone is asked. */
export const retryable: ReadonlySet<Cause> = new Set(["timeout", "infrastructure"]);

type Common = {
  name: string;
  /** Artifacts this step works from. It runs again when one of them has a new revision. */
  uses: string[];
  /** Where each cause returns the work. A cause without a target pauses the run. */
  sendBackTo: Partial<Record<Cause, string>>;
  /** How often this step may return the work before a person decides. */
  maxRounds: number;
};
export type AgentStep = Common & { kind: "agent"; agent: string; task?: string; produces?: string; checks?: string };
export type ActionStep = Common & { kind: "action"; action: string; with?: Json };
export type WaitStep = Common & { kind: "wait"; wait: string; with?: Json; timeoutMs: number };
export type Step = AgentStep | ActionStep | WaitStep;
export type Definition = {
  description: string;
  workspace?: "git";
  /** Name to kind, such as `change: git.commit`. */
  artifacts: Record<string, string>;
  steps: Step[];
  /** Whether the plan may change while it runs. */
  replan: boolean;
};

/** What this host can run. A definition only names these; it cannot define a role, an action or a wait. */
export type Catalog = { agents: ReadonlySet<string>; actions: ReadonlySet<string>; waits: ReadonlySet<string>; artifacts: ReadonlySet<string>;
  /** Kinds of workspace this host can give a run. Left out, it has none. */
  workspaces?: ReadonlySet<string>;
  /** Artifact kinds and actions that make no sense outside a workspace. */
  needWorkspace?: ReadonlySet<string> };

export class DefinitionError extends Error { override name = "DefinitionError"; }

const fail = (message: string): never => { throw new DefinitionError(message); };
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const id = /^[a-z][a-z0-9-]*$/;
const dotted = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/;
/** Names that would reach an object's prototype. */
const reserved = new Set(["constructor", "prototype"]);
const units = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;
const maxSteps = 100;

function name(value: unknown, what: string, pattern = id): string {
  return typeof value === "string" && pattern.test(value) && !reserved.has(value) ? value : fail(`${what} must be a lower-case name.`);
}
function duration(value: unknown, what: string): number {
  const match = typeof value === "string" ? /^([1-9]\d{0,5})(s|m|h|d)$/.exec(value) : null;
  return match ? Number(match[1]) * units[match[2] as keyof typeof units] : fail(`${what} must be a duration such as 30m, 2h or 3d.`);
}
function json(value: unknown, what: string): Json {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(item => json(item, what));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, json(item, what)]));
  return fail(`${what} must be plain data.`);
}
function only(value: Record<string, unknown>, allowed: string[], what: string) {
  const extra = Object.keys(value).find(key => !allowed.includes(key));
  if (extra) fail(`${what} has an unsupported setting ${extra}. It accepts ${allowed.join(", ")}.`);
}

/**
 * Read a definition from plain data, whoever wrote it: a file, a person or an agent.
 * All of them get the same checks and the same result.
 */
export function readDefinition(input: unknown, catalog: Catalog): Definition {
  if (!isRecord(input)) return fail("A workflow is an object with description, artifacts and steps.");
  only(input, ["description", "workspace", "artifacts", "steps", "replan"], "The workflow");
  const { description, workspace } = input;
  if (typeof description !== "string" || !description.trim()) return fail("description is required.");
  if (workspace !== undefined && workspace !== "git") return fail("workspace must be git.");
  if (workspace && !catalog.workspaces?.has(workspace)) return fail(`This host has no ${workspace} workspace to work in.`);
  if (input.replan !== undefined && typeof input.replan !== "boolean") return fail("replan must be true or false.");
  if (input.artifacts !== undefined && !isRecord(input.artifacts)) return fail("artifacts must map names to kinds.");
  const artifacts: Record<string, string> = {};
  for (const [key, kind] of Object.entries(input.artifacts ?? {})) {
    const known = name(kind, `artifact ${key}'s kind`, dotted);
    if (!catalog.artifacts.has(known)) fail(`Unknown artifact kind ${known}. Available: ${[...catalog.artifacts].join(", ")}.`);
    artifacts[name(key, "an artifact")] = known;
  }
  if (!Array.isArray(input.steps) || !input.steps.length) return fail("steps must list at least one step.");
  if (input.steps.length > maxSteps) return fail(`A workflow has at most ${maxSteps} steps.`);
  const steps: Step[] = [];
  const produced = new Set<string>();
  for (const item of input.steps as unknown[]) {
    const entries = isRecord(item) ? Object.entries(item) : [];
    if (entries.length !== 1 || !isRecord(entries[0][1])) return fail("Write each step as `- name: { agent: AGENT }`.");
    const [key, settings] = entries[0] as [string, Record<string, unknown>];
    const step = readStep(name(key, "a step"), settings, artifacts, steps, catalog);
    for (const artifact of [...step.uses, ...(step.kind === "agent" && step.checks ? [step.checks] : [])])
      if (!produced.has(artifact)) fail(`step ${key} needs ${artifact}, which no earlier step produces.`);
    if (step.kind === "agent" && step.produces) produced.add(step.produces);
    steps.push(step);
  }
  acyclic(steps);
  const homeless = workspace ? undefined : [...Object.values(artifacts), ...steps.flatMap(step => step.kind === "action" ? [step.action] : [])].find(name => catalog.needWorkspace?.has(name));
  if (homeless) return fail(`${homeless} needs a workspace. Add \`workspace: git\`.`);
  return { description: description.trim(), ...(workspace ? { workspace } : {}), artifacts, steps, replan: input.replan !== false };
}

/** Two artifacts made from each other would put each other out of date forever, with every step succeeding. */
function acyclic(steps: Step[]) {
  const from = new Map<string, Set<string>>();
  for (const step of steps) if (step.kind === "agent" && step.produces)
    from.set(step.produces, new Set([...from.get(step.produces) ?? [], ...step.uses]));
  const clear = new Set<string>();
  const visit = (artifact: string, path: string[]) => {
    if (clear.has(artifact)) return;
    if (path.includes(artifact)) fail(`These artifacts are made from each other: ${[...path.slice(path.indexOf(artifact)), artifact].join(", then ")}.`);
    for (const source of from.get(artifact) ?? []) visit(source, [...path, artifact]);
    clear.add(artifact);
  };
  for (const artifact of from.keys()) visit(artifact, []);
}

function readStep(key: string, settings: Record<string, unknown>, artifacts: Record<string, string>, earlier: Step[], catalog: Catalog): Step {
  const what = `step ${key}`;
  if (earlier.some(step => step.name === key)) fail(`${what} appears twice.`);
  const kinds = (["agent", "action", "wait"] as const).filter(kind => settings[kind] !== undefined);
  if (kinds.length !== 1) fail(`${what} needs exactly one of agent, action or wait.`);
  const kind = kinds[0];
  const shared = [kind, "uses", "sendBackTo", "maxRounds"];
  only(settings, kind === "agent" ? [...shared, "task", "produces", "checks"] : kind === "action" ? [...shared, "with"] : [...shared, "with", "timeout"], what);
  const artifact = (value: unknown, setting: string) => {
    const known = name(value, `${what}'s ${setting}`);
    return Object.hasOwn(artifacts, known) ? known : fail(`${what} names ${known}, which artifacts does not list.`);
  };
  const uses = settings.uses === undefined ? [] : (Array.isArray(settings.uses) ? settings.uses as unknown[] : [settings.uses]).map(value => artifact(value, "uses"));
  if (new Set(uses).size !== uses.length) fail(`${what} uses an artifact twice.`);
  const target = (value: unknown) => {
    const known = name(value, `${what}'s sendBackTo`);
    return earlier.some(step => step.name === known && step.kind === "agent") ? known : fail(`${what} can only send work back to an earlier agent step.`);
  };
  let sendBackTo: Partial<Record<Cause, string>> = {};
  if (isRecord(settings.sendBackTo)) {
    only(settings.sendBackTo, [...causes], `${what}'s sendBackTo`);
    sendBackTo = Object.fromEntries(Object.entries(settings.sendBackTo).map(([cause, value]) => [cause, target(value)]));
  } else if (settings.sendBackTo !== undefined) {
    // One name covers problems in the work. A missing check command or a broken worker is not the author's to fix by default.
    const only = target(settings.sendBackTo);
    sendBackTo = kind === "agent" ? { changes: only } : { failed: only, dependencies: only };
  }
  const { maxRounds } = settings;
  if (maxRounds !== undefined && (!Number.isSafeInteger(maxRounds) || (maxRounds as number) < 1 || !Object.keys(sendBackTo).length))
    fail(`${what}'s maxRounds must be a positive whole number, on a step with sendBackTo.`);
  const common = { name: key, uses, sendBackTo, maxRounds: (maxRounds as number | undefined) ?? 3 };
  if (kind === "agent") {
    const agent = name(settings.agent, `${what}'s agent`);
    if (!catalog.agents.has(agent)) fail(`Unknown agent ${agent}. Available: ${[...catalog.agents].join(", ")}.`);
    const { task } = settings;
    if (task !== undefined && (typeof task !== "string" || !task.trim())) return fail(`${what}'s task must be text.`);
    const produces = settings.produces === undefined ? undefined : artifact(settings.produces, "produces");
    const checks = settings.checks === undefined ? undefined : artifact(settings.checks, "checks");
    if (produces && checks) fail(`${what} cannot both produce and check. A check must not change the work.`);
    if (produces && uses.includes(produces)) fail(`${what} cannot use the artifact it produces. It always continues from the latest one.`);
    return { ...common, kind, agent, ...(task ? { task: task.trim() } : {}), ...(produces ? { produces } : {}), ...(checks ? { checks } : {}) };
  }
  const extra = settings.with === undefined ? {} : { with: json(settings.with, `${what}'s with`) };
  const known = name(settings[kind], `${what}'s ${kind}`, dotted);
  const available = kind === "action" ? catalog.actions : catalog.waits;
  if (!available.has(known)) fail(`Unknown ${kind} ${known}. Available: ${[...available].join(", ")}.`);
  if (kind === "action") return { ...common, kind, action: known, ...extra };
  return { ...common, kind, wait: known, ...extra, timeoutMs: duration(settings.timeout, `${what}'s timeout`) };
}

/** The artifacts whose exact revisions a step's result depends on. */
export const inputsOf = (step: Step): string[] => step.kind === "agent" && step.checks ? [...new Set([...step.uses, step.checks])] : step.uses;

/** One text for equal data, whatever order its keys were written in. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (isRecord(value)) return `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
export const digest = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex");
