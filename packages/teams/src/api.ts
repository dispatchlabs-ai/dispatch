import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";

export type TeamsCredentials = {
  /** Azure Bot / Microsoft Entra Application (client) ID. */
  clientId: string;
  /** Microsoft Entra client secret for Bot Framework OAuth2 client_credentials. */
  clientSecret: string;
  /**
   * Entra tenant ID for SingleTenant Azure Bot registrations.
   * Omit or set to "botframework.com" for MultiTenant bot registrations.
   */
  tenantId?: string;
};

export class TeamsApiError extends Error {
  constructor(readonly status: number, readonly retryAfter: number, detail?: string) {
    super(detail ? `Teams API request failed (HTTP ${status}): ${detail}` : `Teams API request failed (HTTP ${status}).`);
  }
}

// The Connector never received this request, even if the token endpoint timed out.
export class TeamsTokenError extends TeamsApiError {}

export class TeamsAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TeamsAuthError";
  }
}

const TRUSTED_SERVICE_HOST_SUFFIXES = [
  ".botframework.com",
  ".trafficmanager.net",
  ".teams.microsoft.com",
  ".botframework.azure.us",
  ".botframework.azure.cn",
];

const DEFAULT_OPENID_CONFIG_URLS = [
  "https://login.botframework.com/v1/.well-known/openidconfiguration",
  "https://login.microsoftonline.com/botframework.com/v2.0/.well-known/openid-configuration",
];

const DEFAULT_TRUSTED_ISSUERS = new Set([
  "https://api.botframework.com",
  "https://api.botframework.us",
  "https://sts.windows.net/d6d49420-f39b-4df7-a1dc-d59a935871db/",
  "https://login.microsoftonline.com/d6d49420-f39b-4df7-a1dc-d59a935871db/v2.0",
  "https://sts.windows.net/f8cdef31-a31e-4b4a-93e4-5f571e91255a/",
  "https://login.microsoftonline.com/f8cdef31-a31e-4b4a-93e4-5f571e91255a/v2.0",
]);

export type ServiceUrlValidationOptions = {
  /** Additional exact hostnames permitted (primarily for controlled test harnesses). */
  allowedHosts?: readonly string[];
  /** Allow plain HTTP service URLs for local unit/integration tests only. */
  allowInsecureHttp?: boolean;
};

/**
 * Normalize and SSRF-validate a Microsoft Teams Bot Framework serviceUrl.
 * Rejects non-HTTPS URLs, embedded credentials, query strings, fragments,
 * and hostnames outside official Microsoft Bot Framework / Teams domains.
 */
