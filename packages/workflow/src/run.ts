import { canonical, digest, inputsOf, retryable, type Cause, type Definition, type Json, type Step } from "./definition.js";

/** Who did something. The host fills this in; a model never names itself. */
export type Actor =
  | { kind: "agent"; role: string }
  | { kind: "action" | "wait"; name: string }
  | { kind: "person"; id: string };
type Revisions = Record<string, string>;

export type Artifact = { revision: string; by: Actor; step: string; turn: number };
export type Result = { step: string; turn: number; inputs: Revisions; summary: string; data?: Json };
/**
 * One verdict on exact revisions. Evidence is only ever added, so the record of a run stays whole.
 * An agent gives a verdict only on the artifact its step checks. Having worked from an artifact says nothing about it.
 */
export type Evidence = { turn: number; step: string; by: Actor; revisions: Revisions; verdict: "pass" | "fail"; cause?: Cause; summary: string; data?: Json };
export type Assignment = {
  turn: number; step: string;
  /** Exact revisions the step works from. The host reads them here, never from a model. */
  inputs: Revisions;
  /** What the step must hear: findings to fix, a person's answer, or a change of plan. */
  feedback?: string;
  /** The step last started with the same settings on the same revisions, so its own conversation may go on if it still exists. */
  continues?: true;
  /** Counts tries of the same work after a timeout or a broken worker. */
  attempt: number;
};
export type Plan = { definition: Definition; digest: string; author: Actor; reason?: string; turn: number };
export type Limits = {
  /** Steps started in all. A plan can put its own finished steps out of date again and again without anything failing. */
  starts: number;
  sendBacks: number; retries: number; replans: number;
};
export type Pause = {
  turn: number; step: string; reason: string; cause: Cause | "blocked" | "lost" | "limit";
  /** The step that gets the work, with the answer, once a person replies. */
  target?: string;
};
export type Run = {
  version: 1;
  /** What people call this run. Another session may use the same one. */
  id: string;
  /** Names everything the run owns outside its session, so it is unique everywhere. */
  key: string;
  request: string;
  /** What the run may change, such as `owner/name#main`. It never changes, whatever happens to the host's settings. */
  target?: string;
  status: "running" | "paused" | "stopping" | "stopped" | "finished";
  /** Every plan this run has had. The last one is in force. */
  plans: Plan[];
  /** A plan accepted while a step works. It takes effect when that step ends. */
  pending?: Plan;
  /** Counts assignments, so a late result cannot settle a later one. */
  turn: number;
  current?: Assignment;
  artifacts: Record<string, Artifact>;
  /** Everyone who has produced a revision of an artifact, for independent review. */
  contributors: Record<string, Actor[]>;
  results: Record<string, Result>;
  evidence: Evidence[];
  /** What a step must hear when it next starts. Kept here so a step added in front of it cannot lose it. */
  feedback: Record<string, string>;
  /** What each step was given when it last started, as one digest. */
  started: Record<string, string>;
  /** How often each step has returned the work since it last passed. */
  rounds: Record<string, number>;
  /** Totals for the whole run. A new plan does not reset them; only a person's answer does. */
  used: { starts: number; sendBacks: number; replans: number };
  limits: Limits;
  paused?: Pause;
};

export type Outcome =
  | { type: "done"; summary: string; /** The exact revision the host read for a step that produces one. */ revision?: string; data?: Json }
  /** The step did its job and the work did not pass, or could not be judged. */
  | { type: "returned"; cause: Cause; summary: string; data?: Json }
  /** An action had to bring an artifact up to date first, so earlier checks no longer cover it. */
  | { type: "moved"; artifact: string; revision: string; summary: string }
  | { type: "blocked"; summary: string }
  /** The step ended without a usable result, or nobody can tell whether it took effect. */
  | { type: "lost"; summary: string };
export type Event =
  | { type: "settled"; turn: number; outcome: Outcome }
  | { type: "answered"; turn: number; by: Actor; message: string }
  | { type: "replanned"; base: string; definition: Definition; by: Actor; reason: string }
  | { type: "stop" };
