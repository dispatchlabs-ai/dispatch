import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Models } from "@earendil-works/pi-ai/models";
import type { HarnessInspection, Registry } from "@earendil-works/pi-durable";
import { context, type ChatService } from "./chat.js";
import { catalog, loadAgent } from "./definition.js";
import { createRunner } from "./index.js";
import { connectMcpServers } from "./mcp.js";
import { isMonitor } from "./monitors.js";
import type { ServiceOperations } from "./protocol.js";
import { isReminder } from "./reminders.js";
import type { IntakePosition, ParkedAdapter, RunOptions } from "./run.js";
import { scheduleTaskKind } from "./schedules.js";
import { reportError } from "./terminal-output.js";
import { Users } from "./users.js";

export type ParkedOptions = Pick<RunOptions, "runner" | "usersFile" | "demo" | "updateDefinitions" | "settings" |
  "reviewActions" | "definitionResources" | "mcpServers" | "mcpStdioEnv" | "adapters"> & {
  root: string; stateRoot: string; cwd: string; models: Models; signal: AbortSignal;
};

type Permission = () => boolean;
export type ParkedHost = {
  signal: AbortSignal;
  head: { agent: string; position?: IntakePosition; stores: (HarnessInspection & { chat?: string })[];
    activity: Awaited<ReturnType<ChatService["activity"]>> };
  activity: ChatService["activity"];
  start(authorized: Permission): Promise<void>;
  startIntake(authorized: Permission): Promise<ServiceOperations>;
  sealIntake(): Promise<IntakePosition | undefined>;
  close(): Promise<void>;
};

