# The agents that work on Dispatch

This application runs on the Dispatch in this checkout and changes Dispatch itself. Ask the lead for a change. Five other agents check the tests, write the code, review it, open the pull request and merge it.

| Step | Agent | Result |
| --- | --- | --- |
| `level-set` | `test-lead` | Tests that prove the affected use cases |
| `code` | `coder` | A commit |
| `review` | `code-reviewer` | A pass for that exact commit, or findings that go back to `code` |
| `pr` | `pr-maker` | A pull request |
| `merge` | `merger` | The reviewed commit on `main` |

It exists so that whoever changes Dispatch is also its first user. It uses the same packages, commands and files as any other application. If something here is awkward to set up, fix it in Dispatch rather than here.

The app isn't published. The reusable roles and the workflow come from [`@dispatch/roles`](https://github.com/dispatchlabs-ai/dispatch-roles/blob/main/docs/coding-team.md). The files here add models, Dispatch's own rules and the one repository the merger may use.

## Run it

You need Node 24.22.1 or newer, Git, and GitHub CLI 2.108 or newer, signed in. The agents use your shell and your GitHub sign-in, and **the workflow merges to `main` without asking**. If you want to look first, say so in your request.

```sh
npm ci
npm run build
cd apps/agents
npx dispatch login openai
npx dispatch login google --api-key
npm start
```

In a second terminal, in the same directory:

```sh
npm run chat
```

Then ask for a change, for example `Update cron-parser in Runner to 5.10.1`. Each step posts its result in the conversation. A run that needs you pauses and says why. Reply there to continue it.

To use an inference gateway instead, put its [`gateway` settings](https://github.com/dispatchlabs-ai/dispatch-roles/blob/main/docs/coding-team.md#set-it-up) in `host.local.json`, which Git ignores. Then add `-- --config host.local.json` to both npm commands.

After you edit an agent, restart the host. To try an unreleased change to the roles, run `npm pack` in that repository, then `npm install --no-save --workspace @dispatch/agents ARCHIVE` at the root of this one.

## Tests

`npm test` starts the real host with these definitions and host settings, and asks the lead for a change through the ordinary client. Git, the shell commands and the host are real. The models are scripted and GitHub is a small stand-in, so a run needs no account and touches nothing outside its temporary folder. It checks that:

- a rejected commit is fixed, reviewed again and merged
- a commit pushed after the review isn't merged until it has been reviewed too

It can't tell you whether the instructions work on a real model. Only a real change can.

Before a release, [`scripts/check-agents.mjs`](../../scripts/README.md#prepare-and-qualify) runs the same tests outside this checkout against the packed archives.

## Limits

- The merger's tool merges the commit the model names. The merger is told to name the reviewed one, and GitHub refuses if the branch has moved since, but no code compares the two.
- `workflows/coding.yaml` is a copy of the one in `@dispatch/roles`, because Dispatch reads workflows only from the application. A test fails if they differ.
- Pull requests have no explainer video. The PR maker needs a video skill, and this repository doesn't have one.
- There is no debugging workflow yet. Dispatch has no deployment for its last step.