export type Effect =
  | { type: "start"; assignment: Assignment }
  | { type: "cancel"; turn: number }
  | { type: "post"; turn: number; kind: "progress" | "paused" | "finished" | "stopped"; text: string }
  /** The run is over: end everything it owns and clean up its workspace. */
  | { type: "release" };
export type Next = { run: Run; effects: Effect[]; /** Why an event changed nothing. */ refused?: string };

export const defaultLimits: Limits = { starts: 300, sendBacks: 12, retries: 2, replans: 5 };

export const planOf = (run: Run): Plan => run.plans[run.plans.length - 1];
export const stepOf = (run: Run, name: string): Step | undefined => planOf(run).definition.steps.find(step => step.name === name);
const actorOf = (step: Step): Actor => step.kind === "agent" ? { kind: "agent", role: step.agent }
  : step.kind === "action" ? { kind: "action", name: step.action } : { kind: "wait", name: step.wait };
const revisionsOf = (run: Run, step: Step): Revisions => Object.fromEntries(inputsOf(step).map(name => [name, run.artifacts[name].revision]));

/** A step is satisfied while its result still covers the current revision of everything it used. */
export function satisfied(run: Run, step: Step): boolean {
  const result = run.results[step.name];
  return !!result && result.step === digest(step) && inputsOf(step).every(name => run.artifacts[name]?.revision === result.inputs[name]);
}
export const over = (run: Run): boolean => run.status === "finished" || run.status === "stopped";

export function start(input: { id: string; key: string; request: string; target?: string; definition: Definition; author: Actor; limits?: Partial<Limits> }): Next {
  const run: Run = {
    version: 1, id: input.id, key: input.key, request: input.request, ...(input.target ? { target: input.target } : {}), status: "running", turn: 0,
    plans: [{ definition: input.definition, digest: digest(input.definition), author: input.author, turn: 0 }],
    artifacts: {}, contributors: {}, results: {}, evidence: [], feedback: {}, started: {}, rounds: {}, used: { starts: 0, sendBacks: 0, replans: 0 },
    limits: { ...defaultLimits, ...input.limits },
  };
  const effects: Effect[] = [];
  advance(run, effects);
  return { run, effects };
}

/** The next state of a run. It reads nothing but its arguments, so replaying an event gives the same answer. */
export function apply(previous: Run, event: Event): Next {
  const run = structuredClone(previous);
  const effects: Effect[] = [];
  const refused = change(run, event, effects);
  return refused ? { run: previous, effects: [], refused } : { run, effects };
}

function change(run: Run, event: Event, effects: Effect[]): string | undefined {
  if (over(run)) return `This run has already ${run.status}.`;
  switch (event.type) {
    case "stop": {
      if (run.status === "stopping") return "This run is already stopping.";
      delete run.pending;
      if (!run.current) return void end(run, "stopped", "Stopped.", effects);
      run.status = "stopping";
      effects.push({ type: "cancel", turn: run.current.turn });
      return;
    }
    case "settled": return settle(run, event.turn, event.outcome, effects);
    case "answered": {
      if (run.status !== "paused" || run.paused?.turn !== event.turn) return "This run is not waiting for that answer.";
      if (event.by.kind !== "person") return "Only a person can answer a paused run.";
      const { step, target, reason } = run.paused;
      const answer = `A person answered:\n${event.message}`;
      // A person has looked, so the run gets its full allowance again.
      run.used.starts = run.used.sendBacks = 0;
      delete run.rounds[step];
      delete run.paused;
      run.status = "running";
      return void (target ? sendBack(run, step, target, `${reason}\n\n${answer}`, effects) : (tell(run, step, answer), advance(run, effects)));
    }
    case "replanned": return replan(run, event, effects);
  }
}

