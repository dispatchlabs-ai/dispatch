import { join } from "node:path";
import type { CiClient } from "@dispatch/ci/client";
import { verifyReceipt, type Receipt, type SignedReceipt, type TrustedKeys } from "@dispatch/ci/receipt";
import type { Json, Step } from "./definition.js";
import type { ActionContext, ActionHandler, ActionInput, WorkflowHost } from "./durable-types.js";
import { closeCheckout, foldersUnder, handOver, isMerged, mergeExact, openCheckout, openWorkspace, wrongRemote, releaseWorkspace, syncCheckout, updateFromBase, type Git, type Workspace } from "./git.js";
import type { Policy } from "./policy.js";
import { planOf, type Outcome, type Run } from "./run.js";

export const commitKind = "git.commit";
export const pullRequestKind = "github.pull-request";
export const qualify = "ci.qualify";
export const merge = "repo.merge";

/** What a host with a repository adds to its catalog. */
export const repositoryCatalog = { artifacts: [commitKind, pullRequestKind], actions: [qualify, merge], workspaces: new Set(["git"]), needWorkspace: new Set([commitKind, pullRequestKind, qualify, merge]) } as const;

export type PullRequest = { number: number; url: string; head: string; open: boolean };
export type RepositoryOptions = {
  /** `owner/name`, as CI and policies know it. */
  repository: string;
  /** Where the repository lives, `github.com` if left out. For an SSH alias, the alias. */
  host?: string;
  /** The person's own checkout. Runs work in worktrees of it and never in it. */
  checkout: string;
  remote?: string;
  base?: string;
  /** A folder outside the checkout for the runs' worktrees. */
  worktrees: string;
  git: Git;
  ci: CiClient & { receipt(job: string): Promise<SignedReceipt | null> };
  /** The workers whose receipts count, and their public keys. */
  trustedKeys: TrustedKeys;
  /** Commands a receipt must show as passed. */
  requiredChecks: string[];
  /** The target's rules. Its `target` must be this repository and base, as `owner/name#base`. Without one, nothing merges. */
  policy?: Policy;
  /** The branch's newest pull request. Needed for `github.pull-request` artifacts. */
  pullRequest?: (branch: string) => Promise<PullRequest | undefined>;
};
/** Reads a branch's newest pull request with GitHub's command line, given a function that runs `gh`. */
export function githubPullRequests(gh: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>, repository: string): (branch: string) => Promise<PullRequest | undefined> {
  return async branch => {
    const { code, stdout, stderr } = await gh(["pr", "list", "--repo", repository, "--head", branch, "--state", "all", "--limit", "1", "--json", "number,url,headRefOid,state"]);
    if (code !== 0) throw new Error(`gh pr list failed: ${stderr.trim() || `exit ${code}`}`);
    const [found] = JSON.parse(stdout) as { number: number; url: string; headRefOid: string; state: string }[];
    return found && { number: found.number, url: found.url, head: found.headRefOid, open: found.state === "OPEN" };
  };
}
/** The part of a workflow host that knows one Git repository. */
export type RepositoryHost = Required<Pick<WorkflowHost, "target" | "actions" | "prepareAgent" | "handOver" | "policy" | "release">>;

const short = (commit: string) => commit.slice(0, 12);

/** Why a signed receipt does not show that this commit passed, or nothing. */
export function receiptProblem(signed: unknown, expected: { repository: string; commit: string; requiredChecks: string[]; trustedKeys: TrustedKeys }): string | undefined {
  let receipt: Receipt;
  try { receipt = verifyReceipt(signed as SignedReceipt, expected.trustedKeys); } catch (error) { return `its receipt is not valid: ${error instanceof Error ? error.message : String(error)}`; }
  if (receipt.repository !== expected.repository) return `its receipt is for ${receipt.repository}.`;
  if (receipt.commit !== expected.commit) return `its receipt is for commit ${receipt.commit}.`;
  if (receipt.outcome !== "passed") return `its receipt says ${receipt.outcome}.`;
  const skipped = expected.requiredChecks.find(command => !receipt.stages.some(stage => stage.command === command && stage.exitCode === 0));
  return skipped && `its receipt does not cover ${skipped}.`;
}

