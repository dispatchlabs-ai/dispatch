import type { IncomingMessage } from "node:http";
import type { StorageReply, StorageRequest } from "@dispatch/remote";
import type { GatewayAliases } from "@dispatch/runner/gateway";
import type { SlackApiMethod, SlackConfig, SlackThreadInput } from "@dispatch/slack";
import type { GoogleChatApiMethod, GoogleChatConfig, GoogleChatInput } from "@dispatch/google-chat";
import type { ServiceUrlValidationOptions, TeamsApiMethod, TeamsConfig, TeamsInput } from "@dispatch/teams";
import type { AgentSchedule, Artifact } from "@dispatch/runner";
import type { CallToolResult } from "@earendil-works/pi-mcp";
import type { CloudMcpToolSpec } from "./cloud-mcp.js";
import type { WorkspaceSyncConfig } from "./cloud-workspace-sync.js";

export const MAX_MODEL_REQUEST_BYTES = 64 * 1024 * 1024;

export async function readBoundedBody(incoming: IncomingMessage, maxBytes: number): Promise<Buffer<ArrayBuffer> | null> {
  const declared = incoming.headers["content-length"];
  if (declared !== undefined) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      incoming.pause();
      return null;
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of incoming) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      incoming.pause();
      return null;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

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
  workspaceSync?: WorkspaceSyncConfig;
}

export interface GoogleChatWorkerAssignment {
  kind: "google-chat";
  assignmentId: string;
  threadKey: string;
  connectionId: string;
  storePrefix: string;
  agent: string;
  thread: GoogleChatInput;
  googleChatConfig: GoogleChatConfig;
  cancelPending: boolean;
  gatewayAliases?: GatewayAliases;
  mcpTools: CloudMcpToolSpec[];
  idleMs: number;
  namespace?: string;
  workspaceSync?: WorkspaceSyncConfig;
}

export interface TeamsWorkerAssignment {
  kind: "teams";
  assignmentId: string;
  threadKey: string;
  connectionId: string;
  storePrefix: string;
  agent: string;
  thread: TeamsInput;
  teamsConfig: TeamsConfig;
  serviceUrlOptions?: ServiceUrlValidationOptions;
  cancelPending: boolean;
  gatewayAliases?: GatewayAliases;
  mcpTools: CloudMcpToolSpec[];
  idleMs: number;
  namespace?: string;
  workspaceSync?: WorkspaceSyncConfig;
}

export interface HttpChatWorkerAssignment {
  kind: "http-chat";
  assignmentId: string;
  threadKey: string;
  chatId: string;
  storePrefix: string;
  agent: string;
  chatKey: string;
  gatewayAliases?: GatewayAliases;
  mcpTools: CloudMcpToolSpec[];
  idleMs: number;
  namespace?: string;
  workspaceSync?: WorkspaceSyncConfig;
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
  workspaceSync?: WorkspaceSyncConfig;
}

export type CloudHttpCommand =
  | { method: "create"; agent: string; key: string; source?: string; title?: string; origin?: Record<string, unknown> }
  | { method: "find"; agent: string; key: string }
  | { method: "send"; id: string; text: string; requestId: string; mode?: "followUp" | "steer"; source?: string }
  | { method: "receipt"; id: string; submissionId: number }
  | { method: "snapshot"; id: string }
  | { method: "stop"; id: string };

export type WorkerAssignment =
  | SlackWorkerAssignment
  | GoogleChatWorkerAssignment
  | TeamsWorkerAssignment
  | HttpChatWorkerAssignment
  | ScheduleWorkerAssignment;

export type CoordinatorToWorkerMessage =
  | { type: "assign"; assignment: WorkerAssignment }
  | { type: "receive"; id: string; input: SlackThreadInput }
  | { type: "receive-google-chat"; id: string; input: GoogleChatInput }
  | { type: "receive-teams"; id: string; input: TeamsInput }
  | { type: "http-command"; id: string; command: CloudHttpCommand }
  | { type: "cancel"; id: string }
  | { type: "close"; id: string }
  | { type: "storage-reply"; id: string; reply: StorageReply }
  | { type: "artifact-reply"; id: string; ok: boolean; artifact?: Artifact; bytes?: string; error?: string }
  | { type: "slack-api-reply"; id: string; ok: boolean; result?: unknown; error?: string; code?: string; retryAfter?: number }
  | { type: "google-chat-api-reply"; id: string; ok: boolean; result?: unknown; error?: string; status?: number; retryAfter?: number }
  | { type: "teams-api-reply"; id: string; ok: boolean; result?: unknown; error?: string; status?: number; retryAfter?: number }
  | { type: "mcp-reply"; id: string; ok: boolean; result?: CallToolResult; error?: string }
  | { type: "event-saved"; eventId: string };

export type WorkerToCoordinatorMessage =
  | { type: "ready-pool"; workerId: string; gracefulClose?: boolean }
  | { type: "assigned"; assignmentId: string }
  | { type: "assign-failed"; assignmentId: string; error: string }
  | { type: "result"; id: string; ok: boolean; result?: unknown; error?: string; status?: number }
  | { type: "storage"; id: string; agent: string; chat?: string; request: StorageRequest }
  | { type: "artifact-put"; id: string; agent: string; chat?: number; conversationId: number; artifact: Artifact; bytes: string }
  | { type: "artifact-get"; id: string; agent: string; chat?: number; conversationId: number; artifactId: string }
  | { type: "slack-api"; id: string; method: SlackApiMethod; args: Record<string, unknown> }
  | { type: "google-chat-api"; id: string; method: GoogleChatApiMethod; args: Record<string, unknown> }
  | { type: "teams-api"; id: string; method: TeamsApiMethod; args: Record<string, unknown> }
  | { type: "mcp-call"; id: string; server: string; toolName: string; args: Record<string, unknown> }
  | { type: "stream"; eventId: string; key: string; ts: string; done?: boolean }
  | { type: "idle"; key: string }
  | { type: "schedule-done"; agent: string; scheduleId: string; runKey: string; ok: boolean; error?: string }
  | { type: "closing" };
