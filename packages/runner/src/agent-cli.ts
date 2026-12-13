#!/usr/bin/env node
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { catalog, loadAgent } from "./definition.js";
import { connectInTerminal } from "./service-terminal.js";
import { terminalError, terminalText } from "./terminal-output.js";
import type { ClientConnection } from "./client.js";
import { localHostConfig } from "./local-host.js";
import { localHostPaths, readHostConfig, readClientConnection, projectHostConfig, readProjectHostConfig } from "./host-config.js";

const usage = `dispatch serve [--root DIRECTORY] [--state DIRECTORY] [--socket SOCKET] [--demo]
dispatch serve --config HOST.json
dispatch review --agent NAME --submission ID [--config HOST.json] [--prepare | --actions]
dispatch chat [--root DIRECTORY] [--state DIRECTORY] [--agent NAME] [--session KEY] [--prompt TEXT] [--history]
dispatch preview --agent NAME [--root DIRECTORY | --config HOST.json] [--no-web | --port PORT]
dispatch chat --preview NAME [--as USER] [--session KEY] [--prompt TEXT] [--history]
dispatch replay (--db FILE | --postgres-url URL --store STORE_ID [--pg-ca FILE]) --list [--conversation ID] [--json]
dispatch replay --agent NAME [--db FILE | --postgres-url URL --store STORE_ID [--pg-ca FILE]] [--at-entry ID | --replay-entry ID] [--prompt TEXT] [--spy-writes] [--spy-tool PATTERN] [--spy-module FILE] [--stub-missing-mcp] [--workspace DIR] [--remap-cwd PREFIX] [--keep-db FILE] [--json]
dispatch skills list|install|status [--global | --dir PATH] [--skill NAME] [--json]
dispatch catalog [--root DIRECTORY]
dispatch environment describe|build|setup|status|start|stop --agent NAME [--config HOST.json]
dispatch environment setup --agent NAME [--space CUA_ID] [--identity ACCOUNT] [--vault-server HTTPS_ORIGIN] [--rebuild]
dispatch login PROVIDER [--api-key] [--no-browser]
dispatch logout PROVIDER
dispatch auth
dispatch providers list [--config HOST.json] [--json]
dispatch providers add [PROVIDER] [--api-key] [--no-browser] [--agent NAME]
dispatch providers add --module ./provider.ts [--export FACTORY] [--base-url URL]
dispatch models list [--provider ID] [--json]
dispatch models use [--agent NAME] [--provider ID] [--model ID]

Create agent.md with YAML frontmatter and instructions:
---
description: A helpful assistant
model: { provider: openai, id: gpt-6.1-sol }
---
Answer clearly.

Run dispatch providers add to connect a provider, then dispatch serve.
Provider setup saves host.json; serve and chat read it automatically.
API keys in the host environment also work (OPENAI_API_KEY, ANTHROPIC_API_KEY).
Use --demo for synthetic replies without credentials. State is saved in .state/;
add that directory to .gitignore. In another terminal here, run dispatch chat.
Node 24.22.1 or newer is required. Nix is optional.

Advanced clients:
dispatch-agent --root DEFINITIONS catalog
dispatch-agent --socket SOCKET run [--agent AGENT] [--session KEY] [--request-id ID] [--prompt TEXT]
dispatch-agent --config CLIENT.json run [--agent AGENT] [--session KEY] [--history]
dispatch-agent watch --config HOST.json [--session KEY] [--json]

Start the owner explicitly with dispatch serve, dispatch-service HOST.json serve, or run() in your application.
Clients never start, replace or upgrade an owner. Disconnect leaves its work running.`;

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    root: { type: "string" }, state: { type: "string" }, config: { type: "string" }, socket: { type: "string" }, demo: { type: "boolean" },
    agent: { type: "string" }, port: { type: "string" }, session: { type: "string" }, prompt: { type: "string" },
    preview: { type: "string" }, as: { type: "string" }, "no-web": { type: "boolean" },
    "request-id": { type: "string" }, history: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean" },
    submission: { type: "string" }, prepare: { type: "boolean" }, actions: { type: "boolean" },
    "api-key": { type: "boolean" }, "no-browser": { type: "boolean" },
    provider: { type: "string" }, model: { type: "string" }, module: { type: "string" }, export: { type: "string" }, "base-url": { type: "string" },
    space: { type: "string" }, identity: { type: "string" }, "vault-server": { type: "string" }, rebuild: { type: "boolean" },
    db: { type: "string" }, "postgres-url": { type: "string" }, store: { type: "string" }, "pg-ca": { type: "string" },
    list: { type: "boolean" }, conversation: { type: "string" }, "at-entry": { type: "string" }, "replay-entry": { type: "string" },
    workspace: { type: "string" }, "remap-cwd": { type: "string", multiple: true },
    "spy-writes": { type: "boolean" }, "spy-tool": { type: "string", multiple: true }, "spy-module": { type: "string" },
    "stub-missing-mcp": { type: "boolean" }, "keep-db": { type: "string" },
    global: { type: "boolean" }, dir: { type: "string" }, skill: { type: "string" },
  } });
  if ((values.port || values["no-web"]) && positionals[0] !== "preview") throw new Error("--port and --no-web are preview host options.");
  if (values.preview && (positionals[0] !== "chat" || values.socket || values.state || (values.agent && values.agent !== values.preview)))
    throw new Error("Use dispatch chat --preview NAME to connect to that agent's preview.");
  if (values.as && !values.preview) throw new Error("--as selects a person when connecting with chat --preview NAME.");
  if (values.demo && !["serve", "replay"].includes(positionals[0])) throw new Error("--demo is a host or replay option: use dispatch serve --demo or dispatch replay --demo.");
  if ((values.space || values.identity || values["vault-server"] || values.rebuild) && positionals[0] !== "environment")
    throw new Error("Environment settings belong to dispatch environment setup.");
  if ((values["api-key"] || values["no-browser"]) && !["login", "providers"].includes(positionals[0])) throw new Error("--api-key and --no-browser are sign-in options.");
  if ((values.prepare || values.actions) && positionals[0] !== "review") throw new Error("--prepare and --actions apply to dispatch review.");
  if ((values.db || values["postgres-url"] || values.store || values["pg-ca"] || values.list || values.conversation || values["at-entry"] || values["replay-entry"]
    || values.workspace || values["remap-cwd"]?.length || values["spy-writes"] || values["spy-tool"]?.length || values["spy-module"] || values["stub-missing-mcp"] || values["keep-db"])
    && positionals[0] !== "replay") throw new Error("Replay options belong to dispatch replay.");
  if ((values.global || values.dir || values.skill) && positionals[0] !== "skills") throw new Error("--global, --dir and --skill apply to dispatch skills.");
  if (values.help) console.log(usage);
  else if ((positionals[0] === "login" || positionals[0] === "logout") && positionals.length === 2) {
    const { loginCommand, logoutCommand } = await import("./login-cli.js");
    if (positionals[0] === "login") await loginCommand(positionals[1], { apiKey: values["api-key"], noBrowser: values["no-browser"] });
    else await logoutCommand(positionals[1]);
  }
  else if (positionals[0] === "providers" && ["list", "add"].includes(positionals[1]) && positionals.length <= 3) {
    const { providerCommand } = await import("./provider-cli.js");
    await providerCommand(positionals[1] as "list" | "add", positionals[2], { ...values, apiKey: values["api-key"], noBrowser: values["no-browser"], baseUrl: values["base-url"] });
  }
  else if (positionals[0] === "models" && ["list", "use"].includes(positionals[1]) && positionals.length === 2) {
    const { modelCommand } = await import("./provider-cli.js");
    await modelCommand(positionals[1] as "list" | "use", values);
  }
  else if (positionals[0] === "skills" && ["list", "install", "status"].includes(positionals[1]) && positionals.length === 2) {
    const { skillsCommand } = await import("./skills-cli.js");
    await skillsCommand(positionals[1] as "list" | "install" | "status", {
      global: values.global, dir: values.dir, root: values.root, skill: values.skill, json: values.json,
    });
  }
  else if (positionals[0] === "environment" && positionals.length === 2) {
    if (!values.agent) throw new Error("Select --agent NAME for this environment operation.");
    const config = values.config ? await readHostConfig(values.config)
      : await readProjectHostConfig(values) ?? await localHostPaths(values);
    const { environmentOperation } = await import("./environments.js");
    const agent = await loadAgent(config.root, values.agent);
    console.log(JSON.stringify(await environmentOperation(agent, config.stateRoot, positionals[1], {
      space: values.space, identity: values.identity, vaultServer: values["vault-server"], rebuild: values.rebuild,
    }), null, 2));
  }
  else if (positionals.length !== 1) throw new Error(usage);
  else if (positionals[0] === "review") {
    const submission = Number(values.submission);
    if (!values.agent || !Number.isSafeInteger(submission) || submission < 1) throw new Error("Use dispatch review --agent NAME --submission ID.");
    const config = values.config ? await readHostConfig(values.config) : await localHostConfig(values);
    const { reviewCommand } = await import("./review-cli.js");
    if (values.prepare && values.actions) throw new Error("Choose --prepare or --actions.");
    await reviewCommand(config, values.agent, submission, values.prepare ? "prepare" : values.actions ? "publish" : undefined);
  }
  else if (positionals[0] === "preview") {
    if (!values.agent) throw new Error("Select --agent NAME to preview.");
    if (values.state || values.socket || (values.config && values.root)) throw new Error("Preview uses private state. Select --root or --config.");
    const { previewCommand } = await import("./preview.js");
    await previewCommand(values.agent, { ...values, noWeb: values["no-web"] });
  }
  else if (positionals[0] === "replay") {
    const { replayCommand } = await import("./replay-cli.js");
    await replayCommand({
      agent: values.agent,
      db: values.db,
      postgresUrl: values["postgres-url"],
      store: values.store,
      pgCa: values["pg-ca"],
      list: values.list,
      conversation: values.conversation,
      atEntry: values["at-entry"],
      replayEntry: values["replay-entry"],
      prompt: values.prompt,
      root: values.root,
      config: values.config,
      workspace: values.workspace,
      remapCwd: values["remap-cwd"],
      spyWrites: values["spy-writes"],
      spyTool: values["spy-tool"],
      spyModule: values["spy-module"],
      stubMissingMcp: values["stub-missing-mcp"],
      keepDb: values["keep-db"],
      demo: values.demo,
      json: values.json,
    });
  }
  else if (positionals[0] === "auth") {
    const { authStatus } = await import("./login-cli.js");
    await authStatus();
  }
  else if (positionals[0] === "serve") {
    if (values.config && (values.root || values.state || values.socket || values.demo)) throw new Error("Use --config HOST.json on its own, or select local host options.");
    const config = values.config ? await readHostConfig(values.config) : await localHostConfig(values);
    process.chdir(config.cwd);
    const { startServiceInTerminal } = await import("./service-lifecycle.js");
    const host = await startServiceInTerminal(config);
    let connectionHint = "Connect using your HTTPS client configuration.";
    if (config.socket) {
      connectionHint = values.config
        ? "In another terminal, run npx dispatch chat with the same --config file."
        : `In ${config.root}, connect with npx dispatch chat${values.state ? ` --state ${JSON.stringify(config.stateRoot)}` : ""}${values.socket ? ` --socket ${JSON.stringify(config.socket)}` : ""}.`;
    }
    console.log(terminalText(`${config.demo ? "Demo host" : "Host"} ready: ${host.service.agents.map(agent => agent.id).join(", ")}\nState: ${config.stateRoot}\n${config.socket ? `Socket: ${config.socket}\n` : ""}${connectionHint}\nPress Ctrl-C to stop the host; saved conversations remain.`));
  } else if (positionals[0] === "catalog") {
    const root = resolve(values.root ?? ".");
    const agents = await Promise.all((await catalog(root)).filter(agent => agent.runnable).map(agent => loadAgent(root, agent.id)));
    console.log(JSON.stringify(agents.map(({ id, description, model, fingerprint, mcp, optionalMcp }) => ({ id, description, model, fingerprint, ...(mcp ? { mcp } : {}), ...(optionalMcp ? { optionalMcp } : {}) })), null, 2));
  } else if (positionals[0] === "watch") {
    const { watchCommand } = await import("./watch.js");
    await watchCommand([
      ...(values.config ? ["--config", values.config] : []),
      ...(values.session ? ["--session", values.session] : []), ...(values.json ? ["--json"] : []),
    ]);
  } else if (positionals[0] === "run" || positionals[0] === "chat") {
    let connection: ClientConnection;
    if (values.preview) {
      const { previewClientFile } = await import("./preview.js");
      const config = values.config ? await readHostConfig(values.config) : await readProjectHostConfig({ root: values.root });
      const root = config?.root ?? resolve(values.root ?? ".");
      connection = await readClientConnection(previewClientFile(root, values.preview, values.as)).catch(error => {
        if (error.code !== "ENOENT") throw error;
        throw new Error(`Start dispatch preview --agent ${values.preview} and select one of its printed --as identities.`);
      });
    } else if (values.socket) connection = { socket: resolve(values.socket) };
    else if (values.config) connection = await readClientConnection(values.config);
    else if (positionals[0] === "chat") {
      const configured = await readProjectHostConfig(values);
      connection = configured?.socket ? { socket: configured.socket }
        : configured ? await readClientConnection(await projectHostConfig(values.root)) : { socket: (await localHostPaths(values)).socket };
    }
    else throw new Error("Configure a socket or URL for the running owner. Start it with dispatch serve.");
    try {
      const id = !values.session && (!values.agent || connection.conversation?.startsWith(values.agent + ":")) ? connection.conversation : undefined;
      await connectInTerminal({ connection, id, agent: values.agent, session: values.session ?? (positionals[0] === "chat" ? "main" : undefined),
        prompt: values.prompt, history: values.history, requestId: values["request-id"] });
    } catch (error) {
      if (positionals[0] === "chat" && ["ENOENT", "ECONNREFUSED"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        if (values.preview) throw new Error(`No preview is running for this person. Start dispatch preview --agent ${values.preview}.`);
        throw new Error("No host is listening at this connection. Start npx dispatch serve in another terminal, then reconnect. Use --history to inspect saved messages before resending.");
      }
      throw error;
    }
  } else throw new Error(usage);
} catch (error) { console.error(terminalError(error).message); process.exitCode = 1; }
