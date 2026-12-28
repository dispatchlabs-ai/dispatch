# Dispatch CI

Durable local CI worker that checks one exact Git commit inside a bubblewrap
sandbox and writes an Ed25519-signed evidence receipt per attempt.

Each `(worker, repository, commit, contract)` tuple produces one deterministic
job ID. Every attempt's signed receipt and raw log are kept without overwriting
previous attempts or other commits. The runner executes in a separate detached
process under an exclusive process-bound lock, so submitter crashes do not
interrupt running checks and runner crashes recover automatically up to
`maxAttempts`.

## Prerequisites

- Linux with `bwrap` (bubblewrap) and `git` (for sandboxed execution)
- Node.js `>= 24.22.1`
- Optional: `systemd-run --user --collect` for cgroup CPU/memory limits on detached runners (falls back to detached `spawn`)

## First result

Generate a worker key pair, write a minimal config, and check a local commit:

```sh
# 1. Create a worker signing key (writes 0600 private key, prints keyId + publicKeyPem)
dispatch-ci keygen --out ./ci-state/worker.key

# 2. Create config.json
cat > ./config.json <<'EOF'
{
  "worker": "local-worker-1",
  "state": "./ci-state",
  "keyFile": "./ci-state/worker.key",
  "repositories": [
    { "name": "example/repo", "check": "./scripts/check" }
  ],
  "tools": {},
  "timeoutMs": 600000,
  "maxAttempts": 2
}
EOF

# 3. Submit an exact commit from a local worktree and wait for the signed receipt
JOB=$(dispatch-ci submit --config ./config.json \
  --repository example/repo \
  --commit "$(git -C /path/to/repo rev-parse HEAD)" \
  --worktree /path/to/repo | node -e 'const d = JSON.parse(require("node:fs").readFileSync(0,"utf8")); console.log(d.id);')

dispatch-ci wait --config ./config.json "$JOB"
dispatch-ci receipt --config ./config.json "$JOB"
```

## Use it with your AI agent

> Use `@dispatch/ci` (`dispatch-ci`) to submit the current commit of `example/repo`
> against `config.json`, wait for completion, fetch the signed receipt with
> `dispatch-ci receipt`, and verify it using `verifyReceipt` from `@dispatch/ci/receipt`.
> Follow the commands and failure semantics in `packages/ci/README.md`.

## Verifying receipts

The `@dispatch/ci/receipt` export uses only `node:crypto` and performs no filesystem
or process I/O:

```ts
import { verifyReceipt } from "@dispatch/ci/receipt";

const receipt = verifyReceipt(signedReceipt, {
  "local-worker-1": [workerPublicKeyPem],
});
```

`verifyReceipt` verifies the Ed25519 signature over the exact received payload
bytes before parsing JSON, checks that the signing key is trusted for the worker
named in the receipt, and strictly validates every field.

## Outcomes and retry rules

- `passed`: every configured check command exited `0`; `evidence` is `""`. Final.
- `failed`: a check command ran inside the sandbox and exited nonzero; `evidence`
  names the command, exit code, optional reported cause, and trailing log. Final.
- `setup`: a configured check command is missing or is not a regular file (for
  example, a symlink). Final.
- `timeout`: the job deadline expired and the sandbox process tree was killed.
  Retried only when resubmitted with `--retry` / `{ retry: true }`.
- `infrastructure`: the worker could not run the check (unpack failure, sandbox
  start failure, or runner death reaching `maxAttempts`). Retried only when
  resubmitted with `--retry` / `{ retry: true }`.

A check script may optionally label a failure cause by appending JSON lines such
as `{"cause":"dependencies"}` to the file named by `$DISPATCH_CI_REPORT`. The
worker records the last valid `cause` on the failing stage and never guesses
causes from log text.

## Programmatic client

```ts
import { createCliCiClient } from "@dispatch/ci/client";
import { localCommand } from "@dispatch/ci/command";

const client = createCliCiClient({
  configPath: "./config.json",
  command: localCommand(),
});
const job = await client.submit({
  repository: "example/repo",
  commit,
  worktree: "/path/to/repo",
});
// Safe to reattach from a fresh process using job.id:
const finished = await client.wait(job.id);
```

When `dispatch-ci` is already on `PATH` (or inside bundled environments that
forbid `import.meta`), omit `command` to use `["dispatch-ci"]`, or pass an
explicit `command: [...]`.

## Development

```sh
npm run build --workspace @dispatch/ci
npm run typecheck --workspace @dispatch/ci
npm test --workspace @dispatch/ci
```

## Package distribution

This package is a source workspace in the Dispatch monorepo and has not yet been
published to a public registry.
