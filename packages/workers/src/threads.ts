import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { isSlackStopCommand, type SlackThreadInput } from "@dispatch/slack";
import type { startCloudCoordinator } from "./cloud-coordinator.js";

export interface IdleThread {
  key: string;
  latest: string;
  interruption?: number;
}

type Coordinator = Pick<Awaited<ReturnType<typeof startCloudCoordinator>>, "admitSlackThread" | "withdrawSlackThread" | "requestSlackStop" | "slackThreadStatus">;
type Route = {
  connectionId: string; teamId: string; channelId: string; agentId: string;
  profile?: SlackThreadInput["profile"]; botUserId?: string;
};
export type ThreadRequest = Pick<SlackThreadInput, "thread" | "key" | "text"> &
  Partial<Pick<SlackThreadInput, "timestamp" | "threaded" | "channel" | "team" | "agent" | "user">>;

export class SlackHandoffPending extends Error {
  constructor() { super("Slack handoff pending. Reconcile the original event before retrying."); }
}

class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

async function readRequest(request: IncomingMessage): Promise<ThreadRequest> {
  let size = 0;
  const parts: Buffer[] = [];
  for await (const part of request) {
    size += part.length;
    if (size > 128 * 1024) throw new RequestError(413, "Payload too large");
    parts.push(part);
  }
  const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new RequestError(400, "Invalid request");
  return body;
}

const timestampPattern = /^\d{10,}\.\d{6}$/;
function inputFor(route: Route, body: ThreadRequest, bot?: string): SlackThreadInput {
  const { teamId: team, channelId: channel, agentId: agent } = route;
  if (body.user !== undefined && body.user !== (bot || "USYSTEM")) throw new RequestError(403, "Sender not allowed");
  if ((body.channel !== undefined && body.channel !== channel) || (body.team !== undefined && body.team !== team) ||
      (body.agent !== undefined && body.agent !== agent)) throw new RequestError(403, "Route not allowed");
  const { thread, timestamp = thread, key, text, threaded = false, user = bot || "USYSTEM" } = body;
  if (typeof thread !== "string" || !timestampPattern.test(thread) || typeof timestamp !== "string" ||
      !timestampPattern.test(timestamp)) throw new RequestError(400, "Invalid Slack timestamp");
  if (typeof key !== "string" || !key.trim() || key.length > 240 || typeof text !== "string" || !text.trim() ||
      text.length > 32_000 || typeof user !== "string" || !user.trim() || typeof threaded !== "boolean")
    throw new RequestError(400, "Invalid thread input");
  return { team, channel, agent, thread, timestamp, key, text, threaded, user, parentUser: bot || user,
    direct: false, mentioned: true, ...(route.profile && { profile: structuredClone(route.profile) }) };
}