function settle(run: Run, turn: number, outcome: Outcome, effects: Effect[]): string | undefined {
  const { current } = run;
  if (!current || current.turn !== turn) return "That result belongs to an earlier assignment.";
  const step = stepOf(run, current.step)!;
  delete run.current;
  const by = actorOf(step);
  const record = (verdict: "pass" | "fail", cause?: Cause) => {
    const judged = step.kind === "agent" ? step.checks ? [step.checks] : [] : step.uses;
    if (!judged.length) return;
    const revisions = Object.fromEntries(judged.map(name => [name, current.inputs[name]]));
    run.evidence.push({ turn, step: step.name, by, revisions, verdict, ...(cause ? { cause } : {}), summary: outcome.summary,
      ...("data" in outcome && outcome.data !== undefined ? { data: outcome.data } : {}) });
  };
  const produces = step.kind === "agent" ? step.produces : undefined;
  let result = outcome;
  if (result.type === "done" && produces && !result.revision) result = { type: "lost", summary: `${step.name} ended without a ${produces} to hand over. ${result.summary}` };
  if (result.type === "returned" && step.kind === "agent" && !step.checks && result.cause === "changes")
    result = { type: "lost", summary: `${step.name} asked for changes, but it does not check anything. ${result.summary}` };

  // What happened is recorded even when the run is stopping: a merge that went through did go through.
  if (result.type === "done") {
    if (produces) produce(run, produces, result.revision!, by, step.name, turn);
    run.results[step.name] = { step: digest(step), turn, inputs: current.inputs, summary: result.summary, ...(result.data === undefined ? {} : { data: result.data }) };
    record("pass");
    delete run.rounds[step.name];
  } else if (result.type === "returned" && !retryable.has(result.cause)) record("fail", result.cause);
  else if (result.type === "moved") {
    if (!Object.hasOwn(current.inputs, result.artifact)) result = { type: "lost", summary: `${step.name} moved ${result.artifact}, which it does not use.` };
    else produce(run, result.artifact, result.revision, by, step.name, turn);
  }
  if (run.status === "stopping") return void end(run, "stopped", result.type === "done"
    ? `Stopped after ${step.name} ended: ${result.summary} No further steps were started.` : `Stopped at ${step.name}.`, effects);

  switch (result.type) {
    case "done":
      effects.push({ type: "post", turn, kind: "progress", text: `${step.name}: ${result.summary}` });
      return void advance(run, effects);
    case "moved":
      // Counted like a return, so a busy target cannot keep a run going forever.
      if (++run.used.sendBacks > run.limits.sendBacks) return void pause(run, turn, step.name, "limit", result.summary, effects);
      effects.push({ type: "post", turn, kind: "progress", text: `${step.name}: ${result.summary}` });
      return void advance(run, effects);
    case "blocked": return void pause(run, turn, step.name, "blocked", result.summary, effects);
    case "lost": return void pause(run, turn, step.name, "lost", result.summary, effects);
    case "returned": {
      const { cause, summary } = result;
      if (retryable.has(cause) && current.attempt <= run.limits.retries) return void advance(run, effects, { step: step.name, attempt: current.attempt + 1 });
      const target = step.sendBackTo[cause];
      if (!target) return void pause(run, turn, step.name, cause, summary, effects);
      const rounds = run.rounds[step.name] = (run.rounds[step.name] ?? 0) + 1;
      if (rounds >= step.maxRounds || run.used.sendBacks >= run.limits.sendBacks) return void pause(run, turn, step.name, "limit", summary, effects, target);
      run.used.sendBacks++;
      effects.push({ type: "post", turn, kind: "progress", text: `${step.name} returned the work to ${target} (${rounds} of ${step.maxRounds}). ${summary}` });
      return void sendBack(run, step.name, target, `${step.name} did not pass (${cause}):\n\n${summary}`, effects);
    }
  }
}

function produce(run: Run, artifact: string, revision: string, by: Actor, step: string, turn: number) {
  run.artifacts[artifact] = { revision, by, step, turn };
  const known = run.contributors[artifact] ??= [];
  if (!known.some(actor => canonical(actor) === canonical(by))) known.push(by);
}

/** Add to what a step will hear when it next starts. Nothing said earlier is lost. */
function tell(run: Run, step: string, text: string) {
  run.feedback[step] = run.feedback[step] ? `${run.feedback[step]}\n\n${text}` : text;
}

