import { CloudUsage, type CloudUsageConfig } from "./cloud-usage.js";
import { PostgresPool, type PostgresConnectionOptions } from "@dispatch/postgres";
import type { SlackThreadInput } from "@dispatch/slack";
import type { GoogleChatInput } from "@dispatch/google-chat";
import type { TeamsInput } from "@dispatch/teams";

export interface CloudThreadRecord {
  threadKey: string;
  transport: "slack" | "google-chat" | "teams";
  connectionId: string;
  teamId: string;
  channelId: string;
  threadTs: string;
  agentId: string;
  storePrefix: string;
  active: boolean;
  needsCancel: boolean;
  cancelledThrough: string;
  streams: Record<string, string>;
  input: SlackThreadInput | GoogleChatInput | TeamsInput;
  /** Last native Slack admission when different from the event-time high water in input. */
  slackTail?: SlackThreadInput;
  /** Independent of the latest Slack input, which can change during a runtime wake. */
  wakeSenders?: [original: string, bridge: string];
  stopInput?: (SlackThreadInput & { withdrawal?: { key: string; checkpoint: string } }) | GoogleChatInput | TeamsInput;
  /** Later Stops admitted while the current cancellation cannot run. */
  queuedStops?: (SlackThreadInput | TeamsInput)[];
  deferredInputs?: (SlackThreadInput | GoogleChatInput | TeamsInput)[];
  activeWorkerId: string | null;
  activeTaskId: string | null;
}

export interface CloudHttpChatRecord {
  chatId: string;
  threadKey: string;
  agentId: string;
  chatKey: string;
  storePrefix: string;
  /** Only an explicit create may finish this reservation. Older rows never grant creation. */
  creatingNamespace?: string;
  innerChatId: string;
  needsCancel?: boolean;
  createdAt: string;
  title: string;
  source: string;
  origin?: Record<string, unknown>;
  active: boolean;
  activeWorkerId: string | null;
  activeTaskId: string | null;
}

export interface UnclosedWorkerSession {
  workerId: string;
  storeId: string;
  sessionId: string;
  taskId: string | null;
  threadKey: string | null;
}

export interface CloudScheduleRecord {
  agentId: string;
  scheduleId: string;
  nextAt: number | null;
  lastRunAt: number | null;
  lastStatus: string | null;
  lastError: string | null;
  activeRunKey: string | null;
  activeTaskId?: string | null;
  activeSignature?: string | null;
  activeWorkerId: string | null;
}

export interface SlackThreadRouteRecord {
  teamId: string;
  channelId: string;
  threadTs: string;
  recipients: string[];
  sourceTs: string;
}

/** Pure PostgreSQL state store for Cloud Coordinator thread routing, event dedup, and worker sessions. */
export class CloudCoordinatorStore {
  private readonly pool: PostgresPool;

  private constructor(options: PostgresConnectionOptions) {
    this.pool = new PostgresPool(options);
  }

  static async open(options: PostgresConnectionOptions): Promise<CloudCoordinatorStore> {
    const store = new CloudCoordinatorStore(options);
    try {
      await store.waitForCommits();
      await store.migrate();
      return store;
    } catch (error) {
      await store.pool.end();
      throw error;
    }
  }

  // A crashed review must not turn into an ordinary start if the next task
  // loses its setting. This marker can only veto startup, never authorize it.
  async beginStartup(boot?: string) {
    if (boot) {
      await this.write(`INSERT INTO dispatch_cloud.startup_review (singleton, boot) VALUES (TRUE, $1)
        ON CONFLICT (singleton) DO UPDATE SET boot = EXCLUDED.boot`, [boot]);
    } else if ((await this.read("SELECT 1 FROM dispatch_cloud.startup_review")).rowCount) {
      throw new Error("Incomplete startup review. Restart with a new bounded review.");
    }
  }

  async finishStartup(boot: string) {
    const result = await this.write("DELETE FROM dispatch_cloud.startup_review WHERE boot = $1", [boot]);
    if (result.rowCount !== 1) throw new Error("Startup review marker changed.");
  }

  async confirmStartup(boot: string) {
    const result = await this.read(`SELECT 1 FROM dispatch_cloud.startup_review WHERE boot = $1
      AND NOT EXISTS (SELECT 1 FROM dispatch_cloud.slack_events WHERE handoff_pending)`, [boot]);
    return result.rowCount === 1;
  }

  async openUsage(config: CloudUsageConfig, namespace: string, origin: string) {
    const usage = new CloudUsage(this.pool, config, namespace, origin);
    await usage.open();
    return usage;
  }

  // A lost socket can leave a statement running before it even takes a row
  // lock. Never send COMMIT until the mutation has returned. Fence the short
  // commit window separately, including inserts for which no row is visible.
  private uncertainCommit?: symbol;

  private async waitForCommits() {
    const pending = this.uncertainCommit;
    await this.pool.query("SELECT pg_advisory_xact_lock(1684632432, 2)");
    if (pending === this.uncertainCommit) this.uncertainCommit = undefined;
  }

  private async read(text: string, values?: unknown[]) {
    while (this.uncertainCommit) await this.waitForCommits();
    return this.pool.query(text, values);
  }

  private readonly writes = new Set<Promise<unknown>>();
  private closing = false;

  private async write(text: string, values: unknown[]) {
    if (this.closing) throw new Error("Coordinator store closing.");
    const write = this.commit(text, values);
    this.writes.add(write);
    try { return await write; }
    finally { this.writes.delete(write); }
  }

