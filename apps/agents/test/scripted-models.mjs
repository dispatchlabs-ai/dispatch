// Stands in for the model providers. Each answer depends only on the conversation the model is shown,
// and the shell commands, commits and pull requests it asks for are real.
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

const repository = "dispatchlabs-ai/dispatch";
const branch = "greeting";
const worktree = `../worktrees/${branch}`;
const bash = command => ["bash", { command: `set -e\n${command}`, timeout: 30 }];
const finish = (result, summary, version) => ["finish_step", { result, summary, ...(version ? { version } : {}) }];
const commitIn = text => /\b[0-9a-f]{40}\b/.exec(text)[0];
const reviewed = ask => /Version of the work: ([0-9a-f]{40})/.exec(ask)[1];
const writeGreeting = (words, message) => bash(`cd ${worktree}
printf '%s\\n' 'echo "Hello, ${words}!"' > greet.sh
sh check.sh
git commit -qam "${message}"
git rev-parse HEAD`);

/** `ask` is the latest message to the agent. `results` are its tools' answers since then. */
const team = {
  lead: ({ ask, results }) => results.length ? "On it." : ["start_workflow", { workflow: "coding", request: ask }],
  "test-lead": ({ results: [output] }) => output
    ? finish("done", `check.sh proves the greeting. Worktree ${worktree}, branch ${branch}.`, commitIn(output))
    : bash(`git fetch -q origin\ngit worktree add -q -b ${branch} ${worktree} origin/main\ncd ${worktree}\nsh check.sh\ngit rev-parse HEAD`),
  coder: ({ ask, results: [output] }) => {
    if (output) return finish("done", "greet.sh greets the name it is given.", commitIn(output));
    if (ask.includes("nobody reviewed")) return bash(`cd ${worktree}\ngit fetch -q origin\ngit merge -q --ff-only origin/${branch}\ngit rev-parse HEAD`);
    // The first attempt forgets that the name can be missing.
    return ask.includes("asked for changes") ? writeGreeting("${1:-world}", "Greet the world without a name") : writeGreeting("$1", "Greet people by name");
  },
  "code-reviewer": ({ ask, results: [output] }) => {
    if (!output) return bash(`git worktree add -q --detach ../review ${reviewed(ask)}\ncd ../review\ngit rev-parse HEAD\nsh check.sh\nsh greet.sh Ana\nsh greet.sh\ncd - > /dev/null\ngit worktree remove ../review`);
    return output.includes("Hello, Ana!") && output.includes("Hello, world!") ? finish("done", `Both greetings are right at ${commitIn(output)}.`, commitIn(output))
      : finish("changes", "greet.sh:1 greets nobody when it is run without a name.");
  },
  "pr-maker": ({ ask, results: [output] }) => output ? finish("done", `Opened ${/https:\S+/.exec(output)[0]}`)
    : bash(`git push -q origin ${reviewed(ask)}:refs/heads/${branch}
gh pr create --repo ${repository} --base main --head ${branch} --title "Greet people by name" --body "Say hello to one person." || gh pr view ${branch} --repo ${repository} --json url`),
  merger: ({ ask, results }) => {
    const pull = { repository, pullNumber: Number(/\/pull\/(\d+)/.exec(ask)[1]) };
    if (!results.length) return ["read_pull_request", pull];
    // Merges what was reviewed without comparing it to the branch, so only the tool and GitHub can catch a difference.
    if (results.length === 1) return ["merge_pull_request", { ...pull, sha: reviewed(ask) }];
    return results[1].includes('"state":"MERGED"') ? finish("done", "Merged.", reviewed(ask)) : finish("changes", "The branch has a commit nobody reviewed.");
  },
};

const text = ({ content }) => typeof content === "string" ? content : content.filter(part => part.type === "text").map(part => part.text).join("\n");

export function scriptedModels(models) {
  const faux = fauxProvider({ models: models.map(id => ({ id, reasoning: true })) });
  const answer = ({ messages }) => {
    faux.appendResponses([answer]);
    const prompt = JSON.stringify(messages.filter(message => message.role === "system"));
    const role = /# Role instructions from agents\/([a-z-]+)\/agent\.md/.exec(prompt)[1];
    const last = messages.findLastIndex(message => message.role === "user");
    const reply = team[role]({ ask: text(messages[last]), results: messages.slice(last).filter(message => message.role === "toolResult").map(text) });
    return typeof reply === "string" ? fauxAssistantMessage(reply) : fauxAssistantMessage(fauxToolCall(...reply), { stopReason: "toolUse" });
  };
  faux.setResponses([answer]);
  return faux.provider;
}
