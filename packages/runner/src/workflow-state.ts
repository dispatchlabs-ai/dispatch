import { defineDoc } from "@earendil-works/pi-durable";

export type StepResult = {
  result: "done" | "changes" | "blocked"; summary: string;
  /** The exact version of the work this result is about, such as a full commit SHA. */
  version?: string;
};
/** A passed check. It covers only the version it names. */
export type WorkflowCheck = { step: string; agent: string; version?: string };
export type WorkflowRun = {
  id: number; call: number; task: number; workflow: string; request: string;
  status: "running" | "paused" | "finished" | "stopped";
  step: string;
  /** Counts assignments, so a late result cannot settle a later one. */
  turn: number;
  /** How often each checking step has sent the work back since it last passed. */
  rounds: Record<string, number>;
  conversations: Record<string, number>;
  results: Record<string, StepResult>;
  reported: StepResult | null;
  version?: string;
  checks: WorkflowCheck[];
  /** `at` is the entry that asked for help; only a later message from a person can continue the run. */
  paused?: { reason: string; at: number };
};
export type WorkflowState = { last: number; runs: Record<string, WorkflowRun> };

function defineState(namespace: string) {
  return defineDoc<WorkflowState>({
    kind: `${namespace}.workflows`, version: 1, scope: "session", checkpointWhen: () => false,
    initial: () => ({ last: 0, runs: {} }),
  });
}
const states = new Map<string, ReturnType<typeof defineState>>();
/** Every workflow run of one chat. Pi's native task owns the execution. */
export function workflowState(namespace: string) {
  let state = states.get(namespace);
  if (!state) states.set(namespace, state = defineState(namespace));
  return state;
}

/** The run whose current step works in this conversation. */
export function currentRun(state: Readonly<WorkflowState> | undefined, conversation: number) {
  return Object.values(state?.runs ?? {}).find(run => run.status === "running" && run.conversations[run.step] === conversation);
}

/** Where a call sits in its workflow. `passed` never treats a missing version as checked. */
export function workflowPosition(state: Readonly<WorkflowState> | undefined, conversation: number) {
  const run = currentRun(state, conversation);
  const checks = structuredClone(run?.checks ?? []) as WorkflowCheck[];
  return {
    ...(run ? { workflow: run.workflow, step: run.step } : {}),
    passed: (version: unknown, step?: string) => typeof version === "string" && !!version
      && checks.some(check => check.version === version && (step === undefined || check.step === step)),
  };
}