  private async commit(text: string, values: unknown[]) {
    while (this.uncertainCommit) await this.waitForCommits();
    const db = await this.pool.connect();
    let discard = true;
    try {
      await db.query("BEGIN; SET LOCAL idle_in_transaction_session_timeout = '15s'");
      const result = await db.query(text, values);
      // Shared across writers. A fresh coordinator, shutdown or a read after
      // an uncertain COMMIT takes the exclusive side before its next snapshot.
      await db.query("SELECT pg_advisory_xact_lock_shared(1684632432, 2)");
      try {
        const commit = await db.query("COMMIT");
        if (commit.command !== "COMMIT") throw new Error("PostgreSQL did not confirm COMMIT.");
      } catch (error) {
        this.uncertainCommit = Symbol();
        throw error;
      }
      discard = false;
      return result;
    } finally {
      // Discard rolls back any uncommitted statement without replaying it.
      db.release(discard);
    }
  }

  private async migrate(): Promise<void> {
    await this.pool.query(`CREATE SCHEMA IF NOT EXISTS dispatch_cloud`);
    await this.pool.query(`CREATE TABLE IF NOT EXISTS dispatch_cloud.startup_review (
      singleton BOOLEAN PRIMARY KEY CHECK (singleton), boot UUID NOT NULL
    )`);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS dispatch_cloud.withdrawn_inputs (
        thread_key TEXT NOT NULL, request_key TEXT NOT NULL, checkpoint TEXT NOT NULL,
        PRIMARY KEY (thread_key, request_key)
      )
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS dispatch_cloud.channel_notices (
        thread_key TEXT NOT NULL, request_key TEXT NOT NULL, kind TEXT NOT NULL,
        attempted_at TIMESTAMPTZ, receipt TEXT,
        PRIMARY KEY (thread_key, request_key, kind)
      )
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS dispatch_cloud.threads (
        thread_key TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_ts TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        store_prefix TEXT NOT NULL,
        active BOOLEAN NOT NULL DEFAULT FALSE,
        needs_cancel BOOLEAN NOT NULL DEFAULT FALSE,
        cancelled_through TEXT NOT NULL DEFAULT '',
        streams_json TEXT NOT NULL DEFAULT '{}',
        input_json TEXT NOT NULL,
        stop_input_json TEXT,
        active_worker_id TEXT,
        active_task_id TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await this.pool.query(`
      ALTER TABLE dispatch_cloud.threads
      ADD COLUMN IF NOT EXISTS transport TEXT NOT NULL DEFAULT 'slack',
      ADD COLUMN IF NOT EXISTS wake_senders TEXT[],
      ADD COLUMN IF NOT EXISTS slack_tail TEXT,
      ADD COLUMN IF NOT EXISTS queued_stops JSONB NOT NULL DEFAULT '[]'::jsonb,
      ADD COLUMN IF NOT EXISTS deferred_inputs JSONB NOT NULL DEFAULT '[]'::jsonb
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS dispatch_cloud.http_chats (
        chat_id TEXT PRIMARY KEY,
        thread_key TEXT NOT NULL UNIQUE,
        agent_id TEXT NOT NULL,
        chat_key TEXT NOT NULL,
        store_prefix TEXT NOT NULL,
        inner_chat_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'cli',
        origin_json TEXT,
        active BOOLEAN NOT NULL DEFAULT FALSE,
        active_worker_id TEXT,
        active_task_id TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (agent_id, chat_key)
      )
    `);
    await this.pool.query(`
      ALTER TABLE dispatch_cloud.http_chats ADD COLUMN IF NOT EXISTS creating_namespace TEXT,
        ADD COLUMN IF NOT EXISTS needs_cancel BOOLEAN NOT NULL DEFAULT FALSE
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS dispatch_cloud.worker_sessions (
        worker_id TEXT NOT NULL,
        store_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        task_id TEXT,
        thread_key TEXT,
        closed BOOLEAN NOT NULL DEFAULT FALSE,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (worker_id, store_id, session_id)
      )
    `);
    await this.pool.query(`
      ALTER TABLE dispatch_cloud.worker_sessions ADD COLUMN IF NOT EXISTS requires_release BOOLEAN NOT NULL DEFAULT FALSE
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_dispatch_cloud_worker_sessions_open
      ON dispatch_cloud.worker_sessions (thread_key, closed) WHERE NOT closed
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS dispatch_cloud.slack_events (
        event_key TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        thread_key TEXT NOT NULL,
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await this.pool.query(`
      ALTER TABLE dispatch_cloud.slack_events
      ADD COLUMN IF NOT EXISTS decision TEXT NOT NULL DEFAULT 'admit'
    `);
    await this.pool.query(`
      ALTER TABLE dispatch_cloud.slack_events
      ADD COLUMN IF NOT EXISTS recipients_json TEXT,
      ADD COLUMN IF NOT EXISTS latest_edit_ts NUMERIC,
      ADD COLUMN IF NOT EXISTS handoff_pending BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS chat_timestamp TEXT,
      ADD COLUMN IF NOT EXISTS chat_stop BOOLEAN,
      ADD COLUMN IF NOT EXISTS handoff_digest TEXT
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_dispatch_cloud_pending_handoffs
      ON dispatch_cloud.slack_events (thread_key) WHERE handoff_pending
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS dispatch_cloud.slack_thread_routes (
        team_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        thread_ts TEXT NOT NULL,
        recipients_json TEXT NOT NULL,
        source_ts TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (team_id, channel_id, thread_ts)
      )
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_dispatch_cloud_threads_slack_thread
      ON dispatch_cloud.threads (team_id, channel_id, thread_ts)
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS dispatch_cloud.schedules (
        agent_id TEXT NOT NULL,
        schedule_id TEXT NOT NULL,
        next_at BIGINT,
        last_run_at BIGINT,
        last_status TEXT,
        last_error TEXT,
        active_run_key TEXT,
        active_worker_id TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (agent_id, schedule_id)
      )
    `);
    await this.pool.query(`
      ALTER TABLE dispatch_cloud.schedules
      ADD COLUMN IF NOT EXISTS active_task_id TEXT,
      ADD COLUMN IF NOT EXISTS active_signature TEXT
    `);
  }

  private toThread(row: any): CloudThreadRecord {
    return {
      threadKey: row.thread_key,
      transport: row.transport === "google-chat" ? "google-chat" : row.transport === "teams" ? "teams" : "slack",
      connectionId: row.connection_id,
      teamId: row.team_id,
      channelId: row.channel_id,
      threadTs: row.thread_ts,
      agentId: row.agent_id,
      storePrefix: row.store_prefix,
      active: Boolean(row.active),
      needsCancel: Boolean(row.needs_cancel),
      cancelledThrough: row.cancelled_through,
      streams: JSON.parse(row.streams_json || "{}"),
      input: JSON.parse(row.input_json),
      ...(row.slack_tail != null && { slackTail: JSON.parse(row.slack_tail) }),
      ...(row.wake_senders != null && { wakeSenders: row.wake_senders }),
      deferredInputs: row.deferred_inputs ?? [],
      queuedStops: row.queued_stops,
      ...(row.stop_input_json ? { stopInput: JSON.parse(row.stop_input_json) } : {}),
      activeWorkerId: row.active_worker_id ?? null,
      activeTaskId: row.active_task_id ?? null,
    };
  }

  private toHttpChat(row: any): CloudHttpChatRecord {
    return {
      chatId: row.chat_id,
      threadKey: row.thread_key,
      agentId: row.agent_id,
      chatKey: row.chat_key,
      storePrefix: row.store_prefix,
      ...(row.creating_namespace !== null ? { creatingNamespace: row.creating_namespace } : {}),
      innerChatId: row.inner_chat_id,
      needsCancel: row.needs_cancel,
      createdAt: row.created_at,
      title: row.title ?? "",
      source: row.source ?? "cli",
      ...(row.origin_json ? { origin: JSON.parse(row.origin_json) } : {}),
      active: Boolean(row.active),
      activeWorkerId: row.active_worker_id ?? null,
      activeTaskId: row.active_task_id ?? null,
    };
  }

  /** Record Slack/chat event key once with its routing decision. Returns true if newly recorded, false on duplicate redelivery. */
  async recordSlackEvent(
    eventKey: string,
    connectionId: string,
    threadKey: string,
    decision: "admit" | "ignore" = "admit",
    recipients?: readonly string[],
    digest?: string,
  ): Promise<boolean> {
    const res = await this.write(
      `INSERT INTO dispatch_cloud.slack_events (event_key, connection_id, thread_key, decision, recipients_json, handoff_pending, handoff_digest)
       VALUES ($1, $2, $3, $4, $5, $4 = 'admit', $6) ON CONFLICT (event_key) DO NOTHING`,
      [eventKey, connectionId, threadKey, decision, recipients ? JSON.stringify(recipients) : null, digest ?? null],
    );
    return (res.rowCount ?? 0) > 0;
  }

  // A pending routing decision does not tell us whether the message was a Stop.
  async hasPendingHandoff(threadKey: string): Promise<boolean> {
    const result = await this.read(
      `SELECT 1 FROM dispatch_cloud.slack_events WHERE thread_key = $1 AND handoff_pending LIMIT 1`,
      [threadKey],
    );
    return result.rows.length > 0;
  }

  async pendingSlackRevision(
    eventKey: string, connectionId: string, threadKey: string, bot: string, editTs?: string,
  ): Promise<string | undefined> {
    return (await this.slackRevision(eventKey, connectionId, threadKey, bot, editTs, true))?.event_key;
  }

  async hasCompletedSlackRevision(
    eventKey: string, connectionId: string, threadKey: string, bot: string, editTs: string | undefined, digest: string,
  ): Promise<boolean> {
    const saved = await this.slackRevision(eventKey, connectionId, threadKey, bot, editTs, false);
    return saved?.handoff_digest === digest;
  }

  private async slackRevision(
    eventKey: string, connectionId: string, threadKey: string, bot: string, editTs: string | undefined, pending: boolean,
  ) {
    const result = await this.read(
      `SELECT event_key, handoff_digest FROM dispatch_cloud.slack_events
       WHERE event_key IN ($1, $1 || ':pending:' || COALESCE($5::numeric::text, 'original'))
         AND connection_id = $2 AND thread_key = $3 AND handoff_pending = $6 AND decision = 'admit'
         AND jsonb_typeof(recipients_json::jsonb) = 'array' AND recipients_json::jsonb ? $4
         AND latest_edit_ts IS NOT DISTINCT FROM $5::numeric`,
      [eventKey, connectionId, threadKey, bot, editTs ?? null, pending],
    );
    return result.rows.length === 1 ? result.rows[0] : undefined;
  }

  // Read the exact revision (including an overtaken pending edit), not the
  // latest message. Only a matching claim can stand in for an absent input.
  async verifyHandoff(eventKey: string, connectionId: string, threadKey: string, digest: string) {
    const result = await this.read(
      `SELECT handoff_digest FROM dispatch_cloud.slack_events
       WHERE event_key = $1 AND connection_id = $2 AND thread_key = $3 AND handoff_pending AND decision = 'admit'`,
      [eventKey, connectionId, threadKey],
    );
    if (result.rowCount !== 1) throw new Error("Missing handoff claim.");
    const saved = result.rows[0].handoff_digest;
    if (saved === null) return false;
    if (saved !== digest) throw new Error("Channel input changed after routing.");
    return true;
  }

  /** A duplicate chat event is a receipt only for its original route. */
  async beginChatHandoff(
    eventKey: string, connectionId: string, threadKey: string, timestamp: string, stop: boolean, digest?: string,
  ): Promise<{ timestamp: string | null; redelivery: boolean } | undefined> {
    const inserted = await this.write(
      `INSERT INTO dispatch_cloud.slack_events
         (event_key, connection_id, thread_key, handoff_pending, chat_timestamp, chat_stop, handoff_digest)
       VALUES ($1, $2, $3, TRUE, $4, $5, $6) ON CONFLICT (event_key) DO NOTHING`,
      [eventKey, connectionId, threadKey, timestamp, stop, digest ?? null],
    );
    if (inserted.rowCount) return { timestamp, redelivery: false };
    const result = await this.read(
      `SELECT handoff_pending, chat_timestamp FROM dispatch_cloud.slack_events
       WHERE event_key = $1 AND connection_id = $2 AND thread_key = $3
         AND decision = 'admit' AND latest_edit_ts IS NULL AND (chat_stop IS NULL OR chat_stop = $4)
         AND (handoff_pending OR EXISTS (SELECT 1 FROM dispatch_cloud.threads WHERE thread_key = $3 AND connection_id = $2))`,
      [eventKey, connectionId, threadKey, stop],
    );
    if (!result.rowCount) throw new Error("Chat event route changed.");
    const row = result.rows[0];
    return row.handoff_pending ? { timestamp: row.chat_timestamp, redelivery: true } : undefined;
  }

  async completeChatHandoff(eventKey: string, connectionId: string, threadKey: string): Promise<void> {
    const result = await this.write(
      `UPDATE dispatch_cloud.slack_events SET handoff_pending = FALSE
       WHERE event_key = $1 AND connection_id = $2 AND thread_key = $3
         AND decision = 'admit' AND latest_edit_ts IS NULL AND handoff_pending`,
      [eventKey, connectionId, threadKey],
    );
    if (!result.rowCount) throw new Error("Missing pending chat handoff.");
  }

  /** Redelivery can finish a routed handoff until the input reaches the durable thread. */
  async pendingHandoff(eventKey: string, recipient: string | null, editTs?: string): Promise<boolean> {
    const result = await this.read(
      `SELECT 1 FROM dispatch_cloud.slack_events
       WHERE event_key = $1 AND handoff_pending AND decision = 'admit'
         AND ($2::text IS NULL OR recipients_json::jsonb ? $2)
         AND latest_edit_ts IS NOT DISTINCT FROM $3::numeric`,
      [eventKey, recipient, editTs ?? null],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async completeHandoff(eventKey: string, editTs?: string, slackThread?: string): Promise<void> {
    const result = await this.write(
      `UPDATE dispatch_cloud.slack_events SET handoff_pending = FALSE
       WHERE event_key = $1 AND latest_edit_ts IS NOT DISTINCT FROM $2::numeric
         AND ($3::text IS NULL OR (thread_key = $3 AND handoff_pending AND decision = 'admit'))`,
      [eventKey, editTs ?? null, slackThread ?? null],
    );
    if (slackThread && result.rowCount !== 1) throw new Error("Slack handoff changed before completion.");
  }

  /** Claim a newer revision against the original receipt, including after restart or out-of-order delivery. */
  async recordSlackEdit(
    messageKey: string, connectionId: string, threadKey: string, editTs: string, bot: string,
    eligibleIfMissing: boolean, explicitlyAddressed: boolean, digest?: string,
  ): Promise<boolean> {
    // Keep the older exact receipt atomically when an edit overtakes its handoff.
    // Never infer that editing the message withdrew a possible Stop.
    const result = await this.write(
      `WITH preserve AS (
         INSERT INTO dispatch_cloud.slack_events
           (event_key, connection_id, thread_key, decision, recipients_json, latest_edit_ts, handoff_pending, received_at, handoff_digest)
         SELECT event_key || ':pending:' || COALESCE(latest_edit_ts::text, 'original'),
                connection_id, thread_key, decision, recipients_json, latest_edit_ts, TRUE, received_at, handoff_digest
         FROM dispatch_cloud.slack_events
         WHERE event_key = $1 AND connection_id = $2 AND thread_key = $3 AND handoff_pending
           AND ($7 OR (decision = 'admit' AND recipients_json::jsonb @> $4::text::jsonb))
           AND (latest_edit_ts IS NULL OR latest_edit_ts < $5::numeric)
       )
       INSERT INTO dispatch_cloud.slack_events AS original
         (event_key, connection_id, thread_key, decision, recipients_json, latest_edit_ts, handoff_pending, handoff_digest)
       SELECT $1, $2, $3, 'admit', $4::text, $5::numeric, TRUE, $8
       WHERE $6 OR EXISTS (SELECT 1 FROM dispatch_cloud.slack_events WHERE event_key = $1 AND decision = 'admit')
       ON CONFLICT (event_key) DO UPDATE
         SET latest_edit_ts = EXCLUDED.latest_edit_ts, decision = 'admit', recipients_json = EXCLUDED.recipients_json,
             handoff_pending = TRUE, handoff_digest = EXCLUDED.handoff_digest
         WHERE original.connection_id = $2 AND original.thread_key = $3
           AND ($7 OR (original.decision = 'admit' AND original.recipients_json::jsonb @> $4::text::jsonb))
           AND (original.latest_edit_ts IS NULL OR original.latest_edit_ts < EXCLUDED.latest_edit_ts)`,
      [messageKey, connectionId, threadKey, JSON.stringify([bot]), editTs, eligibleIfMissing, explicitlyAddressed, digest ?? null],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async hasOriginalSlackDecision(
    eventKey: string, connectionId: string, threadKey: string, bot: string, hasInput: boolean,
  ): Promise<boolean> {
    const result = await this.read(
      `SELECT decision, recipients_json, handoff_pending FROM dispatch_cloud.slack_events
       WHERE event_key IN ($1, $1 || ':pending:original')
         AND connection_id = $2 AND thread_key = $3 AND latest_edit_ts IS NULL`,
      [eventKey, connectionId, threadKey],
    );
    if (result.rows.length !== 1) return false;
    const row = result.rows[0];
    const recipients: unknown = JSON.parse(row.recipients_json ?? "null");
    if (!Array.isArray(recipients) || !recipients.length || !recipients.every(id => typeof id === "string" && id)) return false;
    if (hasInput && recipients.includes(bot)) return row.decision === "admit";
    return row.decision === "ignore" && !row.handoff_pending;
  }

  async getSlackThreadRoute(teamId: string, channelId: string, threadTs: string): Promise<SlackThreadRouteRecord | undefined> {
    const res = await this.read(
      `SELECT team_id, channel_id, thread_ts, recipients_json, source_ts
       FROM dispatch_cloud.slack_thread_routes
       WHERE team_id = $1 AND channel_id = $2 AND thread_ts = $3`,
      [teamId, channelId, threadTs],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      teamId: row.team_id,
      channelId: row.channel_id,
      threadTs: row.thread_ts,
      recipients: JSON.parse(row.recipients_json || "[]"),
      sourceTs: row.source_ts,
    };
  }

  /** Persist the most recent explicitly addressed Slack bot recipients ordered by Slack message timestamp. */
  async upsertSlackThreadRoute(
    teamId: string,
    channelId: string,
    threadTs: string,
    recipients: readonly string[],
    sourceTs: string,
  ): Promise<SlackThreadRouteRecord> {
    const uniqueRecipients = [...new Set(recipients)];
    const res = await this.write(
      `INSERT INTO dispatch_cloud.slack_thread_routes (team_id, channel_id, thread_ts, recipients_json, source_ts, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (team_id, channel_id, thread_ts) DO UPDATE SET
         recipients_json = EXCLUDED.recipients_json,
         source_ts = EXCLUDED.source_ts,
         updated_at = NOW()
       WHERE CAST(EXCLUDED.source_ts AS NUMERIC) >= CAST(dispatch_cloud.slack_thread_routes.source_ts AS NUMERIC)
       RETURNING team_id, channel_id, thread_ts, recipients_json, source_ts`,
      [teamId, channelId, threadTs, JSON.stringify(uniqueRecipients), sourceTs],
    );
    const row = res.rows[0];
    if (row) {
      return {
        teamId: row.team_id,
        channelId: row.channel_id,
        threadTs: row.thread_ts,
        recipients: JSON.parse(row.recipients_json || "[]"),
        sourceTs: row.source_ts,
      };
    }
    const existing = await this.getSlackThreadRoute(teamId, channelId, threadTs);
    if (existing) return existing;
    return { teamId, channelId, threadTs, recipients: uniqueRecipients, sourceTs };
  }

  async listThreadsForSlackThread(teamId: string, channelId: string, threadTs: string): Promise<CloudThreadRecord[]> {
    const res = await this.read(
      `SELECT * FROM dispatch_cloud.threads
       WHERE transport = 'slack' AND team_id = $1 AND channel_id = $2 AND thread_ts = $3`,
      [teamId, channelId, threadTs],
    );
    return res.rows.map(row => this.toThread(row));
  }

  async withdrawnInput(threadKey: string, key: string): Promise<string | undefined> {
    const result = await this.read(
      "SELECT checkpoint FROM dispatch_cloud.withdrawn_inputs WHERE thread_key = $1 AND request_key = $2",
      [threadKey, key],
    );
    return result.rows[0]?.checkpoint;
  }

  async withdrawInput(threadKey: string, key: string, checkpoint: string) {
    const result = await this.write(
      `INSERT INTO dispatch_cloud.withdrawn_inputs (thread_key, request_key, checkpoint) VALUES ($1, $2, $3)`,
      [threadKey, key, checkpoint],
    );
    if (result.rowCount !== 1) throw new Error("Input withdrawal was not saved.");
  }

  async getThread(threadKey: string, waitForWriter = false): Promise<CloudThreadRecord | undefined> {
    const res = await this.read(`SELECT * FROM dispatch_cloud.threads WHERE thread_key = $1${waitForWriter ? " FOR UPDATE" : ""}`, [threadKey]);
    return res.rows[0] ? this.toThread(res.rows[0]) : undefined;
  }

  // Reserve only on first admission, in the same commit. Reopening legacy
  // work does not establish that a non-idempotent notice was never sent.
  async upsertThread(record: CloudThreadRecord,
    effect?: { key: string; checkpoint: string } | { key: string; kind: "startup" | "stop" }): Promise<void> {
    // A successful withdrawal must survive a lost reply and a later input.
    // Never publish a receipt for a cancellation that is still pending.
    const result = await this.write(
      `WITH saved AS (INSERT INTO dispatch_cloud.threads (
        thread_key, transport, connection_id, team_id, channel_id, thread_ts, agent_id, store_prefix,
        active, needs_cancel, cancelled_through, streams_json, input_json, stop_input_json,
        active_worker_id, active_task_id, deferred_inputs, wake_senders, queued_stops, slack_tail, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19::jsonb,$20,NOW())
      ON CONFLICT (thread_key) DO UPDATE SET
        transport = EXCLUDED.transport,
        active = EXCLUDED.active,
        needs_cancel = EXCLUDED.needs_cancel,
        cancelled_through = EXCLUDED.cancelled_through,
        deferred_inputs = EXCLUDED.deferred_inputs,
        wake_senders = EXCLUDED.wake_senders,
        slack_tail = EXCLUDED.slack_tail,
        queued_stops = EXCLUDED.queued_stops,
        input_json = EXCLUDED.input_json,
        stop_input_json = EXCLUDED.stop_input_json,
        active_worker_id = EXCLUDED.active_worker_id,
        active_task_id = EXCLUDED.active_task_id,
        updated_at = NOW()
        RETURNING thread_key)
      ${!effect ? `SELECT thread_key FROM saved` : "checkpoint" in effect
        ? `INSERT INTO dispatch_cloud.withdrawn_inputs (thread_key, request_key, checkpoint)
           SELECT thread_key, $21, $22 FROM saved`
        : `, reserved AS (
             INSERT INTO dispatch_cloud.channel_notices (thread_key, request_key, kind)
             SELECT thread_key, $21, $22 FROM saved ON CONFLICT DO NOTHING
           ) SELECT thread_key FROM saved`}`,
      [
        record.threadKey,
        record.transport ?? "slack",
        record.connectionId,
        record.teamId,
        record.channelId,
        record.threadTs,
        record.agentId,
        record.storePrefix,
        record.active,
        record.needsCancel,
        record.cancelledThrough,
        JSON.stringify(record.streams),
        JSON.stringify(record.input),
        record.stopInput ? JSON.stringify(record.stopInput) : null,
        record.activeWorkerId,
        record.activeTaskId,
        JSON.stringify(record.deferredInputs ?? []),
        record.wakeSenders ?? null,
        JSON.stringify(record.queuedStops ?? []),
        record.slackTail ? JSON.stringify(record.slackTail) : null,
        ...(effect ? [effect.key, "checkpoint" in effect ? effect.checkpoint : effect.kind] : []),
      ],
    );
    if (!result.rowCount) throw new Error("Thread was not saved.");
  }

  async claimNotice(thread: string, key: string, kind: "startup" | "stop") {
    const result = await this.write(
      `UPDATE dispatch_cloud.channel_notices SET attempted_at = NOW()
       WHERE thread_key = $1 AND request_key = $2 AND kind = $3 AND attempted_at IS NULL AND receipt IS NULL`,
      [thread, key, kind],
    );
    return result.rowCount === 1;
  }

  async confirmNotice(thread: string, key: string, kind: "startup" | "stop", receipt: string) {
    const result = await this.write(
      `UPDATE dispatch_cloud.channel_notices SET receipt = $4
       WHERE thread_key = $1 AND request_key = $2 AND kind = $3 AND attempted_at IS NOT NULL AND receipt IS NULL`,
      [thread, key, kind, receipt],
    );
    if (result.rowCount !== 1) throw new Error("Missing channel notice claim.");
  }

  async updateThreadStream(threadKey: string, key: string, ts: string, done?: boolean): Promise<void> {
    if (done) {
      await this.write(
        `UPDATE dispatch_cloud.threads
         SET streams_json = (COALESCE(NULLIF(streams_json, '')::jsonb, '{}'::jsonb) - $2::text)::text,
             updated_at = NOW()
         WHERE thread_key = $1`,
        [threadKey, key],
      );
      return;
    }
    await this.write(
      `UPDATE dispatch_cloud.threads
       SET streams_json = jsonb_set(COALESCE(NULLIF(streams_json, '')::jsonb, '{}'::jsonb), ARRAY[$2::text], to_jsonb($3::text), true)::text,
           updated_at = NOW()
       WHERE thread_key = $1`,
      [threadKey, key, ts],
    );
  }

  async listRecoverableThreads(): Promise<CloudThreadRecord[]> {
    const res = await this.read(
      `SELECT * FROM dispatch_cloud.threads WHERE active = TRUE OR needs_cancel = TRUE ORDER BY updated_at ASC`,
    );
    return res.rows.map(row => this.toThread(row));
  }

  async listThreadsByStorePrefix(storePrefix: string): Promise<CloudThreadRecord[]> {
    const res = await this.read(
      `SELECT * FROM dispatch_cloud.threads WHERE store_prefix = $1`,
      [storePrefix],
    );
    return res.rows.map(row => this.toThread(row));
  }

  async recordSessionOpen(workerId: string, storeId: string, sessionId: string, taskId: string | null, threadKey: string): Promise<void> {
    const result = await this.write(
      `INSERT INTO dispatch_cloud.worker_sessions (worker_id, store_id, session_id, task_id, thread_key, closed, requires_release, updated_at)
       VALUES ($1, $2, $3, $4, $5, FALSE, TRUE, NOW())
       ON CONFLICT (worker_id, store_id, session_id) DO UPDATE SET
         requires_release = TRUE,
         task_id = COALESCE(EXCLUDED.task_id, dispatch_cloud.worker_sessions.task_id),
         thread_key = COALESCE(EXCLUDED.thread_key, dispatch_cloud.worker_sessions.thread_key),
         updated_at = NOW()`,
      [workerId, storeId, sessionId, taskId, threadKey],
    );
    if (result.rowCount !== 1) throw new Error("Worker session was not registered.");
  }

  async recordSessionClosed(workerId: string, storeId: string, sessionId: string): Promise<void> {
    const result = await this.write(
      `UPDATE dispatch_cloud.worker_sessions SET closed = TRUE, updated_at = NOW()
       WHERE worker_id = $1 AND store_id = $2 AND session_id = $3`,
      [workerId, storeId, sessionId],
    );
    if (result.rowCount !== 1) throw new Error("Worker session was not closed.");
  }

  // Older coordinators retained task IDs after shutdown. Match the exact native
  // close receipts for both the index and the conversation, never just an empty
  // list of open sessions or a historical close for another executor.
  async closedLegacyHttpOwner(record: CloudHttpChatRecord, index: string, chat: string): Promise<boolean> {
    const result = await this.read(
      `SELECT 1 FROM dispatch_cloud.worker_sessions w
       JOIN dispatch_pi.storage_sessions p USING (store_id, session_id)
       WHERE w.thread_key = $1 AND w.worker_id = $2 AND w.task_id = $3
         AND w.store_id IN ($4, $5) AND NOT w.requires_release AND w.closed AND p.closed
         AND NOT EXISTS (SELECT 1 FROM dispatch_cloud.worker_sessions
                         WHERE thread_key = $1 AND NOT closed)
         AND NOT EXISTS (SELECT 1 FROM dispatch_pi.storage_sessions
                         WHERE starts_with(store_id, $6 || ':') AND NOT closed)
         AND NOT EXISTS (SELECT 1 FROM dispatch_pi.tasks
                         WHERE store_id IN ($4, $5) AND status <> 'terminal')
         AND NOT EXISTS (SELECT 1 FROM dispatch_pi.submissions
                         WHERE store_id IN ($4, $5) AND status IN ('queued','placed'))`,
      [record.threadKey, record.activeWorkerId, record.activeTaskId, index, chat, record.storePrefix],
    );
    return result.rows.length === 2;
  }

  async listUnclosedSessionsForThread(threadKey: string): Promise<UnclosedWorkerSession[]> {
    const res = await this.read(
      `SELECT worker_id, store_id, session_id, task_id, thread_key
       FROM dispatch_cloud.worker_sessions
       WHERE thread_key = $1 AND NOT closed`,
      [threadKey],
    );
    return res.rows.map(row => ({
      workerId: row.worker_id,
      storeId: row.store_id,
      sessionId: row.session_id,
      taskId: row.task_id ?? null,
      threadKey: row.thread_key ?? null,
    }));
  }

  async listUnclosedSessionsForWorker(workerId: string): Promise<UnclosedWorkerSession[]> {
    const res = await this.read(
      `SELECT worker_id, store_id, session_id, task_id, thread_key
       FROM dispatch_cloud.worker_sessions
       WHERE worker_id = $1 AND NOT closed`,
      [workerId],
    );
    return res.rows.map(row => ({
      workerId: row.worker_id,
      storeId: row.store_id,
      sessionId: row.session_id,
      taskId: row.task_id ?? null,
      threadKey: row.thread_key ?? null,
    }));
  }

  async getSchedule(agentId: string, scheduleId: string): Promise<CloudScheduleRecord | undefined> {
    const res = await this.read(
      "SELECT * FROM dispatch_cloud.schedules WHERE agent_id = $1 AND schedule_id = $2 FOR UPDATE",
      [agentId, scheduleId],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      agentId: row.agent_id,
      scheduleId: row.schedule_id,
      nextAt: row.next_at !== null && row.next_at !== undefined ? Number(row.next_at) : null,
      lastRunAt: row.last_run_at !== null && row.last_run_at !== undefined ? Number(row.last_run_at) : null,
      lastStatus: row.last_status ?? null,
      lastError: row.last_error ?? null,
      activeRunKey: row.active_run_key ?? null,
      activeTaskId: row.active_task_id ?? null,
      activeSignature: row.active_signature ?? null,
      activeWorkerId: row.active_worker_id ?? null,
    };
  }

  async upsertSchedule(record: CloudScheduleRecord): Promise<void> {
    const result = await this.write(
      `INSERT INTO dispatch_cloud.schedules (
        agent_id, schedule_id, next_at, last_run_at, last_status, last_error, active_run_key, active_worker_id, active_task_id, active_signature, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())
      ON CONFLICT (agent_id, schedule_id) DO UPDATE SET
        next_at = EXCLUDED.next_at,
        last_run_at = EXCLUDED.last_run_at,
        last_status = EXCLUDED.last_status,
        last_error = EXCLUDED.last_error,
        active_run_key = EXCLUDED.active_run_key,
        active_task_id = EXCLUDED.active_task_id,
        active_signature = EXCLUDED.active_signature,
        active_worker_id = EXCLUDED.active_worker_id,
        updated_at = NOW()`,
      [
        record.agentId,
        record.scheduleId,
        record.nextAt,
        record.lastRunAt,
        record.lastStatus,
        record.lastError,
        record.activeRunKey,
        record.activeWorkerId,
        record.activeTaskId,
        record.activeSignature,
      ],
    );
    if (result.rowCount !== 1) throw new Error("Schedule was not saved.");
  }

  async getHttpChat(chatId: string, waitForWriter = false): Promise<CloudHttpChatRecord | undefined> {
    const res = await this.read(`SELECT * FROM dispatch_cloud.http_chats WHERE chat_id = $1${waitForWriter ? " FOR UPDATE" : ""}`, [chatId]);
    return res.rows[0] ? this.toHttpChat(res.rows[0]) : undefined;
  }

  async findHttpChat(agentId: string, chatKey: string): Promise<CloudHttpChatRecord | undefined> {
    const res = await this.read(
      "SELECT * FROM dispatch_cloud.http_chats WHERE agent_id = $1 AND chat_key = $2",
      [agentId, chatKey],
    );
    return res.rows[0] ? this.toHttpChat(res.rows[0]) : undefined;
  }

  /** Reserve once. An existing binding is immutable, including the absence of an origin. */
  async upsertHttpChat(record: CloudHttpChatRecord): Promise<void> {
    const result = await this.write(
      `INSERT INTO dispatch_cloud.http_chats AS saved (
        chat_id, thread_key, agent_id, chat_key, store_prefix, inner_chat_id, created_at,
        title, source, origin_json, active, active_worker_id, active_task_id, creating_namespace, needs_cancel
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
      ON CONFLICT (chat_id) DO UPDATE SET
        active = EXCLUDED.active, needs_cancel = EXCLUDED.needs_cancel,
        active_worker_id = EXCLUDED.active_worker_id, active_task_id = EXCLUDED.active_task_id, updated_at = NOW()
      WHERE saved.creating_namespace IS NOT DISTINCT FROM EXCLUDED.creating_namespace
        AND (saved.creating_namespace IS NULL OR (NOT EXCLUDED.active AND NOT EXCLUDED.needs_cancel))
        AND ((saved.active_worker_id IS NOT DISTINCT FROM $12 AND saved.active_task_id IS NOT DISTINCT FROM $13)
          OR ($12 IS NULL AND $13 IS NULL AND NOT EXISTS (SELECT 1 FROM dispatch_cloud.worker_sessions s
              WHERE s.thread_key = saved.thread_key AND NOT s.closed)))
        AND (saved.thread_key, saved.agent_id, saved.chat_key, saved.store_prefix, saved.inner_chat_id,
             saved.created_at, saved.title, saved.source, saved.origin_json)
          IS NOT DISTINCT FROM ($2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        record.chatId, record.threadKey, record.agentId, record.chatKey, record.storePrefix,
        record.innerChatId, record.createdAt, record.title, record.source,
        record.origin !== undefined ? JSON.stringify(record.origin) : null,
        record.active, record.activeWorkerId, record.activeTaskId, record.creatingNamespace ?? null, record.needsCancel ?? false,
      ],
    );
    if (!result.rowCount) throw new Error("HTTP conversation binding changed.");
  }

  async assignHttpChat(record: CloudHttpChatRecord, workerId: string, taskId: string): Promise<void> {
    const result = await this.write(
      `UPDATE dispatch_cloud.http_chats SET active_worker_id = $2, active_task_id = $3, updated_at = NOW()
       WHERE chat_id = $1 AND active_worker_id IS NOT DISTINCT FROM $4
         AND creating_namespace IS NOT DISTINCT FROM $5 AND active_task_id IS NOT DISTINCT FROM $6
         AND NOT EXISTS (SELECT 1 FROM dispatch_cloud.worker_sessions s
                         WHERE s.thread_key = http_chats.thread_key AND NOT s.closed)`,
      [record.chatId, workerId, taskId, record.activeWorkerId, record.creatingNamespace ?? null, record.activeTaskId],
    );
    if (!result.rowCount) throw new Error("HTTP conversation owner changed.");
  }

  async completeHttpChat(record: CloudHttpChatRecord, innerChatId: string, createdAt: string): Promise<void> {
    const result = await this.write(
      `UPDATE dispatch_cloud.http_chats SET inner_chat_id = $4, created_at = $5, creating_namespace = NULL, updated_at = NOW()
       WHERE chat_id = $1 AND creating_namespace = $2 AND active_worker_id IS NOT DISTINCT FROM $3 AND NOT active AND NOT needs_cancel
         AND inner_chat_id = '' AND source = $6 AND title = $7 AND origin_json IS NOT DISTINCT FROM $8
         AND thread_key = $9 AND store_prefix = $10 AND agent_id = $11 AND chat_key = $12 AND active_task_id IS NOT DISTINCT FROM $13`,
      [record.chatId, record.creatingNamespace, record.activeWorkerId, innerChatId, createdAt, record.source, record.title,
        record.origin === undefined ? null : JSON.stringify(record.origin), record.threadKey, record.storePrefix,
        record.agentId, record.chatKey, record.activeTaskId],
    );
    if (!result.rowCount) throw new Error("HTTP conversation reservation changed.");
  }

  async listRecoverableHttpChats(): Promise<CloudHttpChatRecord[]> {
    const res = await this.read(
      `SELECT * FROM dispatch_cloud.http_chats WHERE (active OR needs_cancel) AND creating_namespace IS NULL ORDER BY updated_at ASC`,
    );
    return res.rows.map(row => this.toHttpChat(row));
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.allSettled(this.writes);
    try { await this.waitForCommits(); }
    finally { await this.pool.end(); }
  }
}
