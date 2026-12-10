import { defineExtension, section, type AgentChange, type Extension } from "@earendil-works/pi-durable";
import type { LoadedAgent } from "./definition.js";
import { createCoding } from "./coding.js";
import { createHandoffs } from "./handoff.js";
import type { createProgress } from "./progress.js";
import type { ReplySink } from "./replies.js";
import { skillExtension, skillInstructions } from "./skills.js";
import { repositoryInstructionsExtension } from "./instructions.js";
import { delegationExtension } from "./delegation.js";

import { reminderReviewExtension } from "./reminders.js";
import { bindWaitUntil } from "./wait-until.js";

export type AgentSetup = { configuration: AgentChange & { extensions: Extension[] }; installed: Extension[]; delegate?: AgentSetup };

/** Ordinary conversations render the currently loaded definition on each request. */
export function definitionExtension(agent: LoadedAgent) {
  return defineExtension({
    name: `dispatch.definition.${agent.id}`,
    sections: [section("agent_role", () => agent.instructions),
      section("agent_skills", () => skillInstructions(agent.skillCatalog ?? []).trim() || undefined)],
  });
}

export function createConfiguration(codingExtension: ReturnType<typeof createCoding>["codingExtension"], handoffExtension: ReturnType<typeof createHandoffs>["handoffExtension"], progress: ReturnType<typeof createProgress>, progressInstructions?: (agent: LoadedAgent) => string, namespace = "dispatch") {
  async function agentConfiguration(
    agent: LoadedAgent, directory: string, demo: boolean, adapters: Extension[], sink?: ReplySink, cwd?: string,
    shared: Extension[] = [], models?: object,
  ): Promise<AgentSetup> {
    const bindHost = (extension: Extension) => bindWaitUntil(extension, { namespace, replySink: sink });
    const repositoryInstructions = repositoryInstructionsExtension({ root: agent.root, sources: agent.repositoryInstructions, agent: agent.id });
    const extensions: Extension[] = [repositoryInstructions, ...(agent.extensions ?? []).map(bindHost)];
    for (const name of agent.mcp ?? []) {
      if (!extensions.some(extension => extension.name === `mcp:${name}`))
        throw new Error(`${agent.id} requires MCP server ${name}. Use run/startService with mcpServers, or bind its native extension before opening the agent.`);
    }
    const installed: Extension[] = extensions.flatMap(reminderReviewExtension);
    if (agent.skillCatalog?.length) extensions.push(skillExtension(agent.id, agent.skillCatalog));
    let delegate: AgentSetup | undefined;
    const model = demo ? { provider: "faux", modelId: "faux-1" } : { provider: agent.model.provider, modelId: agent.model.id };
    if (agent.coding) extensions.push(...(await codingExtension(agent.root, directory)).extensions);
    if (agent.handoff && agent.handoffAgent) {
      const child = await agentConfiguration(agent.handoffAgent, directory, demo, [], sink, cwd, shared, models);
      delegate = child;
      installed.push(...child.installed);
      extensions.push(handoffExtension({
        target: agent.handoff.target, supervisorName: agent.id, configuration: child.configuration,
        progressEveryMs: agent.handoff.progressEveryMs, progressNotes: progress.enabled(agent), sink, models,
        supervisor: {
          model, thinkingLevel: agent.model.thinking, extensions: [repositoryInstructions], cwd,
          instructions: agent.instructions + "\n\n" + (progressInstructions?.(agent) ?? `You are ${agent.id}, giving the user a brief progress update about ${agent.handoff.target}'s work. Use only the supplied public milestones and tool status. In one or two clear sentences explain what has been learned, what is being checked next, or what is blocked. Speak to a nontechnical colleague; avoid tool names and implementation jargon. Do not infer completed work, reveal private reasoning, promise a completion time, or ask questions. If there is no meaningful change from the last update, answer exactly NO_UPDATE.`),
        },
      }));
    }
    if (agent.delegateAgents?.length || agent.clones) {
      const delegates = await Promise.all((agent.delegateAgents ?? []).map(async target => {
        const setup = await agentConfiguration(target, directory, demo, [], sink, cwd, shared, models);
        installed.push(...setup.installed);
        return { name: target.id, description: target.description, fingerprint: target.fingerprint, configuration: setup.configuration };
      }));
      extensions.push(delegationExtension(agent.id, delegates, agent.clones, models));
    }
    extensions.push(...shared.map(bindHost), ...adapters.map(bindHost));
    extensions.push(progress.forAgent(agent));
    installed.push(...extensions);
    return {
      configuration: { model, thinkingLevel: agent.model.thinking, instructions: agent.instructions + skillInstructions(agent.skillCatalog ?? []), extensions, ...(cwd ? { cwd } : {}) },
      installed, ...(delegate ? { delegate } : {}),
    };
  }

  return { agentConfiguration };
}
