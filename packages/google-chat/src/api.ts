import { createHash, createPrivateKey, sign } from "node:crypto";

export type GoogleCredentials = {
  type: "service_account"; project_id: string; client_email: string; private_key: string;
};
export class GoogleApiError extends Error {
  constructor(readonly status: number, readonly retryAfter: number) {
    super(`Google API request failed (HTTP ${status}).`);
  }
}
const chatScope = "https://www.googleapis.com/auth/chat.bot";
const pubsubScope = "https://www.googleapis.com/auth/pubsub";
export const messageId = (key: string) => `client-${createHash("sha256").update(key).digest("hex").slice(0, 56)}`;

const verifiedSenders = new WeakMap<GoogleChatApi, string>();

/** Credentials are host-owned and never enter native conversation records. */
export class GoogleChatApi {
  private tokens = new Map<string, { value: string; expires: number }>();
  private refreshing = new Map<string, Promise<string>>();
  private key;
  private verifySender: boolean;
  constructor(readonly credentials: GoogleCredentials, options?: { verifySender?: boolean }) {
    if (credentials.type !== "service_account" || !credentials.project_id ||
        !credentials.client_email?.endsWith(".iam.gserviceaccount.com"))
      throw new Error("Google Chat requires a project service account.");
    this.key = createPrivateKey(credentials.private_key);
    this.verifySender = Boolean(options?.verifySender);
  }
  private async token(scope: string): Promise<string> {
    const saved = this.tokens.get(scope);
    if (saved && saved.expires > Date.now() + 60_000) return saved.value;
    let pending = this.refreshing.get(scope);
    if (!pending) {
      pending = (async () => {
        const now = Math.floor(Date.now() / 1000);
        const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
        const body = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
          iss: this.credentials.client_email, scope, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
        })}`;
        const assertion = `${body}.${sign("RSA-SHA256", Buffer.from(body), this.key).toString("base64url")}`;
        const response = await fetch("https://oauth2.googleapis.com/token", { method: "POST",
          body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
          signal: AbortSignal.timeout(30_000) });
        if (!response.ok) throw new GoogleApiError(response.status, 30_000);
        const result = await response.json() as { access_token: string; expires_in: number };
        if (!result.access_token || !Number.isFinite(result.expires_in)) throw new Error("Invalid Google token response.");
        this.tokens.set(scope, { value: result.access_token, expires: Date.now() + result.expires_in * 1000 });
        return result.access_token;
      })();
      this.refreshing.set(scope, pending);
      void pending.finally(() => this.refreshing.delete(scope)).catch(() => {});
    }
    return pending;
  }
  private async request<T>(api: "chat" | "pubsub", path: string, method = "GET", body?: unknown, signal?: AbortSignal): Promise<T> {
    const scope = api === "chat" ? chatScope : pubsubScope;
    const response = await fetch(`https://${api}.googleapis.com/v1/${path}`, {
      method, headers: { Authorization: `Bearer ${await this.token(scope)}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      if (response.status === 401) this.tokens.delete(scope);
      const retry = Number(response.headers.get("retry-after"));
      throw new GoogleApiError(response.status, retry > 0 ? retry * 1000 : 30_000);
    }
    return await response.json() as T;
  }
  async verify(subscription: string) {
    const result = await this.request<{ name: string; topic: string }>("pubsub", subscription);
    if (result.name !== subscription || !result.topic.startsWith(`projects/${this.credentials.project_id}/topics/`))
      throw new Error("Google Chat subscription belongs to another project.");
  }
  pull(subscription: string, signal: AbortSignal) {
    return this.request<{ receivedMessages?: { ackId: string; message: { data: string; messageId: string } }[] }>(
      "pubsub", `${subscription}:pull`, "POST", { maxMessages: 100 }, signal);
  }
  acknowledge(subscription: string, ackIds: string[], signal?: AbortSignal) {
    return this.request("pubsub", `${subscription}:acknowledge`, "POST", { ackIds }, signal);
  }
  async message(space: string, thread: string, text: string, key: string, edit = false, signal?: AbortSignal) {
    if (this.verifySender && !edit) {
      for (let attempt = 0; attempt < 2; attempt++) {
        const tag = createHash("sha256").update(JSON.stringify([
          "dispatch-chat-reply-v1", this.credentials.project_id, space, thread, key, text, attempt,
        ])).digest("hex");
        const id = `client-${tag.slice(0, 56)}`;
        const requestId = `${tag.slice(0, 8)}-${tag.slice(8, 12)}-4${tag.slice(13, 16)}-8${tag.slice(17, 20)}-${tag.slice(20, 32)}`;
        const name = `${space}/messages/${id}`;
        try {
          const path = `${space}/messages?messageId=${id}&requestId=${requestId}&messageReplyOption=REPLY_MESSAGE_OR_FAIL`;
          const posted = await this.request<{
            name?: string;
            thread?: { name?: string };
            sender?: { type?: string; name?: string };
          }>("chat", path, "POST", { text, thread: { name: thread } }, signal);
          if (!posted?.name?.startsWith(`${space}/messages/`) || posted.thread?.name !== thread)
            throw new Error("Google Chat returned an unexpected destination.");
          if (posted.sender?.type === "BOT" && posted.sender.name) verifiedSenders.set(this, posted.sender.name);
          return name;
        } catch (error) {
          if (!(error instanceof GoogleApiError) || error.status !== 409) throw error;
          const prior = await this.request<{
            name?: string;
            clientAssignedMessageId?: string;
            thread?: { name?: string };
            sender?: { type?: string; name?: string };
            deleteTime?: string;
            text?: string;
          }>("chat", name, "GET", undefined, signal);
          // A cold client must not assume that a matching bot is itself or repost.
          if (!verifiedSenders.has(this) || !prior.sender?.name)
            throw new Error("Google Chat sender identity not yet verified; retry with the same request ID.");
          if (
            prior.sender.type === "BOT" &&
            prior.sender.name === verifiedSenders.get(this) &&
            prior.clientAssignedMessageId === id &&
            prior.thread?.name === thread &&
            prior.name?.startsWith(`${space}/messages/`) &&
            !prior.deleteTime &&
            prior.text === text
          ) return name;
        }
      }
      throw new Error("Unverified Google Chat conflict; keep delivery pending.");
    }
    const id = messageId(key);
    const name = `${space}/messages/${id}`;
    const body = { text, thread: { name: thread } };
    try {
      await this.request("chat", `${space}/messages?messageId=${id}&messageReplyOption=REPLY_MESSAGE_OR_FAIL`, "POST", body, signal);
    } catch (error) {
      if (!(error instanceof GoogleApiError) || error.status !== 409) throw error;
      // Client-assigned IDs reconcile an uncertain post without duplicate replies.
      if (edit) {
        await this.request("chat", `${name}?updateMask=text`, "PATCH", { text }, signal);
      } else {
        const existing = await this.request<{
          clientAssignedMessageId?: string;
          thread?: { name?: string };
          sender?: { type?: string };
          deleteTime?: string;
          text?: string;
        }>("chat", name, "GET", undefined, signal);
        if (
          (existing.clientAssignedMessageId && existing.clientAssignedMessageId !== id) ||
          existing.thread?.name !== thread ||
          (existing.sender?.type && existing.sender.type !== "BOT") ||
          Boolean(existing.deleteTime) ||
          existing.text !== text
        ) {
          throw new Error(`Google Chat 409 conflict receipt mismatch for ${name}.`);
        }
      }
    }
    return name;
  }
  async stopMessage(name: string, thread: string, signal?: AbortSignal) {
    try { await this.request("chat", `${name}?updateMask=text`, "PATCH", { text: "Stopped." }, signal); }
    catch (error) {
      if (!(error instanceof GoogleApiError) || error.status !== 404) throw error;
      const [space, id] = name.split("/messages/");
      try {
        await this.request("chat", `${space}/messages?messageId=${id}&messageReplyOption=REPLY_MESSAGE_OR_FAIL`, "POST",
          { text: "Stopped.", thread: { name: thread } }, signal);
      } catch (error) {
        if (!(error instanceof GoogleApiError) || error.status !== 409) throw error;
        await this.request("chat", `${name}?updateMask=text`, "PATCH", { text: "Stopped." }, signal);
      }
    }
  }
  async deleteMessage(name: string, signal?: AbortSignal) {
    try { await this.request("chat", name, "DELETE", undefined, signal); }
    catch (error) { if (!(error instanceof GoogleApiError) || error.status !== 404) throw error; }
  }
}

export type GoogleChatApiMethod = "message" | "stopMessage" | "deleteMessage";

export type GoogleChatRelayApi = Pick<GoogleChatApi, "message" | "stopMessage" | "deleteMessage">;

export function createGoogleChatApiRelay(
  call: (method: GoogleChatApiMethod, args: Record<string, unknown>) => Promise<unknown>,
): GoogleChatRelayApi {
  return {
    message(space: string, thread: string, text: string, key: string, edit = false) {
      return call("message", { space, thread, text, key, edit }) as Promise<string>;
    },
    stopMessage(name: string, thread: string) {
      return call("stopMessage", { name, thread }) as Promise<void>;
    },
    deleteMessage(name: string) {
      return call("deleteMessage", { name }) as Promise<void>;
    },
  };
}

/** The API limit includes JSON bytes. Never split a Unicode code point. */
export function messageChunk(text: string, offset: number, thread: string): string {
  let result = "";
  let bytes = Buffer.byteLength(JSON.stringify({ text: "", thread: { name: thread } }));
  for (const point of text.slice(offset)) {
    const size = Buffer.byteLength(JSON.stringify(point)) - 2;
    if (bytes + size > 32_000) break;
    result += point; bytes += size;
  }
  return result;
}
