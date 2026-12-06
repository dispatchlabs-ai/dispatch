import type { StorageReply, StorageRequest } from "@dispatch/remote";
import type { GatewayAliases } from "@dispatch/runner/gateway";
import type { SlackApiMethod, SlackConfig, SlackThreadInput } from "@dispatch/slack";
import type { AgentSchedule, Artifact } from "@dispatch/runner";
import type { CallToolResult } from "@earendil-works/pi-mcp";
import type { CloudMcpToolSpec } from "./cloud-mcp.js";

export interface SlackWorkerAssignment {
  kind?: "slack";
  assignmentId: string;
  threadKey: string;
  connectionId: string;
  storePrefix: string;
  agent: string;
  thread: SlackThreadInput;
  slackConfig: SlackConfig;
  cancelPending: boolean;
  gatewayAliases?: GatewayAliases;
  mcpTools: CloudMcpToolSpec[];
  idleMs: number;
  namespace?: string;
}

export interface ScheduleWorkerAssignment {
  kind: "schedule";
  assignmentId: string;
  threadKey: string;
  storePrefix: string;
  agent: string;
  schedule: AgentSchedule;
  scheduledAt: number;
  gatewayAliases?: GatewayAliases;
  mcpTools: CloudMcpToolSpec[];
  idleMs: number;
  namespace?: string;
}

export type WorkerAssignment = SlackWorkerAssignment | ScheduleWorkerAssignment;

export type CoordinatorToWorkerMessage =
  | { type: "assign"; assignment: WorkerAssignment }
  | { type: "receive"; id: string; input: SlackThreadInput }
  | { type: "cancel"; id: string }
  | { type: "storage-reply"; id: string; reply: StorageReply }
  | { type: "artifact-reply"; id: string; ok: boolean; artifact?: Artifact; bytes?: string; error?: string }
  | { type: "slack-api-reply"; id: string; ok: boolean; result?: unknown; error?: string; code?: string; retryAfter?: number }
  | { type: "mcp-reply"; id: string; ok: boolean; result?: CallToolResult; error?: string }
  | { type: "event-saved"; eventId: string };

export type WorkerToCoordinatorMessage =
  | { type: "ready-pool"; workerId: string }
  | { type: "assigned"; assignmentId: string }
  | { type: "result"; id: string; ok: boolean; result?: unknown; error?: string }
  | { type: "storage"; id: string; agent: string; chat?: string; request: StorageRequest }
  | { type: "artifact-put"; id: string; agent: string; chat?: number; conversationId: number; artifact: Artifact; bytes: string }
  | { type: "artifact-get"; id: string; agent: string; chat?: number; conversationId: number; artifactId: string }
  | { type: "slack-api"; id: string; method: SlackApiMethod; args: Record<string, unknown> }
  | { type: "mcp-call"; id: string; server: string; toolName: string; args: Record<string, unknown> }
  | { type: "stream"; eventId: string; key: string; ts: string; done?: boolean }
  | { type: "idle"; key: string }
  | { type: "schedule-done"; agent: string; scheduleId: string; runKey: string; ok: boolean; error?: string }
  | { type: "closing" };
