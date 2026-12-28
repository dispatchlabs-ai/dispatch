/** Runs git with these arguments in a folder and returns how it ended. The host supplies it, so this works wherever the host's work runs. */
export type Git = (cwd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
/** A run's own worktree on its own branch. `repository` is the checkout it was made from. */
export type Workspace = { repository: string; path: string; branch: string; remote: string; base: string };

export type Handover = { commit: string } | { problem: string };
export type MergeResult =
  | { type: "merged"; commit: string }
  /** The target has commits this one does not contain, so what would land is not what was checked. */
  | { type: "behind"; base: string }
  | { type: "refused"; reason: string };
export type Release = { removed: true; branch: "kept" | "deleted" } | { removed: false; reason: string };

const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export class GitError extends Error { override name = "GitError"; }

async function text(git: Git, cwd: string, ...args: string[]): Promise<string> {
  const { code, stdout, stderr } = await git(cwd, args);
  if (code !== 0) throw new GitError(`git ${args[0]} failed: ${stderr.trim() || `exit ${code}`}`);
  return stdout.trim();
}
/** Git answers these questions with 0 or 1. Anything else is a failure to answer, not a no. */
async function yes(git: Git, cwd: string, ...args: string[]): Promise<boolean> {
  const { code, stderr } = await git(cwd, args);
  if (code > 1) throw new GitError(`git ${args[0]} failed: ${stderr.trim() || `exit ${code}`}`);
  return code === 0;
}
const contains = (git: Git, cwd: string, commit: string, ancestor: string) => yes(git, cwd, "merge-base", "--is-ancestor", ancestor, commit);
const tracking = ({ remote, base }: Workspace) => `refs/remotes/${remote}/${base}`;
async function fetchBase(git: Git, cwd: string, space: Workspace): Promise<string> {
  await text(git, cwd, "fetch", "--quiet", space.remote, `+refs/heads/${space.base}:${tracking(space)}`);
  return text(git, cwd, "rev-parse", "--verify", `${tracking(space)}^{commit}`);
}
const worktrees = async (git: Git, repository: string) => (await text(git, repository, "worktree", "list", "--porcelain")).split("\n\n")
  .map(entry => Object.fromEntries(entry.split("\n").map(line => { const at = line.indexOf(" "); return at < 0 ? [line, ""] : [line.slice(0, at), line.slice(at + 1)]; })) as Record<string, string>);

/** Make the run's worktree from the newest base. Calling it again after a crash finds the same one, with its work. */
export async function openWorkspace(git: Git, space: Workspace): Promise<{ commit: string }> {
  const found = (await worktrees(git, space.repository)).find(item => item.worktree === space.path);
  if (found) {
    if (found.branch !== `refs/heads/${space.branch}`) throw new GitError(`${space.path} is a worktree for something else.`);
    return { commit: found.HEAD };
  }
  const base = await fetchBase(git, space.repository, space);
  const branch = await yes(git, space.repository, "show-ref", "--verify", "--quiet", `refs/heads/${space.branch}`);
  await text(git, space.repository, "worktree", "add", "--quiet", ...(branch ? [space.path, space.branch] : ["--no-track", "-b", space.branch, space.path, base]));
  return { commit: await text(git, space.path, "rev-parse", "HEAD") };
}

/** Give a reviewer the exact commit in a folder of its own, with nothing left from an earlier review of it. */
export async function openCheckout(git: Git, repository: string, path: string, commit: string): Promise<void> {
  if (!sha.test(commit)) throw new GitError("A checkout needs a full commit.");
  const found = (await worktrees(git, repository)).find(item => item.worktree === path);
  if (found && found.HEAD !== commit) throw new GitError(`${path} holds another commit.`);
  if (found) await closeCheckout(git, repository, path);
  await text(git, repository, "worktree", "add", "--quiet", "--detach", path, commit);
}
/** Remove a review folder and whatever is in it. Everything that worked there must have ended: the folder belongs to one run. */
export async function closeCheckout(git: Git, repository: string, path: string): Promise<void> {
  const found = (await worktrees(git, repository)).find(item => item.worktree === path);
  if (!found) return;
  if (found.branch) throw new GitError(`${path} is on a branch, so it may hold someone's work.`);
  // A reviewer's scratch changes are not work anyone hands over.
  await text(git, repository, "worktree", "remove", "--force", path);
}

/** Why the folder holds something its branch does not, or nothing. */
async function unsaved(git: Git, space: Workspace): Promise<string | undefined> {
  const status = await text(git, space.path, "status", "--porcelain", "--untracked-files=all");
  if (status) return `uncommitted changes:\n${status.split("\n").slice(0, 20).join("\n")}`;
  // A rebase, a bisect or a checkout of some commit leaves the branch, so what is there may be on no branch at all.
  const at = await git(space.path, ["symbolic-ref", "--quiet", "HEAD"]);
  if (at.stdout.trim() !== `refs/heads/${space.branch}`) return `left the branch ${space.branch}`;
  for (const name of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"])
    if (await yes(git, space.path, "rev-parse", "--verify", "--quiet", name)) return `an unfinished ${name}`;
}

/** Read the commit a step hands over, from Git and not from what the agent says. */
export async function handOver(git: Git, space: Workspace): Promise<Handover> {
  const problem = await unsaved(git, space);
  return problem ? { problem: `The worktree has ${problem}` } : { commit: await text(git, space.path, "rev-parse", "HEAD") };
}

/** Bring the newest base into the branch. The result is a new commit that nobody has checked yet. */
export async function updateFromBase(git: Git, space: Workspace): Promise<{ commit: string } | { conflicts: string[] }> {
  const problem = await unsaved(git, space);
  if (problem) throw new GitError(`The worktree has ${problem}`);
  const base = await fetchBase(git, space.path, space);
  const merged = await git(space.path, ["merge", "--quiet", "--no-edit", base]);
  if (merged.code === 0) return { commit: await text(git, space.path, "rev-parse", "HEAD") };
  const conflicts = (await text(git, space.path, "diff", "--name-only", "--diff-filter=U")).split("\n").filter(Boolean);
  await text(git, space.path, "merge", "--abort");
  if (!conflicts.length) throw new GitError(`git merge failed: ${merged.stderr.trim()}`);
  return { conflicts };
}

/**
 * Put exactly this commit on the target.
 *
 * It is a plain push that may only move the target forward. The remote itself refuses it when anyone else has
 * moved the target in between, so no lock is shared between hosts and what lands is the commit that was checked.
 */
export async function mergeExact(git: Git, space: Workspace, commit: string): Promise<MergeResult> {
  if (!sha.test(commit)) throw new GitError("A merge needs a full commit.");
  const cwd = space.repository;
  const base = await fetchBase(git, cwd, space);
  // Also how a merge that was cut off is found again.
  if (await contains(git, cwd, base, commit)) return { type: "merged", commit };
  if (!await contains(git, cwd, commit, base)) return { type: "behind", base };
  const pushed = await git(cwd, ["push", "--quiet", space.remote, `${commit}:refs/heads/${space.base}`]);
  const now = await fetchBase(git, cwd, space);
  if (await contains(git, cwd, now, commit)) return { type: "merged", commit };
  if (now !== base) return { type: "behind", base: now };
  return { type: "refused", reason: pushed.stderr.trim() || "The remote did not take the commit." };
}

/**
 * Why a push to this remote would not reach exactly `owner/name` on this host, or nothing. Settings name the
 * repository, but only Git's own configuration says where a push goes, and it may name several places.
 * A repository on this computer has no such name, so it is taken as it is.
 */
export async function wrongRemote(git: Git, space: Workspace, host: string, repository: string): Promise<string | undefined> {
  const urls = (await text(git, space.repository, "remote", "get-url", "--push", "--all", space.remote)).split("\n");
  if (urls.length !== 1) return `${space.remote} pushes to ${urls.length} places: ${urls.join(", ")}.`;
  const [url] = urls;
  if (url.startsWith("/") || url.startsWith("file:")) return;
  const parts = /^(?:[a-z][a-z+]*:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/|(?:[^@/]+@)?([^/:]+):)(.+?)(?:\.git)?\/?$/i.exec(url);
  const at = parts && `${parts[1] ?? parts[2]}/${parts[3]}`;
  if (at?.toLowerCase() !== `${host}/${repository}`.toLowerCase()) return `${space.remote} pushes to ${url}, which is not ${repository} on ${host}.`;
}

/** Whether this exact commit is on the target now, however it got there. */
export async function isMerged(git: Git, space: Workspace, commit: string): Promise<boolean> {
  return contains(git, space.repository, await fetchBase(git, space.repository, space), commit);
}

/** Clean up after a run, whatever way it ended. Anything not saved in a branch stays where it is. */
export async function releaseWorkspace(git: Git, space: Workspace): Promise<Release> {
  const { repository, path, branch } = space;
  if ((await worktrees(git, repository)).some(item => item.worktree === path)) {
    const reason = await unsaved(git, space);
    if (reason) return { removed: false, reason: `${path} was kept. It has ${reason}.` };
    // Without --force, so Git refuses too if a file appeared since.
    const removed = await git(repository, ["worktree", "remove", path]);
    if (removed.code !== 0) return { removed: false, reason: `${path} was kept. ${removed.stderr.trim()}` };
  }
  const tip = await git(repository, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (tip.code !== 0) return { removed: true, branch: "deleted" };
  const commit = tip.stdout.trim();
  if (!await contains(git, repository, tracking(space), commit)) return { removed: true, branch: "kept" };
  // Only if the branch is still where it was read.
  await text(git, repository, "update-ref", "-d", `refs/heads/${branch}`, commit);
  return { removed: true, branch: "deleted" };
}

/** Move the person's own checkout to the merged base, only when nothing of theirs is in the way. */
export async function syncCheckout(git: Git, space: Workspace): Promise<{ synced: true } | { synced: false; reason: string }> {
  const cwd = space.repository;
  const branch = await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (branch.stdout.trim() !== space.base) return { synced: false, reason: `${cwd} is not on ${space.base}.` };
  if (await text(git, cwd, "status", "--porcelain")) return { synced: false, reason: `${cwd} has local changes.` };
  await fetchBase(git, cwd, space);
  const moved = await git(cwd, ["merge", "--quiet", "--ff-only", tracking(space)]);
  return moved.code === 0 ? { synced: true } : { synced: false, reason: `${cwd} has commits that ${space.remote} does not.` };
}

/** Worktrees of this repository inside a folder. */
export const foldersUnder = async (git: Git, repository: string, folder: string): Promise<string[]> =>
  (await worktrees(git, repository)).map(item => item.worktree).filter(path => path?.startsWith(`${folder}/`));