/** Give one trusted local service access to one configured route. Attach after coordinator startup. */
export async function openSlackThreadBridge(route: Route) {
  const { connectionId, teamId, channelId, agentId } = route;
  if (!connectionId || !teamId || !channelId || !agentId || (route.profile && route.profile.agent !== agentId))
    throw new Error("A complete, consistent Slack route is required.");
  const token = randomBytes(32).toString("hex");
  const expectedAuth = Buffer.from("Bearer " + token);
  let coordinator: Coordinator | undefined;
  let bot = route.botUserId;
  const server = createServer(async (req, res) => {
    const reply = (status: number, body: object) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      const auth = Buffer.from(req.headers.authorization ?? "");
      if (auth.length !== expectedAuth.length || !timingSafeEqual(auth, expectedAuth)) return reply(401, { error: "Unauthorized" });
      if (!coordinator) return reply(503, { error: "Coordinator not ready" });
      if (req.method === "GET" && req.url?.startsWith("/threads/")) {
        const receipt = req.url.endsWith("/receipt");
        const thread = req.url.slice("/threads/".length, receipt ? -"/receipt".length : undefined);
        if (!timestampPattern.test(thread)) return reply(400, { error: "Invalid thread" });
        const state = await coordinator.slackThreadStatus(connectionId, teamId, channelId, thread, agentId, receipt);
        return reply(200, { thread, state });
      }
      if (req.method !== "POST") return reply(405, { error: "POST required" });
      const create = req.url === "/threads/create";
      const continuation = req.url === "/threads/continue";
      const withdraw = req.url === "/threads/withdraw";
      if (!withdraw && !create && !continuation && req.url !== "/threads/admit" && req.url !== "/threads/stop") return reply(404, { error: "Unknown action" });
      const body = await readRequest(req);
      const input = inputFor(route, body, bot);
      if ((create || (withdraw && !input.threaded)) && (input.threaded || input.timestamp !== input.thread))
        return reply(400, { error: "Expected an original root input" });
      // The native Slack inbox indexes request keys in object maps.
      if (!withdraw && req.url !== "/threads/stop" && Object.hasOwn(Object.prototype, input.key))
        throw new RequestError(400, "Reserved input key");
      const expected = (body as { expected?: IdleThread }).expected;
      if (withdraw && input.threaded !== (expected !== undefined)) return reply(400, { error: "Missing or unexpected predecessor" });
      if ((continuation || (withdraw && input.threaded)) && (!expected || typeof expected.key !== "string" || !expected.key.trim() ||
          (expected.interruption !== undefined && (!Number.isSafeInteger(expected.interruption) || expected.interruption < 1)) ||
          typeof expected.latest !== "string" || !timestampPattern.test(expected.latest) || !input.threaded))
        return reply(400, { error: "Expected an idle thread checkpoint and a threaded input" });
      const stop = req.url === "/threads/stop";
      const threadKey = [connectionId, teamId, channelId, input.thread].join(":");
      if (withdraw) {
        const result = await coordinator.withdrawSlackThread(connectionId, input, expected ?? "absent");
        if (result === "pending") return reply(503, { error: "Withdrawal pending" });
        if (result !== "withdrawn") return reply(409, { error: "Input changed" });
        return reply(200, { ok: true, threadKey, key: input.key, withdrawn: true });
      }
      if (!stop && isSlackStopCommand(input.text)) return reply(400, { error: "Use the Stop endpoint for commands" });
      if (stop && !/^\d{10}\.\d{6}$/.test(input.timestamp)) return reply(400, { error: "Invalid Stop timestamp" });
      const accepted = stop ? await coordinator.requestSlackStop(connectionId, { ...input, text: "stop" })
        : await coordinator.admitSlackThread(connectionId, input, undefined, create ? "absent" : continuation ? expected : undefined);
      if (create && !accepted) return reply(409, { error: "Thread already exists" });
      if (continuation && !accepted) return reply(409, { error: "Thread no longer matches idle checkpoint" });
      if (accepted === "pending") return reply(503, { error: "Stop is pending. Reconcile the same request." });
      if (stop ? accepted !== "stopped" : accepted !== true)
        return reply(409, { error: stop ? "Stop superseded" : "Input already cancelled" });
      reply(200, { ok: true, key: input.key, threadKey, ...(stop ? { stopped: true } : { admitted: true }) });
    } catch (error) {
      if (error instanceof SlackHandoffPending) return reply(503, { error: error.message });
      if (error instanceof RequestError) return reply(error.status, { error: error.message });
      if (error instanceof SyntaxError) return reply(400, { error: "Invalid JSON" });
      console.error("Slack thread bridge error:", error);
      reply(500, { error: "Internal server error" });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a loopback address.");
  return {
    origin: "http://127.0.0.1:" + address.port, token,
    attachCoordinator(value: Coordinator, options: { botUserId?: string } = {}) {
      coordinator = value;
      bot = options.botUserId ?? bot;
    },
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

export function connectSlackThreads({ origin, token }: { origin: string; token: string }) {
  const base = new URL(origin);
  if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" || !base.port || !token)
    throw new Error("Expected the local Slack thread bridge address and token.");
  async function post(action: "create" | "admit" | "continue" | "stop" | "withdraw", body: ThreadRequest & { expected?: IdleThread }) {
    const response = await fetch(new URL("/threads/" + action, base), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const receipt = await response.json() as {
      ok?: boolean; threadKey?: string; key?: string; admitted?: boolean; stopped?: boolean; withdrawn?: boolean; error?: string;
    };
    if (!response.ok) throw new RequestError(response.status, "Thread " + action + " failed (HTTP " + response.status + "): " + receipt.error);
    const confirmed = action === "stop" ? receipt.stopped : action === "withdraw" ? receipt.withdrawn : receipt.admitted;
    if (!receipt.ok || receipt.key !== body.key || !receipt.threadKey || confirmed !== true)
      throw new Error("Missing thread receipt");
    return { ok: true, key: receipt.key, threadKey: receipt.threadKey };
  }
  return {
    async status(thread: string, { receipt = false } = {}) {
      if (!timestampPattern.test(thread)) throw new Error("Invalid thread");
      const response = await fetch(new URL("/threads/" + thread + (receipt ? "/receipt" : ""), base), {
        redirect: "error", signal: AbortSignal.timeout(10_000), headers: { authorization: "Bearer " + token },
      });
      if (!response.ok) throw new RequestError(response.status, "Could not inspect Slack thread.");
      const body = await response.json() as { thread: string; state: Awaited<ReturnType<Coordinator["slackThreadStatus"]>> };
      if (body.thread !== thread || body.state === undefined) throw new Error("Unexpected thread response.");
      return body.state;
    },
    createThread: async (body: ThreadRequest) => ({ ...await post("create", body), admitted: true }),
    admitThread: async (body: ThreadRequest) => ({ ...await post("admit", body), admitted: true }),
    continueThread: async (body: ThreadRequest, expected: IdleThread) =>
      ({ ...await post("continue", { ...body, expected }), admitted: true }),
    withdrawThread: async (body: Omit<ThreadRequest, "text">, expected?: IdleThread) =>
      ({ ...await post("withdraw", { ...body, text: "stop", expected }), withdrawn: true }),
    stopThread: async (body: ThreadRequest) => ({ ...await post("stop", body), stopped: true }),
  };
}