export function validateTeamsServiceUrl(raw: string, options?: ServiceUrlValidationOptions): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new TeamsAuthError("Missing Teams serviceUrl.");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new TeamsAuthError("Invalid Teams serviceUrl.");
  }
  if (parsed.protocol !== "https:" && !(options?.allowInsecureHttp && parsed.protocol === "http:")) {
    throw new TeamsAuthError("Teams serviceUrl must use HTTPS.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new TeamsAuthError("Teams serviceUrl must not include credentials, query parameters, or fragments.");
  }
  const host = parsed.hostname.toLowerCase();
  const extraAllowed = new Set((options?.allowedHosts ?? []).map(h => h.toLowerCase()));
  const trusted =
    extraAllowed.has(host) ||
    TRUSTED_SERVICE_HOST_SUFFIXES.some(suffix => host.endsWith(suffix) && host.length > suffix.length);
  if (!trusted) {
    throw new TeamsAuthError(`Untrusted Teams serviceUrl host: ${host}.`);
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

export type TeamsTokenVerifierOptions = {
  clientId: string;
  tenantId?: string;
  /** Override OpenID Connect discovery URLs (e.g. for tests or sovereign clouds). */
  openIdConfigUrls?: readonly string[];
  /** Additional trusted JWT issuer strings. */
  trustedIssuers?: readonly string[];
  /** Custom JWKS key loader for deterministic testing without network calls. */
  loadJwks?: () => Promise<readonly JsonWebKey[]>;
  /** Clock skew tolerance in seconds (default 300). */
  clockSkewSeconds?: number;
  /** Clock source in milliseconds (default Date.now). */
  nowMs?: () => number;
  serviceUrlOptions?: ServiceUrlValidationOptions;
};

export interface VerifiedTeamsToken {
  iss: string;
  aud: string | string[];
  serviceUrl?: string;
  exp: number;
  nbf?: number;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> {
  const raw = Buffer.from(segment, "base64url").toString("utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TeamsAuthError("Malformed JWT segment.");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Verifies inbound Microsoft Bot Framework / Entra RS256 bearer tokens using
 * Microsoft's OpenID Connect JWKS metadata with automatic key-rotation refresh.
 */
export class TeamsTokenVerifier {
  private readonly clientId: string;
  private readonly issuers: Set<string>;
  private readonly openIdUrls: string[];
  private readonly loadJwksOverride?: () => Promise<readonly JsonWebKey[]>;
  private readonly clockSkewSec: number;
  private readonly nowMs: () => number;
  private readonly serviceUrlOptions?: ServiceUrlValidationOptions;

  private keys = new Map<string, KeyObject>();
  private fetchedAt = 0;
  private refreshing: Promise<void> | null = null;

  constructor(options: TeamsTokenVerifierOptions) {
    if (!options.clientId?.trim()) {
      throw new Error("TeamsTokenVerifier requires clientId.");
    }
    this.clientId = options.clientId.trim();
    this.issuers = new Set(DEFAULT_TRUSTED_ISSUERS);
    if (options.tenantId && options.tenantId !== "botframework.com" && options.tenantId !== "common") {
      const tid = options.tenantId.trim();
      this.issuers.add(`https://sts.windows.net/${tid}/`);
      this.issuers.add(`https://login.microsoftonline.com/${tid}/v2.0`);
    }
    for (const iss of options.trustedIssuers ?? []) {
      if (iss.trim()) this.issuers.add(iss.trim());
    }
    this.openIdUrls = options.openIdConfigUrls
      ? [...options.openIdConfigUrls]
      : [
          ...DEFAULT_OPENID_CONFIG_URLS,
          ...(options.tenantId && options.tenantId !== "botframework.com" && options.tenantId !== "common"
            ? [`https://login.microsoftonline.com/${encodeURIComponent(options.tenantId.trim())}/v2.0/.well-known/openid-configuration`]
            : []),
        ];
    this.loadJwksOverride = options.loadJwks;
    this.clockSkewSec = options.clockSkewSeconds ?? 300;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.serviceUrlOptions = options.serviceUrlOptions;
  }

  private async refreshKeys(force = false): Promise<void> {
    const now = this.nowMs();
    if (!force && this.keys.size > 0 && now - this.fetchedAt < 24 * 60 * 60 * 1000) return;
    if (force && this.fetchedAt > 0 && now - this.fetchedAt < 60_000) return;
    if (!this.refreshing) {
      this.refreshing = (async () => {
        const collected: JsonWebKey[] = [];
        if (this.loadJwksOverride) {
          collected.push(...(await this.loadJwksOverride()));
        } else {
          for (const metadataUrl of this.openIdUrls) {
            try {
              const metaRes = await fetch(metadataUrl, { signal: AbortSignal.timeout(15_000) });
              if (!metaRes.ok) continue;
              const meta = (await metaRes.json()) as { jwks_uri?: string };
              if (!meta.jwks_uri || !meta.jwks_uri.startsWith("https://")) continue;
              const jwksRes = await fetch(meta.jwks_uri, { signal: AbortSignal.timeout(15_000) });
              if (!jwksRes.ok) continue;
              const jwks = (await jwksRes.json()) as { keys?: JsonWebKey[] };
              if (Array.isArray(jwks.keys)) collected.push(...jwks.keys);
            } catch {
              // Continue collecting from remaining configured OpenID providers.
            }
          }
        }
        const next = new Map<string, KeyObject>();
        for (const jwk of collected) {
          const kid = (jwk as { kid?: unknown }).kid;
          if (typeof kid !== "string" || !kid) continue;
          if (jwk.kty !== "RSA") continue;
          try {
            next.set(kid, createPublicKey({ key: jwk, format: "jwk" }));
          } catch {
            // Skip malformed key entries without dropping valid signing keys.
          }
        }
        if (next.size === 0) {
          throw new TeamsAuthError("Unable to load Microsoft Bot Framework signing keys.");
        }
        this.keys = next;
        this.fetchedAt = this.nowMs();
      })().finally(() => {
        this.refreshing = null;
      });
    }
    await this.refreshing;
  }

  async verifyAuthorization(authHeader: string | undefined, expectedServiceUrl?: string): Promise<VerifiedTeamsToken> {
    if (!authHeader || typeof authHeader !== "string") {
      throw new TeamsAuthError("Missing Authorization header.");
    }
    const match = /^Bearer\s+([^\s]+)$/i.exec(authHeader.trim());
    if (!match) {
      throw new TeamsAuthError("Authorization header must use Bearer scheme.");
    }
    const token = match[1]!;
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some(p => !p)) {
      throw new TeamsAuthError("Malformed JWT.");
    }
    const [rawHeader, rawPayload, rawSig] = parts as [string, string, string];
    let header: Record<string, unknown>;
    let payload: Record<string, unknown>;
    try {
      header = decodeBase64UrlJson(rawHeader);
      payload = decodeBase64UrlJson(rawPayload);
    } catch {
      throw new TeamsAuthError("Invalid JWT encoding.");
    }
    if (header.alg !== "RS256") {
      throw new TeamsAuthError(`Unsupported JWT algorithm: ${String(header.alg)}.`);
    }
    const kid = typeof header.kid === "string" ? header.kid.trim() : "";
    if (!kid) {
      throw new TeamsAuthError("JWT header is missing kid.");
    }

    const iss = typeof payload.iss === "string" ? payload.iss.trim() : "";
    if (!iss || !this.issuers.has(iss)) {
      throw new TeamsAuthError(`Untrusted JWT issuer: ${iss || "missing"}.`);
    }

    const aud = payload.aud;
    const audValid =
      aud === this.clientId ||
      (Array.isArray(aud) && aud.some(entry => entry === this.clientId));
    if (!audValid) {
      throw new TeamsAuthError("JWT audience does not match Teams bot clientId.");
    }

    const nowSec = Math.floor(this.nowMs() / 1000);
    const exp = typeof payload.exp === "number" ? payload.exp : NaN;
    if (!Number.isFinite(exp) || nowSec > exp + this.clockSkewSec) {
      throw new TeamsAuthError("JWT has expired.");
    }
    if (payload.nbf !== undefined) {
      const nbf = typeof payload.nbf === "number" ? payload.nbf : NaN;
      if (!Number.isFinite(nbf) || nowSec + this.clockSkewSec < nbf) {
        throw new TeamsAuthError("JWT is not yet valid.");
      }
    }

    let claimServiceUrl: string | undefined;
    if (typeof payload.serviceurl === "string" && payload.serviceurl.trim()) {
      claimServiceUrl = validateTeamsServiceUrl(payload.serviceurl, this.serviceUrlOptions);
      if (expectedServiceUrl) {
        const normalizedExpected = validateTeamsServiceUrl(expectedServiceUrl, this.serviceUrlOptions);
        if (claimServiceUrl.toLowerCase() !== normalizedExpected.toLowerCase()) {
          throw new TeamsAuthError("JWT serviceurl claim does not match activity serviceUrl.");
        }
      }
    }

    await this.refreshKeys(false);
    let key = this.keys.get(kid);
    if (!key) {
      await this.refreshKeys(true);
      key = this.keys.get(kid);
    }
    if (!key) {
      throw new TeamsAuthError(`Unknown JWT signing key: ${kid}.`);
    }

    const verified = verify(
      "RSA-SHA256",
      Buffer.from(`${rawHeader}.${rawPayload}`, "utf8"),
      key,
      Buffer.from(rawSig, "base64url"),
    );
    if (!verified) {
      throw new TeamsAuthError("JWT signature verification failed.");
    }

    return {
      iss,
      aud: aud as string | string[],
      ...(claimServiceUrl ? { serviceUrl: claimServiceUrl } : {}),
      exp,
      ...(typeof payload.nbf === "number" ? { nbf: payload.nbf } : {}),
    };
  }
}

export type TeamsApiOptions = {
  /** Override OAuth token endpoint (primarily for controlled unit tests). */
  tokenUrl?: string;
  serviceUrlOptions?: ServiceUrlValidationOptions;
};

/**
 * Host-owned Microsoft Bot Framework Connector REST API client.
 * Credentials remain inside the host/coordinator and never enter worker containers
 * or native conversation records.
 */
export class TeamsApi {
  private cachedToken: { value: string; expires: number } | null = null;
  private refreshing: Promise<string> | null = null;
  private readonly tokenUrl: string;
  private readonly serviceUrlOptions?: ServiceUrlValidationOptions;

  constructor(readonly credentials: TeamsCredentials, options?: TeamsApiOptions) {
    if (!credentials.clientId?.trim() || !credentials.clientSecret?.trim()) {
      throw new Error("TeamsApi requires clientId and clientSecret.");
    }
    const tenant = credentials.tenantId?.trim() || "botframework.com";
    this.tokenUrl =
      options?.tokenUrl ?? `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`;
    this.serviceUrlOptions = options?.serviceUrlOptions;
  }

  private async accessToken(signal?: AbortSignal): Promise<string> {
    if (this.cachedToken && this.cachedToken.expires > Date.now() + 60_000) {
      return this.cachedToken.value;
    }
    if (!this.refreshing) {
      this.refreshing = (async () => {
        const res = await fetch(this.tokenUrl, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "client_credentials",
            client_id: this.credentials.clientId,
            client_secret: this.credentials.clientSecret,
            scope: "https://api.botframework.com/.default",
          }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
        });
        if (!res.ok) {
          const retry = Number(res.headers.get("retry-after"));
          throw new TeamsTokenError(res.status, retry > 0 ? retry * 1000 : 30_000, "OAuth token request failed");
        }
        const data = (await res.json()) as { access_token?: string; expires_in?: number };
        if (!data.access_token || !Number.isFinite(data.expires_in)) {
          throw new Error("Invalid Microsoft OAuth token response.");
        }
        this.cachedToken = {
          value: data.access_token,
          expires: Date.now() + Number(data.expires_in) * 1000,
        };
        return data.access_token;
      })().catch(error => {
        if (error instanceof TeamsTokenError) throw error;
        throw new TeamsTokenError(503, 30_000, "OAuth token unavailable");
      }).finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async request<T>(
    serviceUrl: string,
    path: string,
    method: "POST" | "PUT" | "DELETE",
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T | undefined> {
    const base = validateTeamsServiceUrl(serviceUrl, this.serviceUrlOptions);
    const execute = async () =>
      fetch(`${base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${await this.accessToken(signal)}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
      });

    let res = await execute();
    if (res.status === 401) {
      this.cachedToken = null;
      res = await execute();
    }
    if (!res.ok) {
      const retry = Number(res.headers.get("retry-after"));
      throw new TeamsApiError(res.status, retry > 0 ? retry * 1000 : 30_000);
    }
    if (res.status === 204 || method === "DELETE") return undefined;
    const text = await res.text();
    if (!text.trim()) return undefined;
    return JSON.parse(text) as T;
  }

  async sendMessage(
    serviceUrl: string,
    conversationId: string,
    text: string,
    replyToId?: string,
    botId?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const payload: Record<string, unknown> = {
      type: "message",
      text,
      textFormat: "markdown",
      conversation: { id: conversationId },
      ...(botId ? { from: { id: botId, role: "bot" } } : {}),
      ...(replyToId ? { replyToId } : {}),
    };
    const result = await this.request<{ id?: string }>(
      serviceUrl,
      `/v3/conversations/${encodeURIComponent(conversationId)}/activities`,
      "POST",
      payload,
      signal,
    );
    return result?.id ?? "";
  }

  async updateMessage(
    serviceUrl: string,
    conversationId: string,
    activityId: string,
    text: string,
    botId?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const payload: Record<string, unknown> = {
      type: "message",
      id: activityId,
      text,
      textFormat: "markdown",
      conversation: { id: conversationId },
      ...(botId ? { from: { id: botId, role: "bot" } } : {}),
    };
    const result = await this.request<{ id?: string }>(
      serviceUrl,
      `/v3/conversations/${encodeURIComponent(conversationId)}/activities/${encodeURIComponent(activityId)}`,
      "PUT",
      payload,
      signal,
    );
    return result?.id ?? activityId;
  }

  async stopMessage(
    serviceUrl: string,
    conversationId: string,
    activityId?: string,
    replyToId?: string,
    botId?: string,
    signal?: AbortSignal,
  ): Promise<string> {
    if (activityId) {
      try {
        return await this.updateMessage(serviceUrl, conversationId, activityId, "Stopped.", botId, signal);
      } catch (error) {
        if (!(error instanceof TeamsApiError) || (error.status !== 404 && error.status !== 403)) throw error;
      }
    }
    return this.sendMessage(serviceUrl, conversationId, "Stopped.", replyToId, botId, signal);
  }

  async sendTyping(
    serviceUrl: string,
    conversationId: string,
    botId?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const payload: Record<string, unknown> = {
      type: "typing",
      conversation: { id: conversationId },
      ...(botId ? { from: { id: botId, role: "bot" } } : {}),
    };
    await this.request(
      serviceUrl,
      `/v3/conversations/${encodeURIComponent(conversationId)}/activities`,
      "POST",
      payload,
      signal,
    );
  }

  async deleteMessage(
    serviceUrl: string,
    conversationId: string,
    activityId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await this.request(
        serviceUrl,
        `/v3/conversations/${encodeURIComponent(conversationId)}/activities/${encodeURIComponent(activityId)}`,
        "DELETE",
        undefined,
        signal,
      );
    } catch (error) {
      if (!(error instanceof TeamsApiError) || error.status !== 404) throw error;
    }
  }
}

export type TeamsApiMethod = "sendMessage" | "updateMessage" | "stopMessage" | "deleteMessage";

export type TeamsRelayApi = Pick<TeamsApi, "sendMessage" | "updateMessage" | "stopMessage" | "deleteMessage"> &
  Partial<Pick<TeamsApi, "sendTyping">>;

export function createTeamsApiRelay(
  call: (method: TeamsApiMethod, args: Record<string, unknown>) => Promise<unknown>,
): TeamsRelayApi {
  return {
    sendMessage(serviceUrl: string, conversationId: string, text: string, replyToId?: string, botId?: string) {
      return call("sendMessage", { serviceUrl, conversationId, text, replyToId, botId }) as Promise<string>;
    },
    updateMessage(serviceUrl: string, conversationId: string, activityId: string, text: string, botId?: string) {
      return call("updateMessage", { serviceUrl, conversationId, activityId, text, botId }) as Promise<string>;
    },
    stopMessage(serviceUrl: string, conversationId: string, activityId?: string, replyToId?: string, botId?: string) {
      return call("stopMessage", { serviceUrl, conversationId, activityId, replyToId, botId }) as Promise<string>;
    },
    deleteMessage(serviceUrl: string, conversationId: string, activityId: string) {
      return call("deleteMessage", { serviceUrl, conversationId, activityId }) as Promise<void>;
    },
  };
}

/**
 * Teams enforces a ~28 KB activity payload limit. Split conservatively at 24,000 JSON bytes
 * without splitting a Unicode code point.
 */
export function messageChunk(text: string, offset: number): string {
  let result = "";
  let bytes = 0;
  for (const point of text.slice(offset)) {
    const size = Buffer.byteLength(JSON.stringify(point)) - 2;
    if (bytes + size > 24_000) break;
    result += point;
    bytes += size;
  }
  return result;
}
