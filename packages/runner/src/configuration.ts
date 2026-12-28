import { defineExtension, section, type AgentChange, type Extension, type Storage } from "@earendil-works/pi-durable";
import type { LoadedAgent } from "./definition.js";
import { createCoding } from "./coding.js";
import { createHandoffs } from "./handoff.js";
import type { createProgress } from "./progress.js";
import type { ReplySink } from "./replies.js";
import { withGatewayUsage } from "./gateway-usage.js";
import { skillExtension, skillInstructions } from "./skills.js";
import { repositoryInstructionsExtension } from "./instructions.js";
import { delegationExtension } from "./delegation.js";
import { workflowExtension } from "./workflows.js";
import { combineWorkflowExtensions, createSharedWorkflowLayer, type SharedWorkflowLayer } from "./shared-workflows.js";
import type { WorkflowBundle } from "@dispatch/workflow/durable";
import type { PreparedRepository } from "./workflow-repository.js";

import { reminderReviewExtension } from "./reminders.js";
import { bindWaitUntil } from "./wait-until.js";

export type AgentSetup = {
  configuration: AgentChange & { extensions: Extension[] };
  installed: Extension[];
  delegate?: AgentSetup;
  attachWorkflows?: WorkflowBundle["attach"];
  workflowsStopped?: SharedWorkflowLayer["stopped"];
};

function toolNames(extension: Extension): Set<string> {
  return new Set((extension.tools ?? []).map(tool => tool.name));
}

function sameToolNames(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const name of a) if (!b.has(name)) return false;
  return true;
}

function formatToolNames(tools: ReadonlySet<string>): string {
  return tools.size ? [...tools].sort().join(", ") : "(no tools)";
}

/** Reject same-named application extensions that register different tool names within one root/delegate tree. */
export function validateRoleExtensions(agent: LoadedAgent): void {
  const registered = new Map<string, { role: string; extension: Extension; tools: Set<string> }>();
  const visit = (current: LoadedAgent) => {
    const byName = new Map((current.extensions ?? []).map(extension => [extension.name, extension]));
    for (const extension of byName.values()) {
      const existing = registered.get(extension.name);
      if (!existing) {
        registered.set(extension.name, { role: current.id, extension, tools: toolNames(extension) });
        continue;
      }
      if (existing.extension === extension) continue;
      const tools = toolNames(extension);
      if (!sameToolNames(existing.tools, tools)) {
        throw new Error(
          `Incompatible extensions named ${JSON.stringify(extension.name)} in ${agent.id}'s delegation tree: `
          + `${existing.role} registers [${formatToolNames(existing.tools)}] and ${current.id} registers [${formatToolNames(tools)}]. `
          + `Share one tool set or give role-specific extensions distinct names.`,
        );
      }
    }
    if (current.handoff && current.handoffAgent) visit(current.handoffAgent);
    for (const child of current.delegateAgents ?? []) visit(child);
  };
  visit(agent);
}

/** Ordinary conversations render the currently loaded definition on each request. */
export function definitionExtension(agent: LoadedAgent) {
  return defineExtension({
    name: `dispatch.definition.${agent.id}`,
    sections: [section("agent_role", () => agent.instructions),
      section("agent_skills", () => skillInstructions(agent.skillCatalog ?? []).trim() || undefined)],
  });
}

