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
  stopInput?: SlackThreadInput | GoogleChatInput | TeamsInput;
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
    await store.migrate();
    return store;
  }

  async openUsage(config: CloudUsageConfig, namespace: string, origin: string) {
    const usage = new CloudUsage(this.pool, config, namespace, origin);
    await usage.open();
    return usage;
  }

  private async migrate(): Promise<void> {
    await this.pool.query(`CREATE SCHEMA IF NOT EXISTS dispatch_cloud`);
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
      ADD COLUMN IF NOT EXISTS handoff_pending BOOLEAN NOT NULL DEFAULT FALSE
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
      deferredInputs: row.deferred_inputs ?? [],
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
  ): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO dispatch_cloud.slack_events (event_key, connection_id, thread_key, decision, recipients_json, handoff_pending)
       VALUES ($1, $2, $3, $4, $5, $4 = 'admit') ON CONFLICT (event_key) DO NOTHING`,
      [eventKey, connectionId, threadKey, decision, recipients ? JSON.stringify(recipients) : null],
    );
    return (res.rowCount ?? 0) > 0;
  }

  /** Redelivery can finish a routed handoff until the input reaches the durable thread. */
  async pendingHandoff(eventKey: string, recipient: string | null, editTs?: string): Promise<boolean> {
    const result = await this.pool.query(
      `SELECT 1 FROM dispatch_cloud.slack_events
       WHERE event_key = $1 AND handoff_pending AND decision = 'admit'
         AND ($2::text IS NULL OR recipients_json::jsonb ? $2)
         AND latest_edit_ts IS NOT DISTINCT FROM $3::numeric`,
      [eventKey, recipient, editTs ?? null],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async completeHandoff(eventKey: string, editTs?: string): Promise<void> {
    await this.pool.query(
      `UPDATE dispatch_cloud.slack_events SET handoff_pending = FALSE
       WHERE event_key = $1 AND latest_edit_ts IS NOT DISTINCT FROM $2::numeric`,
      [eventKey, editTs ?? null],
    );
  }

  /** Claim a newer revision against the original receipt, including after restart or out-of-order delivery. */
  async recordSlackEdit(
    messageKey: string, connectionId: string, threadKey: string, editTs: string, bot: string,
    eligibleIfMissing: boolean, explicitlyAddressed: boolean,
  ): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO dispatch_cloud.slack_events AS original
         (event_key, connection_id, thread_key, decision, recipients_json, latest_edit_ts, handoff_pending)
       SELECT $1, $2, $3, 'admit', $4, $5::numeric, TRUE
       WHERE $6 OR EXISTS (SELECT 1 FROM dispatch_cloud.slack_events WHERE event_key = $1 AND decision = 'admit')
       ON CONFLICT (event_key) DO UPDATE
         SET latest_edit_ts = EXCLUDED.latest_edit_ts, decision = 'admit', recipients_json = EXCLUDED.recipients_json, handoff_pending = TRUE
         WHERE ($7 OR original.decision = 'admit')
           AND (original.latest_edit_ts IS NULL OR original.latest_edit_ts < EXCLUDED.latest_edit_ts)`,
      [messageKey, connectionId, threadKey, JSON.stringify([bot]), editTs, eligibleIfMissing, explicitlyAddressed],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async getSlackThreadRoute(teamId: string, channelId: string, threadTs: string): Promise<SlackThreadRouteRecord | undefined> {
    const res = await this.pool.query(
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
    const res = await this.pool.query(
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
    const res = await this.pool.query(
      `SELECT * FROM dispatch_cloud.threads
       WHERE transport = 'slack' AND team_id = $1 AND channel_id = $2 AND thread_ts = $3`,
      [teamId, channelId, threadTs],
    );
    return res.rows.map(row => this.toThread(row));
  }

  async getThread(threadKey: string): Promise<CloudThreadRecord | undefined> {
    const res = await this.pool.query("SELECT * FROM dispatch_cloud.threads WHERE thread_key = $1", [threadKey]);
    return res.rows[0] ? this.toThread(res.rows[0]) : undefined;
  }

  async upsertThread(record: CloudThreadRecord): Promise<void> {
    await this.pool.query(
      `INSERT INTO dispatch_cloud.threads (
        thread_key, transport, connection_id, team_id, channel_id, thread_ts, agent_id, store_prefix,
        active, needs_cancel, cancelled_through, streams_json, input_json, stop_input_json,
        active_worker_id, active_task_id, deferred_inputs, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,NOW())
      ON CONFLICT (thread_key) DO UPDATE SET
        transport = EXCLUDED.transport,
        active = EXCLUDED.active,
        needs_cancel = EXCLUDED.needs_cancel,
        cancelled_through = EXCLUDED.cancelled_through,
        deferred_inputs = EXCLUDED.deferred_inputs,
        input_json = EXCLUDED.input_json,
        stop_input_json = EXCLUDED.stop_input_json,
        active_worker_id = EXCLUDED.active_worker_id,
        active_task_id = EXCLUDED.active_task_id,
        updated_at = NOW()`,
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
      ],
    );
  }

  async updateThreadStream(threadKey: string, key: string, ts: string, done?: boolean): Promise<void> {
    if (done) {
      await this.pool.query(
        `UPDATE dispatch_cloud.threads
         SET streams_json = (COALESCE(NULLIF(streams_json, '')::jsonb, '{}'::jsonb) - $2::text)::text,
             updated_at = NOW()
         WHERE thread_key = $1`,
        [threadKey, key],
      );
      return;
    }
    await this.pool.query(
      `UPDATE dispatch_cloud.threads
       SET streams_json = jsonb_set(COALESCE(NULLIF(streams_json, '')::jsonb, '{}'::jsonb), ARRAY[$2::text], to_jsonb($3::text), true)::text,
           updated_at = NOW()
       WHERE thread_key = $1`,
      [threadKey, key, ts],
    );
  }

  async listRecoverableThreads(): Promise<CloudThreadRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM dispatch_cloud.threads WHERE active = TRUE OR needs_cancel = TRUE ORDER BY updated_at ASC`,
    );
    return res.rows.map(row => this.toThread(row));
  }

  async listThreadsByStorePrefix(storePrefix: string): Promise<CloudThreadRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM dispatch_cloud.threads WHERE store_prefix = $1`,
      [storePrefix],
    );
    return res.rows.map(row => this.toThread(row));
  }

  async recordSessionOpen(workerId: string, storeId: string, sessionId: string, taskId: string | null, threadKey: string): Promise<void> {
    await this.pool.query(
      `INSERT INTO dispatch_cloud.worker_sessions (worker_id, store_id, session_id, task_id, thread_key, closed, requires_release, updated_at)
       VALUES ($1, $2, $3, $4, $5, FALSE, TRUE, NOW())
       ON CONFLICT (worker_id, store_id, session_id) DO UPDATE SET
         requires_release = TRUE,
         task_id = COALESCE(EXCLUDED.task_id, dispatch_cloud.worker_sessions.task_id),
         thread_key = COALESCE(EXCLUDED.thread_key, dispatch_cloud.worker_sessions.thread_key),
         updated_at = NOW()`,
      [workerId, storeId, sessionId, taskId, threadKey],
    );
  }

  async recordSessionClosed(workerId: string, storeId: string, sessionId: string): Promise<void> {
    await this.pool.query(
      `UPDATE dispatch_cloud.worker_sessions SET closed = TRUE, updated_at = NOW()
       WHERE worker_id = $1 AND store_id = $2 AND session_id = $3`,
      [workerId, storeId, sessionId],
    );
  }

  // Older coordinators retained task IDs after shutdown. Match the exact native
  // close receipts for both the index and the conversation, never just an empty
  // list of open sessions or a historical close for another executor.
  async closedLegacyHttpOwner(record: CloudHttpChatRecord, index: string, chat: string): Promise<boolean> {
    const result = await this.pool.query(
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
    const res = await this.pool.query(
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
    const res = await this.pool.query(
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
    const res = await this.pool.query(
      "SELECT * FROM dispatch_cloud.schedules WHERE agent_id = $1 AND schedule_id = $2",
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
    await this.pool.query(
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
  }

  async getHttpChat(chatId: string): Promise<CloudHttpChatRecord | undefined> {
    const res = await this.pool.query("SELECT * FROM dispatch_cloud.http_chats WHERE chat_id = $1", [chatId]);
    return res.rows[0] ? this.toHttpChat(res.rows[0]) : undefined;
  }

  async findHttpChat(agentId: string, chatKey: string): Promise<CloudHttpChatRecord | undefined> {
    const res = await this.pool.query(
      "SELECT * FROM dispatch_cloud.http_chats WHERE agent_id = $1 AND chat_key = $2",
      [agentId, chatKey],
    );
    return res.rows[0] ? this.toHttpChat(res.rows[0]) : undefined;
  }

  /** Reserve once. An existing binding is immutable, including the absence of an origin. */
  async upsertHttpChat(record: CloudHttpChatRecord): Promise<void> {
    const result = await this.pool.query(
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
    const result = await this.pool.query(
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
    const result = await this.pool.query(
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
    const res = await this.pool.query(
      `SELECT * FROM dispatch_cloud.http_chats WHERE (active OR needs_cancel) AND creating_namespace IS NULL ORDER BY updated_at ASC`,
    );
    return res.rows.map(row => this.toHttpChat(row));
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