export function createRepositoryHost(options: RepositoryOptions): RepositoryHost {
  const { git, ci, repository, checkout, remote = "origin", base = "main" } = options;
  const target = `${repository}#${base}`;
  if (options.policy && options.policy.target !== target) throw new Error(`The policy is for ${options.policy.target}, but this repository's target is ${target}.`);
  /** A run's work belongs to the target it started with. After a change of settings it stops here instead of going elsewhere. */
  const own = (run: Run) => {
    if (run.target !== target) throw new Error(`This run works on ${run.target ?? "no repository"}, but the settings are now for ${target}. Set them back to finish it, or stop it.`);
  };
  const folder = (run: Run) => join(options.worktrees, run.key);
  const space = (run: Run): Workspace => {
    own(run);
    return { repository: checkout, path: join(folder(run), "work"), branch: `workflow/${run.key}`, remote, base };
  };
  const kindOf = (run: Run, artifact: string) => planOf(run).definition.artifacts[artifact];
  /** The one commit an action works on. Its permission is asked for the same one, so a step that names two gets neither. */
  const commitOf = ({ run, step, revisions }: ActionInput) => {
    own(run);
    const [artifact, ...more] = step.uses.filter(name => kindOf(run, name) === commitKind);
    return artifact && !more.length ? { artifact, commit: revisions[artifact] } : undefined;
  };
  const needsCommit = (step: Step): Outcome => ({ type: "blocked", summary: `${step.name} needs exactly one ${commitKind} in its uses.` });

  const check: ActionHandler = {
    async run(input, ctx) {
      const work = commitOf(input);
      if (!work) return needsCommit(input.step);
      let job = ctx.jobId;
      try {
        if (!job) {
          const submit = (retry: boolean) => ci.submit({ repository, commit: work.commit, worktree: space(input.run).path, ...(retry ? { retry } : {}) });
          const stopped: Outcome = { type: "lost", summary: `Checking ${short(work.commit)} was cancelled.` };
          if (ctx.signal.aborted) return stopped;
          let submitted = await submit(input.assignment.attempt > 1);
          // Runs that check the same commit share a job, and one of them may have stopped it.
          if (submitted.state === "cancelled") {
            if (ctx.signal.aborted) return stopped;
            submitted = await submit(true);
          }
          job = submitted.id;
          await ctx.saveJobId(job);
        }
        return await judge(job, work.commit, ctx);
      } catch (error) {
        // A stop can come at any point after the job was submitted, also before its id is saved.
        if (ctx.signal.aborted && job) {
          await ci.cancel(job);
          return { type: "lost", summary: `Checking ${short(work.commit)} was cancelled.` };
        }
        // A worker that cannot be reached or cannot be believed says nothing about the commit.
        return { type: "returned", cause: "infrastructure", summary: `The CI worker could not check ${short(work.commit)}: ${error instanceof Error ? error.message : String(error)}` };
      }
    },
    // Submitting a commit again finds the same job, so there is nothing that could happen twice.
    confirm: async () => "not_started",
  };
  async function judge(job: string, commit: string, ctx: ActionContext): Promise<Outcome> {
    let status = await ci.status(job);
    while (status.state !== "finished" && status.state !== "cancelled") status = await ci.wait(job, { signal: ctx.signal });
    if (status.state === "cancelled") return { type: "returned", cause: "infrastructure", summary: `Checking ${short(commit)} was cancelled by someone else.` };
    const signed = await ci.receipt(job);
    if (!signed) throw new Error("it finished without a receipt.");
    const receipt = verifyReceipt(signed, options.trustedKeys);
    if (receipt.repository !== repository || receipt.commit !== commit) throw new Error(`The CI worker returned a receipt for ${receipt.repository} ${receipt.commit}.`);
    const data = { receipt: signed } as unknown as Json;
    const took = `${Math.max(1, Math.round((receipt.finishedAt - receipt.startedAt) / 1000))} s`;
    if (receipt.outcome === "passed") {
      const problem = receiptProblem(signed, { repository, commit, requiredChecks: options.requiredChecks, trustedKeys: options.trustedKeys });
      return problem ? { type: "returned", cause: "setup", summary: `CI ran, but ${problem}`, data } : { type: "done", summary: `CI passed ${short(commit)} in ${took}.`, data };
    }
    const labelled = receipt.stages.findLast(stage => stage.exitCode !== 0)?.cause === "dependencies";
    return { type: "returned", cause: receipt.outcome === "failed" && labelled ? "dependencies" : receipt.outcome,
      summary: `CI on ${short(commit)}: ${receipt.outcome} after ${took}.\n\n${receipt.evidence}`, data };
  }

  const landed = (commit: string): Outcome => ({ type: "done", summary: `Merged ${short(commit)} into ${base}. It is the exact commit that was checked.` });
  const land: ActionHandler = {
    async run(input) {
      const work = commitOf(input);
      if (!work) return needsCommit(input.step);
      const { commit, artifact } = work;
      // A merge that was cut off may have landed, and its pull request is closed by then.
      if (await isMerged(git, space(input.run), commit)) return landed(commit);
      for (const name of input.step.uses) if (kindOf(input.run, name) === pullRequestKind) {
        const problem = await outdated(input.run, input.revisions[name], commit);
        if (problem) return problem;
      }
      const target = space(input.run);
      const wrong = await wrongRemote(git, target, options.host ?? "github.com", repository);
      if (wrong) return { type: "blocked", summary: `${wrong} Nothing was merged.` };
      const result = await mergeExact(git, target, commit);
      if (result.type === "merged") return landed(commit);
      if (result.type === "refused") return { type: "blocked", summary: `${remote} did not accept ${short(commit)} on ${base}: ${result.reason}` };
      const updated = await updateFromBase(git, target);
      if ("commit" in updated) return { type: "moved", artifact, revision: updated.commit,
        summary: `${base} has moved to ${short(result.base)}. It is now in the branch, and the new commit ${short(updated.commit)} must be checked again.` };
      return { type: "returned", cause: "failed", summary: `${base} has moved and conflicts with this change in:\n${updated.conflicts.map(file => `- ${file}`).join("\n")}\n\nMerge ${remote}/${base} into the branch, resolve the conflicts and commit.` };
    },
    /** Also asked when a run is stopped during the merge, so that what landed is recorded as landed. */
    async confirm(input) {
      const work = commitOf(input);
      return work && await isMerged(git, space(input.run), work.commit) ? landed(work.commit) : "not_started";
    },
  };
  async function outdated(run: Run, revision: string, commit: string): Promise<Outcome | undefined> {
    const now = await options.pullRequest?.(space(run).branch);
    if (!now?.open) return { type: "blocked", summary: "The pull request is closed or missing." };
    if (now.head !== commit || revisionOf(now) !== revision) return { type: "blocked", summary: `${now.url} is now at ${short(now.head)}, which is not the commit that was checked (${short(commit)}).` };
  }
  const revisionOf = (request: PullRequest) => `${request.number}@${request.head}`;

  return {
    target,
    actions: { [qualify]: check, [merge]: land },
    policy(action, input) {
      // Checking changes nothing, so it needs no permission. Everything else does.
      if (action === qualify) return null;
      const artifact = commitOf(input)?.artifact ?? commitKind;
      return { policy: options.policy, artifact, verify: (evidence, commit) => receiptProblem((evidence.data as { receipt?: unknown } | undefined)?.receipt,
        { repository, commit, requiredChecks: options.requiredChecks, trustedKeys: options.trustedKeys }) };
    },
    async prepareAgent({ run, assignment, step }) {
      if (planOf(run).definition.workspace !== "git") return;
      const at = space(run);
      await openWorkspace(git, at);
      if (!step.checks || kindOf(run, step.checks) !== commitKind) return { cwd: at.path };
      const commit = assignment.inputs[step.checks];
      const path = join(folder(run), `check-${step.name}-${short(commit)}`);
      await openCheckout(git, checkout, path, commit);
      return { cwd: path };
    },
    async handOver({ run, artifact }) {
      const at = space(run);
      const kind = kindOf(run, artifact);
      const work = await handOver(git, at);
      if ("problem" in work) return { problem: `${work.problem} Commit what belongs to the change and remove the rest.` };
      if (kind === commitKind) return { revision: work.commit };
      const request = await options.pullRequest?.(at.branch);
      if (!request?.open) return { problem: `There is no open pull request for ${at.branch}.` };
      if (request.head !== work.commit) return { problem: `${request.url} is at ${request.head}, but the branch is at ${work.commit}. Push the branch.` };
      return { revision: revisionOf(request) };
    },
    async release(run) {
      if (planOf(run).definition.workspace !== "git") return;
      // Trying again cannot help, and the run must be able to end.
      if (run.target !== target) return { report: `The branch workflow/${run.key} and its worktree were left as they are, because this run belongs to ${run.target ?? "no repository"} and the settings are now for ${target}.` };
      const at = space(run);
      for (const path of await foldersUnder(git, checkout, folder(run))) if (path !== at.path) await closeCheckout(git, checkout, path);
      const released = await releaseWorkspace(git, at);
      const notes = released.removed ? released.branch === "kept" ? [`The branch ${at.branch} was kept, because it is not merged.`] : [] : [released.reason];
      if (released.removed && released.branch === "deleted") {
        const synced = await syncCheckout(git, at);
        if (!synced.synced) notes.push(`Not updated: ${synced.reason}`);
      }
      return notes.length ? { report: notes.join("\n") } : undefined;
    },
  };
}
