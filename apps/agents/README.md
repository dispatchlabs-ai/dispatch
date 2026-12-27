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

You need Node 24.22.1 or newer, Git 2.38 or newer, and GitHub CLI 2.108 or newer, signed in. The agents use your shell and your GitHub sign-in, and **the workflow merges to `main` without asking**. If you want to look first, say so in your request.

```sh
npm ci
npm run build
cd apps/agents
npx dispatch login openai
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

`npm test` starts the real host with these definitions and host settings, and asks the lead for a change through the ordinary client. Only the models and GitHub are replaced. [Pi's fake provider](https://github.com/earendil-works/pi/blob/main/packages/ai/README.md#faux-provider-for-tests) gives each agent the answers saved in `test/sessions/`, in order, and a small stand-in plays GitHub. The host, Git and every command the agents run are real. A run needs no account and works in a temporary folder. The tests check that:

- a rejected commit is fixed, reviewed again and merged
- a commit pushed after the review isn't merged until it has been reviewed too
- each step is told what the step before it reported
- each agent asks its model exactly as often as in the recording

They can't tell you whether the instructions work on a real model. Only a real change can.

### Record a session

When the workflow or the instructions change what the agents should do, record it again:

```sh
npm run record coding                  # the real models do the same request
npm run record coding SESSION.sqlite   # or take a session you already have
```

A saved session holds every answer the models gave, so it's all the tests need. Their thinking is left out. Because the commands run again in each test, the session has to come from the tests' own small repository, with one request and one workflow that finished. The command plays the recording back once, and keeps the old one if it doesn't go the same way.

Then run the tests. A model can take another route than a test is about, such as passing the first review, and a test's expectations may need to follow what the new recording did.

A recording is a list of commands that run on your computer, with your account. Read one from someone else before you play it, and your own before you commit it: this repository is public.

The current recordings hold scripted answers. No real model has been recorded yet.

Before a release, [`scripts/check-agents.mjs`](../../scripts/README.md#prepare-and-qualify) runs the same tests outside this checkout against the packed archives.

## Limits

- The merger's tool merges the commit the model names. The merger is told to name the reviewed one, and GitHub refuses if the branch has moved since, but no code compares the two.
- `workflows/coding.yaml` is a copy of the one in `@dispatch/roles`, because Dispatch reads workflows only from the application. A test fails if they differ.
- Pull requests have no explainer video. The PR maker needs a video skill, and this repository doesn't have one.
- There is no debugging workflow yet. Dispatch has no deployment for its last step.
