import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { awsCredentials, signAws } from "@dispatch/runner/gateway";
import type { PostgresPool } from "@dispatch/postgres";
import type { CallToolResult } from "@earendil-works/pi-mcp";
import { toolReceipts, type ToolUsageRoute } from "./tool-usage.js";
import type { WorkerAssignment } from "./cloud-protocol.js";

export interface CloudUsageConfig {
  /** Accounting scope and provider account configured by the operator. */
  installation: string;
  account: string;
  /** IAM-authorized link writer. Never sent to the worker. */
  collectorArn: string;
  /** Optional synchronous guard. Omit for monitoring-only installations. */
  admissionArn?: string;
  /** Opt in only after the collector accepts activity and delivery links. */
  activity?: boolean;
}

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._:+-]{0,127}$/;
const reference = /^[a-f0-9]{64}$/;
const hash = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function context(header: IncomingHttpHeaders[string]) {
  if (typeof header !== "string" || !/^[A-Za-z0-9_-]{1,512}$/.test(header)) return {};
  try {
    const { executor, work, run } = JSON.parse(Buffer.from(header, "base64url").toString());
    return {
      ...(typeof executor === "string" && identifier.test(executor) ? { executor } : {}),
      ...(typeof work === "string" && reference.test(work) ? { work } : {}),
      ...(typeof run === "string" && reference.test(run) ? { run } : {}),
    };
  } catch { return {}; }
}

export class BudgetDenied extends Error {
  constructor() { super("Paid work is paused or the spending limit could not be verified."); }
}

/** Durable local outbox. A link never supplies price, units, credentials or a tenant override. */
export class CloudUsage {
  private readonly credentials = awsCredentials();
  private readonly scope: string;
  private readonly region: string;
  private readonly url: URL;
  private readonly admission?: URL;
  private timer?: NodeJS.Timeout;
  private flushing?: Promise<void>;
  private readonly stop = new AbortController();
  private readonly counts = { pending: 0, unresolved: 0, missingWork: 0, delivered: 0, conflicts: 0, captureErrors: 0, deliveryErrors: 0 };

  constructor(private readonly db: PostgresPool, private readonly config: CloudUsageConfig, namespace: string, origin: string) {
    const arn = /^arn:aws:lambda:([a-z0-9-]+):[0-9]{12}:function:[A-Za-z0-9_-]+(?::[A-Za-z0-9_-]+)?$/.exec(config.collectorArn);
    if (!arn || !identifier.test(config.installation ?? "") || !identifier.test(config.account ?? "")) {
      throw new Error("Invalid usage installation, account or collector ARN.");
    }
    this.region = arn[1]!;
    if (config.admissionArn) {
      if (!/^arn:aws:lambda:[a-z0-9-]+:[0-9]{12}:function:[A-Za-z0-9_-]+$/.test(config.admissionArn)
          || config.admissionArn.split(":")[3] !== this.region) throw Error("Invalid usage admission ARN.");
      this.admission = new URL(`https://lambda.${this.region}.amazonaws.com/2015-03-31/functions/${config.admissionArn}/invocations`);
    }
    this.url = new URL(`https://lambda.${this.region}.amazonaws.com/2015-03-31/functions/${config.collectorArn}/invocations`);
    this.scope = hash(namespace, origin, config.installation, config.account, config.collectorArn);
  }

  async open() {
    await this.db.query(`CREATE TABLE IF NOT EXISTS dispatch_cloud.usage_outbox (
      scope TEXT NOT NULL, call_id UUID NOT NULL, link JSONB NOT NULL, root TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(scope, call_id)
    )`);
  }

  start() {
    const drain = () => {
      this.flushing ??= this.flush().catch(() => {
        if (!this.stop.signal.aborted && ++this.counts.deliveryErrors === 1)
          console.warn("Usage delivery failed. Queued links will be retried.");
      }).finally(() => { this.flushing = undefined; });
    };
    this.timer = setInterval(drain, 5_000);
    this.timer.unref();
    drain();
  }

