import type { AttachmentFile, ChatToolCall, ChatTurn } from "@dispatch/runner";
export type { AttachmentFile, ChatToolCall as ToolCall } from "@dispatch/runner";
// Presentation projection of Dispatch's Chat and ChatSnapshot, not an execution model.
export interface Capabilities { create?: boolean; attachments?: boolean; artifacts?: boolean }
export interface Agent {
  capabilities?: Capabilities;
  id: string;
  description: string;
}
export interface InputReceipt {
  chatId: string;
  requestId: string;
  submissionId: number;
  status: ChatTurn["status"];
}
export interface CurrentUser {
  inputReceipts?: true;
  authenticated: boolean;
  handle?: string;
  userId?: string;
  name?: string;
  role?: "user" | "operator";
  authMode: "none" | "local" | "session" | "basic" | "proxy" | "custom";
  canSignOut: boolean;
  dictation?: "gpt-live-transcribe";
  dictationAudio?: true;
}
export interface InboxQuestion { id: string; text: string; recommendation?: string; at?: number }
export interface Chat {
  inbox?: "archived" | "needs_input" | "blocked";
  questions?: InboxQuestion[];
  activity?: "working" | "waiting" | "suspended" | "idle" | "unanswered" | "unavailable";
  capabilities?: Capabilities;
  id: string;
  agent: string;
  conversationId: number;
  title: string;
  nativeTitle?: string;
  source: string;
  createdAt: string;
  sourceLabel?: string;
  /** Exact schedule identity when retained by the host. */
  scheduleId?: string;
  session?: string;
  /** Owning conversation of a task-run worker. Workers are observable, not steerable. */
  parentId?: string;
  /** Native transport that started an indexed chat; absent for unindexed conversations. */
  transport?: string;
  /** Whether this Web installation can currently send to the conversation. */
  addressable?: boolean;
  ownerUserId?: string;
  visibility?: "private" | "shared";
  participants?: string[];
}
export interface ChatMessage {
  provenance: "user" | "agent" | "runtime";
  id: string;
  role: string;
  text: string;
  at?: number;
  /** A retained aborted assistant entry, not a completed answer. */
  interrupted?: boolean;
  commentary?: string;
  thinking?: string;
  author?: string;
  userId?: string;
  background?: boolean;
  /** A background reply's supporting material, shown collapsed under its text. */
  details?: { label: string; text: string };
  error?: string;
  attachments?: AttachmentFile[];
  artifacts?: {
    id: string;
    name: string;
    mimeType: string;
    size: number;
    sha256: string;
    createdAt: string;
  }[];
}
export interface SourceStatus {
  id: string;
  label: string;
  path?: string;
  issues: string[];
}
export interface SidebarSnapshot { avatars?: string[]; agents: Agent[]; chats: Chat[]; sources: SourceStatus[] }
export interface Snapshot {
  activity?: Chat["activity"];
  turns?: ChatTurn[];
  toolCalls?: ChatToolCall[];
  observation?: string;
  /** Why sending is unavailable; readOnlyReason carries the display sentence. */
  readOnly?: "worker" | "internal" | "owner" | "unavailable";
  readOnlyReason?: string;
  chat: Chat;
  messages: ChatMessage[];
  running: boolean;
  queued: number;
  partial: string;
  partialThinking?: string;
  tools: string[];
  error: string | null;
  demo: boolean;
  background: boolean;
  retry?: { attempt: number; at: number; error: string };
}
