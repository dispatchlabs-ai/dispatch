# Working on Dispatch

- The Dispatch checkout is the Git repository that contains your working directory. Make worktrees from it. Leave its own branch and files alone, because someone may be using them.
- `scripts/check` installs the locked tools, builds, type-checks and runs every test. Without Nix, use Node 24.22.1 or newer and run `npm ci`, `npm run check` and `npm test`.
- Do only your own step. The coding workflow ends at the merge. It doesn't publish releases or change installed applications, whatever the repository's guidance says about finishing a release.