  status() { return { ...this.counts }; }

  private failed() {
    if (++this.counts.captureErrors === 1) console.warn("Usage capture incomplete. Check coordinator storage.");
  }

  private async invoke(url: URL, body: string, timeout: number) {
    const headers = signAws({ url, method: "POST", body, region: this.region,
      credentials: await this.credentials(), service: "lambda", headers: { "content-type": "application/json" } });
    const reply = await fetch(url, { method: "POST", body, headers, redirect: "error",
      signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(timeout)]) });
    if (!reply.ok || reply.headers.has("x-amz-function-error")) {
      await reply.body?.cancel();
      throw new Error("Usage invocation failed.");
    }
    return await reply.json() as Record<string, unknown>;
  }

  private async authorize(agent: string, route: string, call: string) {
    if (!this.admission) return;
    const reservation = hash(this.scope, call);
    const body = JSON.stringify({ v: 1, installation: this.config.installation, agent, route, reservation });
    const answer = await this.invoke(this.admission, body, 5000).catch(() => undefined);
    if (answer?.allowed !== true || typeof answer.held !== "boolean") throw new BudgetDenied();
    return answer.held ? reservation : undefined;
  }

  private activity(assignment: WorkerAssignment) {
    return this.config.activity ? {
      activity: assignment.kind ?? "slack", thread: hash(this.scope, assignment.agent, assignment.threadKey),
    } : {};
  }

  async delivered(assignment: WorkerAssignment, work: string, createdAt: string) {
    const at = Date.parse(createdAt);
    if (!this.config.activity || !reference.test(work) || !(at > 0 && at < 4102444800000)) return;
    // Group files verified in one turn together. Neither the file nor its name is accounting data.
    const link = { kind: "link", source: "direct", account: "dispatch-artifacts", at,
      agent: assignment.agent, ...this.activity(assignment), work, delivery: work };
    try {
      await this.db.query("INSERT INTO dispatch_cloud.usage_outbox(scope, call_id, link, root) VALUES ($1,$2,$3,$4)",
        [this.scope, randomUUID(), link, hash(this.scope, assignment.agent, work)]);
    } catch { this.failed(); }
  }

  private async reserve(assignment: WorkerAssignment, header: IncomingHttpHeaders[string], source: string, account: string, funded = true) {
    const call = randomUUID();
    const { executor, work, run } = context(header);
    const agent = assignment.agent;
    const scheduled = assignment.kind === "schedule" ? hash(agent, assignment.schedule.id, assignment.scheduledAt) : undefined;
    if (!work && !scheduled) this.counts.missingWork++;
    const fallback = this.config.activity && !work && !scheduled;
    const owner = work ?? scheduled ?? (fallback ? hash(this.scope, agent, assignment.assignmentId) : undefined);
    const trace = hash(this.scope, owner ?? call).slice(0, 32);
    const reservation = funded ? await this.authorize(agent, source + ":" + account, call) : undefined;
    const span = randomBytes(8).toString("hex");
    const link = {
      kind: "link", source, account, at: Date.now(),
      agent, executor, work: owner, run, trace, span, reservation, ...this.activity(assignment),
      ...(fallback ? { fallback: "assignment" } : {}),
    };
    // If the response is lost, retain the local call for reconciliation.
    // Never retry inference to repair a missing link.
    try {
      await this.db.query("INSERT INTO dispatch_cloud.usage_outbox(scope, call_id, link) VALUES ($1,$2,$3)",
        [this.scope, call, link]);
    } catch { this.failed(); }

    return { call, link };
  }

  async beginTool(assignment: WorkerAssignment, header: string | undefined, tool: string,
    { route, hostedExa }: ToolUsageRoute) {
    const { call, link } = await this.reserve(assignment, header, route.service, route.account, route.payer !== "customer");
    return async (result: CallToolResult) => {
      try {
        const receipts = toolReceipts(route, tool, result, hostedExa);
        if (!receipts) {
          this.failed();
          return;
        }
        const events = receipts.map(receipt => ({
          call_id: randomUUID(), root: receipt.id,
          link: { ...link, ...receipt, span: randomBytes(8).toString("hex"),
            ...(link.reservation ? { parts: String(receipts.length) } : {}) },
        }));
        // Replace the pending call atomically. A cache hit produces no receipt.
        await this.db.query(`WITH removed AS (
          DELETE FROM dispatch_cloud.usage_outbox WHERE scope=$1 AND call_id=$2
        ) INSERT INTO dispatch_cloud.usage_outbox(scope,call_id,link,root)
          SELECT $1, call_id, link, root FROM jsonb_to_recordset($3::jsonb)
            AS attempts(call_id uuid,link jsonb,root text)`, [this.scope, call, JSON.stringify(events)]);
      } catch { this.failed(); }
    };
  }

  async begin(assignment: WorkerAssignment, header: IncomingHttpHeaders[string]) {
    const { call, link } = await this.reserve(assignment, header, "gateway", this.config.account);
    return {
      traceparent: `00-${link.trace}-${link.span}-00`,
      received: async (response: Response) => {
        const root = response.headers.get("x-request-id");
        try {
          if (response.status === 401) {
            // Refresh precedes gateway admission. It has no usage receipt.
            await this.db.query("DELETE FROM dispatch_cloud.usage_outbox WHERE scope=$1 AND call_id=$2", [this.scope, call]);
          } else if (root && identifier.test(root)) {
            await this.db.query(`INSERT INTO dispatch_cloud.usage_outbox(scope, call_id, link, root)
              VALUES ($1,$2,$3,$4) ON CONFLICT (scope, call_id) DO UPDATE SET root=EXCLUDED.root`,
              [this.scope, call, link, root]);
          }
        } catch { this.failed(); }
      },
    };
  }

  private async flush() {
    const { rows: [stats] } = await this.db.query(`SELECT count(root) AS pending,
      count(*) FILTER (WHERE root IS NULL) AS unresolved FROM dispatch_cloud.usage_outbox WHERE scope=$1`, [this.scope]);
    this.counts.pending = Number(stats.pending);
    this.counts.unresolved = Number(stats.unresolved);
    while (this.counts.pending && !this.stop.signal.aborted) {
      const { rows } = await this.db.query(`SELECT call_id, link, root FROM dispatch_cloud.usage_outbox
        WHERE scope=$1 AND root IS NOT NULL ORDER BY created_at, call_id LIMIT 200`, [this.scope]);
      if (!rows.length) break;
      const body = JSON.stringify({ v: 1, installation: this.config.installation,
        events: rows.map(({ link, root }) => ({ ...link, root })) });
      const result = await this.invoke(this.url, body, 130_000) as Record<string, number>;
      // A confirmed conflict is durably quarantined by the collector. A
      // single reused provider ID must not hold up unrelated receipts.
      const conflicts = result.conflict ?? 0;
      if (!Object.entries(result).every(([k, n]) =>
        ["accepted", "duplicate", "conflict"].includes(k) && Number.isSafeInteger(n) && n >= 0)
          || (result.accepted ?? 0) + (result.duplicate ?? 0) + conflicts !== rows.length) {
        throw new Error("Unconfirmed usage batch.");
      }
      await this.db.query("DELETE FROM dispatch_cloud.usage_outbox WHERE scope=$1 AND call_id = ANY($2::uuid[])",
        [this.scope, rows.map(row => row.call_id)]);
      this.counts.pending = Math.max(0, this.counts.pending - rows.length);
      this.counts.conflicts += conflicts;
      this.counts.delivered += rows.length - conflicts;
    }
  }

  async close() {
    clearInterval(this.timer);
    this.stop.abort();
    await this.flushing;
  }
}