/** The target continues its own work, and every step from it to the one that returned the work must run again. */
function sendBack(run: Run, from: string, target: string, feedback: string, effects: Effect[]) {
  const { steps } = planOf(run).definition;
  const first = steps.findIndex(step => step.name === target);
  const last = steps.findIndex(step => step.name === from);
  for (const step of steps.slice(first, last + 1)) delete run.results[step.name];
  tell(run, target, feedback);
  advance(run, effects);
}

function pause(run: Run, turn: number, step: string, cause: Pause["cause"], reason: string, effects: Effect[], target?: string) {
  adopt(run);
  run.status = "paused";
  run.paused = { turn, step, cause, reason, ...(target ? { target } : {}) };
  effects.push({ type: "post", turn, kind: "paused", text: `${step} needs you: ${reason}` });
}

function end(run: Run, status: "finished" | "stopped", text: string, effects: Effect[]) {
  run.status = status;
  delete run.current;
  delete run.paused;
  delete run.pending;
  effects.push({ type: "post", turn: run.turn, kind: status, text }, { type: "release" });
}

/** Give the first step without a current result its assignment. */
function advance(run: Run, effects: Effect[], again?: { step: string; attempt: number }) {
  adopt(run);
  const step = planOf(run).definition.steps.find(item => !satisfied(run, item));
  if (!step) {
    const last = planOf(run).definition.steps.at(-1)!;
    return end(run, "finished", run.results[last.name].summary, effects);
  }
  if (run.used.starts >= run.limits.starts)
    return pause(run, run.turn, step.name, "limit", `This run has started ${run.used.starts} steps since a person last looked at it.`, effects);
  run.used.starts++;
  const feedback = run.feedback[step.name];
  delete run.feedback[step.name];
  const inputs = revisionsOf(run, step);
  const given = digest({ step, inputs });
  run.current = { turn: ++run.turn, step: step.name, inputs, attempt: again?.step === step.name ? again.attempt : 1, ...(feedback ? { feedback, ...(run.started[step.name] === given ? { continues: true } : {}) } : {}) };
  run.started[step.name] = given;
  effects.push({ type: "start", assignment: run.current });
}

function adopt(run: Run) {
  if (!run.pending) return;
  run.plans.push(run.pending);
  delete run.pending;
}

/** Finished work stays. A new plan may only change steps that have no current result and are not at work now. */
function replan(run: Run, event: Extract<Event, { type: "replanned" }>, effects: Effect[]): string | undefined {
  const plan = planOf(run);
  if (run.status === "stopping") return "This run is stopping.";
  if (!plan.definition.replan) return "This workflow does not allow its plan to change.";
  if (run.pending) return "Another new plan is already waiting for the current step to end.";
  if (event.base !== plan.digest) return "The plan has changed since this one was written. Read it again.";
  if (run.used.replans >= run.limits.replans) return `This run's plan has already changed ${run.limits.replans} times.`;
  if (run.paused?.cause === "limit") return "This run reached its limit. A person must answer first.";
  const { definition } = event;
  if (definition.workspace !== plan.definition.workspace) return "A new plan cannot change the workspace.";
  for (const name of Object.keys(run.artifacts))
    if (definition.artifacts[name] !== plan.definition.artifacts[name]) return `A new plan must keep the artifact ${name}, because work on it exists.`;
  const kept = plan.definition.steps.filter(step => step.name === run.current?.step || satisfied(run, step));
  let from = 0;
  for (const step of kept) {
    const at = definition.steps.findIndex((item, index) => index >= from && item.name === step.name);
    if (at < 0 || digest(definition.steps[at]) !== digest(step)) return `${step.name} has ${step.name === run.current?.step ? "started" : "finished"}, so a new plan must keep it as it is and in order.`;
    from = at + 1;
  }
  run.used.replans++;
  run.pending = { definition, digest: digest(definition), author: event.by, reason: event.reason, turn: run.turn };
  effects.push({ type: "post", turn: run.turn, kind: "progress", text: `The plan changed: ${event.reason}` });
  if (run.status !== "paused") return;
  // A plan that deals with the problem gets a paused run going again.
  const { step } = run.paused!;
  delete run.paused;
  run.status = "running";
  adopt(run);
  if (stepOf(run, step)) tell(run, step, `The plan changed: ${event.reason}`);
  advance(run, effects);
}