/** Acquire existing stores under exclusive open authority. Never launch a listener or start a new loop. */
export async function openParked(options: ParkedOptions): Promise<ParkedHost> {
  const { root, stateRoot, cwd, models, usersFile, adapters = [] } = options;
  const runner = options.runner ?? createRunner();
  const { namespace } = runner;
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal]);
  signal.throwIfAborted();
  if (![root, stateRoot, cwd].every(isAbsolute) || (usersFile !== undefined && !isAbsolute(usersFile))) throw new Error("Expected absolute host paths.");
  if (adapters.length > 1 || (adapters.length && !adapters[0]?.prepareParked)) throw new Error("Expected at most one parkable adapter.");
  const roles = (await catalog(root)).filter(role => role.runnable);
  if (roles.length !== 1) throw new Error("Parked recovery requires one agent.");
  const agent = await loadAgent(root, roles[0].id);
  if (agent.trigger.mode !== "manual" || agent.schedules?.length || agent.messages?.length || agent.handoff || agent.delegates?.length || agent.workflows?.length ||
      agent.clones || agent.environment || agent.workspace || agent.coding ||
      agent.extensions?.some(ext => isMonitor(ext) || isReminder(ext) || ext.name.startsWith("mcp:")))
    throw new Error("Parked recovery requires a manual agent without independent sources or workers.");
  const file = join(stateRoot, agent.id, "session.sqlite");
  if (!(await lstat(file)).isFile() || await realpath(file) !== file) throw new Error("Expected an existing agent store.");
  const users = usersFile ? await Users.load(usersFile, [agent.id]) : undefined;
  const { mcpServers = {}, mcpStdioEnv } = structuredClone({ mcpServers: options.mcpServers, mcpStdioEnv: options.mcpStdioEnv });
  const servers = (agent.mcp ?? []).filter(name => !agent.optionalMcp?.includes(name) ||
    (Object.hasOwn(mcpServers, name) && mcpServers[name].enabled !== false));
  // Keep the selection by name. Install discovered tools in existing and future stores only after authorization.
  const registries: Registry[] = [];
  let bindings: Awaited<ReturnType<typeof connectMcpServers>>["extensions"] | undefined;
  function bind(registry: Registry) {
    if (!bindings) registries.push(registry);
    else for (const server of servers) registry.install(bindings[server]);
  }
  let mcp: Awaited<ReturnType<typeof connectMcpServers>> | undefined;
  let service: ChatService | undefined;
  let adapter: ParkedAdapter | undefined;
  let closing: Promise<void> | undefined;
  let pending: Promise<unknown> | undefined;
  let phase: "parked" | "starting" | "recovering" | "releasing" | "live" | "sealed" = "parked";
  const admissions = new Set<Promise<unknown>>();
  const lost = (error: Error) => stop.abort(error);
  let current: Permission = () => false;
  function check() {
    signal.throwIfAborted();
    if (current() !== true) throw new Error("Host permission expired.");
    signal.throwIfAborted();
  }
  async function admit<T>(operation: () => Promise<T>) {
    if (phase !== "live") throw new Error("Host intake is closed.");
    check();
    const task = operation();
    admissions.add(task);
    try { return await task; } finally { admissions.delete(task); }
  }
  function close() {
    stop.abort();
    return closing ??= (async () => {
      await Promise.allSettled([pending, ...admissions]);
      try { await adapter?.close(); }
      finally { try { await service?.close(); } finally { await mcp?.close(); } }
    })();
  }
  async function transition<T>(operation: () => Promise<T>) {
    // Publish the join before calling owner code, which can revoke synchronously.
    const work = Promise.resolve().then(operation);
    pending = work;
    try {
      const result = await work;
      signal.throwIfAborted();
      return result;
    } catch (error) { await close(); throw error; }
  }
  try {
    signal.throwIfAborted();
    adapter = await adapters[0]?.prepareParked?.({ root, runner });
    signal.throwIfAborted();
    const host = service = await runner.ChatService.open({
      root, stateRoot, cwd, models, demo: options.demo ?? false, settings: options.settings,
      updateDefinitions: options.updateDefinitions, definitionResources: options.definitionResources,
      reviewActions: options.demo ? undefined : options.reviewActions,
      agents: [{ ...agent, extensions: [...(agent.extensions ?? []), ...servers.map(name => ({ name: `mcp:${name}` }))] }],
      extensions: [...(adapter ? [adapter.extension] : []), ...(users ? [users.extension(namespace)] : [])],
      replySink: adapter?.queueReply, artifacts: { sink: adapter?.queueArtifact },
      resume: false, schedules: false, parked: { signal, bind, lost, beforeResume: check },
    });
    host.users = users;
    const position = await adapter?.bind(host);
    await host.restoreOpenChats();
    const activity = await host.activity(); // Unreadable dormant stores veto recovery too.
    if (!activity.restartSafe) throw new Error("Cannot recover restart-unsafe work.");
    const calendar = scheduleTaskKind(namespace);
    const stores = [];
    for (const { chat, host: store } of await host.stores()) {
      const view = await store.harness.inspect(context);
      const state = await store.state();
      if (view.scheduling !== "paused" || state.loopId != null || state.nextAt != null ||
          (await host.calendars.get(agent.id)!.inspect(store)).length ||
          view.tasks.some(({ record: { kind }, state }) => state.kind === "blocked" || kind === `${namespace}.agent-loop` ||
            kind === `${namespace}.instance-message` || kind === calendar || kind === `${calendar}.program` ||
            kind.startsWith(`${namespace}.monitor.`) || kind.startsWith(`${namespace}.reminder.`)))
        throw new Error("Cannot recover an active store, blocked work, calendar, program, loop, peer delivery or scanner.");
      stores.push({ chat, ...view });
    }
    signal.throwIfAborted();
    signal.addEventListener("abort", () => { void close().catch(error => reportError("Parked host shutdown failed:", error)); }, { once: true });
    return {
      signal, head: structuredClone({ agent: agent.id, position, stores, activity }),
      activity: async () => { signal.throwIfAborted(); return host.activity(); },
      async start(authorized) {
        if (phase !== "parked") throw new Error("Expected a parked host.");
        phase = "starting";
        current = authorized;
        await transition(async () => {
          check();
          if (servers.length) {
            mcp = await connectMcpServers(mcpServers, { cwd, names: servers, signal, stdioEnv: mcpStdioEnv });
            check();
            bindings = mcp.bind({ agent: agent.id, stateRoot, namespace });
            for (const registry of registries) bind(registry);
          } else bindings = {};
          registries.length = 0;
          check();
          await adapter?.connect(signal, lost, check);
          check();
          await host.resume();
          check();
        });
        phase = "recovering";
      },
      async startIntake(authorized) {
        if (phase !== "recovering") throw new Error("Expected a recovering host.");
        phase = "releasing";
        current = authorized;
        await transition(async () => { check(); await adapter?.startIntake(check); check(); });
        phase = "live";
        // Only the protocol surface escapes. Keep control, observation and previously admitted work separate.
        return {
          agents: host.agents, users, activity: host.activity.bind(host), list: host.list.bind(host),
          chat: host.chat.bind(host), find: host.find.bind(host), schedules: host.schedules.bind(host),
          create: (...args) => admit(() => host.create(...args)), submit: (...args) => admit(() => host.submit(...args)),
          compact: (...args) => admit(() => host.compact(...args)),
          stop: host.stop.bind(host), receipt: host.receipt.bind(host), wait: host.wait.bind(host),
          waitForIdle: host.waitForIdle.bind(host), artifact: host.artifact.bind(host),
          snapshot: host.snapshot.bind(host), watch: host.watch.bind(host),
        };
      },
      async sealIntake() {
        if (phase !== "live") throw new Error("Expected live intake.");
        phase = "sealed";
        return transition(async () => {
          const sealed = adapter?.sealIntake();
          await Promise.allSettled(admissions);
          return sealed;
        });
      },
      close,
    };
  } catch (error) { await close(); throw error; }
}