export function createConfiguration(codingExtension: ReturnType<typeof createCoding>["codingExtension"], handoffExtension: ReturnType<typeof createHandoffs>["handoffExtension"], progress: ReturnType<typeof createProgress>, progressInstructions?: (agent: LoadedAgent) => string, namespace = "dispatch") {
  async function configure(
    agent: LoadedAgent, directory: string, demo: boolean, adapters: Extension[], sink?: ReplySink, cwd?: string,
    shared: Extension[] = [], models?: object, receipts?: () => Pick<Storage, "scanSubmissions">,
    sharedLayer?: SharedWorkflowLayer, root = false,
  ): Promise<AgentSetup> {
    const bindHost = (extension: Extension) => bindWaitUntil(extension, { namespace, replySink: sink, receipts });
    const repositoryInstructions = repositoryInstructionsExtension({ root: agent.root, sources: agent.repositoryInstructions, agent: agent.id });
    const extensions: Extension[] = [repositoryInstructions, ...(agent.extensions ?? []).map(bindHost)];
    for (const name of agent.mcp ?? []) {
      if (!agent.optionalMcp?.includes(name) && !extensions.some(extension => extension.name === `mcp:${name}`))
        throw new Error(`${agent.id} requires MCP server ${name}. Use run/startService with mcpServers, or bind its native extension before opening the agent.`);
    }
    const installed: Extension[] = extensions.flatMap(reminderReviewExtension);
    if (agent.skillCatalog?.length) extensions.push(skillExtension(agent.id, agent.skillCatalog));
    let delegate: AgentSetup | undefined;
    const model = demo ? { provider: "faux", modelId: "faux-1" } : { provider: agent.model.provider, modelId: agent.model.id };
    if (agent.coding) extensions.push(...(await codingExtension(agent.root, directory)).extensions);
    if (agent.handoff && agent.handoffAgent) {
      const child = await configure(agent.handoffAgent, directory, demo, [], sink, cwd, shared, models, receipts, sharedLayer);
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
    const workers = await Promise.all((agent.delegateAgents ?? []).map(async target => {
      const setup = await configure(target, directory, demo, [], sink, cwd, shared, models, receipts, sharedLayer);
      installed.push(...setup.installed);
      return { name: target.id, description: target.description, fingerprint: target.fingerprint, configuration: setup.configuration };
    }));
    const delegates = workers.filter(worker => agent.delegates?.includes(worker.name));
    if (delegates.length || agent.clones) extensions.push(delegationExtension(agent.id, delegates, agent.clones, models));
    const usageExtension = withGatewayUsage(progress.forAgent(agent), models, agent.id);
    const workerMap = new Map(workers.map(worker => [worker.name, worker.configuration]));
    const legacyWorkflows = agent.workflowDefinitions?.length
      ? workflowExtension({
          namespace, owner: agent.id, workflows: agent.workflowDefinitions, progressNotes: progress.enabled(agent), sink,
          agents: workerMap,
        })
      : undefined;
    // The agents below are configured by now, so the root agent knows whether any of them can start workflows.
    const sharedCoordinator = sharedLayer && (agent.sharedWorkflowDefinitions?.length || agent.workflowPlans || root && sharedLayer.used)
      ? sharedLayer.addStarter({
          owner: agent.id,
          workflows: agent.sharedWorkflowDefinitions ?? [],
          agents: workerMap,
          progressNotes: progress.enabled(agent),
          allowPlans: agent.workflowPlans === true,
          root,
          parentUsageExtension: usageExtension,
        })
      : undefined;
    if (legacyWorkflows && sharedCoordinator) {
      extensions.push(combineWorkflowExtensions({
        namespace,
        owner: agent.id,
        legacyNames: new Set(agent.workflowDefinitions!.map(wf => wf.name)),
        legacy: legacyWorkflows.extension,
        shared: sharedCoordinator,
      }));
      installed.push(legacyWorkflows.step);
    } else if (legacyWorkflows) {
      extensions.push(legacyWorkflows.extension);
      installed.push(legacyWorkflows.step);
    } else if (sharedCoordinator) {
      extensions.push(sharedCoordinator);
    }
    extensions.push(...shared.map(bindHost), ...adapters.map(bindHost));
    extensions.push(usageExtension);
    installed.push(...extensions);
    return {
      configuration: { model, thinkingLevel: agent.model.thinking, instructions: agent.instructions + skillInstructions(agent.skillCatalog ?? []), extensions, ...(cwd ? { cwd } : {}) },
      installed, ...(delegate ? { delegate } : {}),
    };
  }

  async function agentConfiguration(
    agent: LoadedAgent, directory: string, demo: boolean, adapters: Extension[], sink?: ReplySink, cwd?: string,
    shared: Extension[] = [], models?: object, receipts?: () => Pick<Storage, "scanSubmissions">,
    repository?: PreparedRepository,
  ): Promise<AgentSetup> {
    validateRoleExtensions(agent);
    const sharedLayer = createSharedWorkflowLayer({ namespace, defaultCwd: cwd, repository, sink });
    const setup = await configure(agent, directory, demo, adapters, sink, cwd, shared, models, receipts, sharedLayer, true);
    if (sharedLayer.used) {
      if (sharedLayer.runtimeExtension) setup.installed.push(sharedLayer.runtimeExtension);
      if (sharedLayer.stepExtension) setup.installed.push(sharedLayer.stepExtension);
      setup.attachWorkflows = sharedLayer.attach;
      setup.workflowsStopped = sharedLayer.stopped;
    }
    return setup;
  }

  return { agentConfiguration };
}
