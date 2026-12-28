import type { Actor, Evidence, Run } from "./run.js";

/** What must be true before an action may touch a target. It belongs to the target, never to a plan. */
export type Policy = { target: string; allows: string[]; requires: Requirement[] };
export type Requirement =
  | { receipt: string }
  /** `independent` refuses a reviewer who has also produced a revision of the artifact in this run. */
  | { review: string; independent?: boolean };

/**
 * What still stands in the way of an action, empty when it is allowed.
 * `verify` checks a receipt itself, such as its signature, and returns what is wrong with it.
 */
export function missing(policy: Policy | undefined, run: Run, action: string, artifact: string,
  verify: (evidence: Evidence, revision: string) => string | undefined): string[] {
  if (!policy) return [`No policy covers this target, so ${action} is not allowed.`];
  if (!policy.allows.includes(action)) return [`${policy.target} does not allow ${action}.`];
  const revision = run.artifacts[artifact]?.revision;
  if (!revision) return [`There is no ${artifact} yet.`];
  const latest = (matches: (by: Actor) => boolean) => run.evidence.findLast(item => matches(item.by) && item.revisions[artifact] === revision);
  return policy.requires.flatMap(requirement => {
    const what = "receipt" in requirement ? requirement.receipt : requirement.review;
    const evidence = latest(by => "receipt" in requirement ? by.kind === "action" && by.name === what : by.kind === "agent" && by.role === what);
    if (!evidence) return [`${what} has not checked ${artifact} ${revision}.`];
    if (evidence.verdict !== "pass") return [`${what} did not pass ${artifact} ${revision}.`];
    if ("receipt" in requirement) {
      const wrong = verify(evidence, revision);
      return wrong ? [`${what}: ${wrong}`] : [];
    }
    return requirement.independent && (run.contributors[artifact] ?? []).some(by => by.kind === "agent" && by.role === what)
      ? [`${what} also worked on ${artifact}, so its review is not independent.`] : [];
  });
}
