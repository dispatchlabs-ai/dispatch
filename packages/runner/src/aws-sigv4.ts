import { createHash, createHmac } from "node:crypto";
import { exec } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { GatewayAuthorization } from "./gateway.js";

export type AwsCredential = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
};

const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const hmac = (key: string | Uint8Array, value: string) => createHmac("sha256", key).update(value).digest();
const encodeUri = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, x => `%${x.charCodeAt(0).toString(16).toUpperCase()}`);

/** AWS SigV4 request signer for STS, ECS, S3, and Inference Gateway authentication. */
export function signAws(input: {
  url: URL;
  method: string;
  body?: string;
  headers?: Record<string, string>;
  credentials: AwsCredential;
  region: string;
  service: string;
  now?: Date;
  checksum?: boolean;
}): Record<string, string> {
  const { url, credentials, region, service } = input;
  const date = (input.now ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, "");
  const headers = Object.fromEntries(
    Object.entries(input.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, " ")]),
  );
  headers.host = url.host;
  headers["x-amz-date"] = date;
  if (credentials.sessionToken) headers["x-amz-security-token"] = credentials.sessionToken;
  const digest = sha256(input.body ?? "");
  if (input.checksum !== false) headers["x-amz-content-sha256"] = digest;
  delete headers.authorization;
  const keys = Object.keys(headers)
    .filter(k => !["connection", "expect", "transfer-encoding", "user-agent", "x-amzn-trace-id"].includes(k))
    .sort();
  const path = service === "s3" ? url.pathname : encodeUri(url.pathname).replace(/%2F/g, "/");
  const query = [...url.searchParams]
    .map(([k, v]) => [encodeUri(k), encodeUri(v)])
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonical = [
    input.method,
    path || "/",
    query,
    keys.map(k => `${k}:${headers[k]}\n`).join(""),
    keys.join(";"),
    digest,
  ].join("\n");
  const scope = `${date.slice(0, 8)}/${region}/${service}/aws4_request`;
  const key = hmac(hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, date.slice(0, 8)), region), service), "aws4_request");
  const signature = hmac(key, `AWS4-HMAC-SHA256\n${date}\n${scope}\n${sha256(canonical)}`).toString("hex");
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${keys.join(";")}, Signature=${signature}`;
  return headers;
}

type Profile = Record<string, string>;
const runShell = promisify(exec);

async function readTextOptional(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

function parseIni(source: string): Record<string, Profile> {
  const result: Record<string, Profile> = Object.create(null);
  let section: Profile | undefined;
  for (const line of source.split(/\r?\n/)) {
    if (/^\s*[#;]/.test(line)) continue;
    const heading = line.match(/^\s*\[([^\]]+)\]\s*(?:[#;].*)?$/);
    if (heading) {
      section = result[heading[1]] = Object.create(null);
      continue;
    }
    const entry = line.match(/^\s*([^=\s]+)\s*=\s*(.*?)\s*$/);
    if (entry && section) section[entry[1]] = entry[2];
  }
  return result;
}

async function loadProfiles() {
  const home = process.env.HOME ?? homedir();
  const config = parseIni(await readTextOptional(process.env.AWS_CONFIG_FILE ?? join(home, ".aws/config")));
  const credentials = parseIni(await readTextOptional(process.env.AWS_SHARED_CREDENTIALS_FILE ?? join(home, ".aws/credentials")));
  const profile = (name: string) => ({ ...config[name === "default" ? name : `profile ${name}`], ...credentials[name] });
  return { config, profile };
}

export async function awsRegion(): Promise<string> {
  return (
    process.env.AWS_REGION ??
    process.env.AWS_DEFAULT_REGION ??
    (await loadProfiles()).profile(process.env.AWS_PROFILE ?? "default").region ??
    "us-east-1"
  );
}

const awsDomain = (region: string) => (region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com");

async function httpRequest(url: string | URL, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(10_000), redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`AWS request failed (${response.status})`);
  }
  return response;
}

function parseCredential(value: Record<string, any>): AwsCredential {
  const accessKeyId = value.AccessKeyId ?? value.accessKeyId;
  const secretAccessKey = value.SecretAccessKey ?? value.secretAccessKey;
  const sessionToken = value.SessionToken ?? value.Token ?? value.sessionToken;
  const rawExpiration = value.Expiration ?? value.expiration;
  const expiration = rawExpiration ? new Date(rawExpiration) : undefined;
  if (
    typeof accessKeyId !== "string" || !accessKeyId ||
    typeof secretAccessKey !== "string" || !secretAccessKey ||
    (sessionToken !== undefined && typeof sessionToken !== "string") ||
    (expiration && (!Number.isFinite(+expiration) || +expiration <= Date.now()))
  ) {
    throw new Error("Invalid or expired AWS credential");
  }
  return { accessKeyId, secretAccessKey, sessionToken, expiration };
}

function fromEnvironment(): AwsCredential | undefined {
  if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
    return parseCredential({
      AccessKeyId: process.env.AWS_ACCESS_KEY_ID,
      SecretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      SessionToken: process.env.AWS_SESSION_TOKEN,
    });
  }
}

async function fromMetadata(): Promise<AwsCredential> {
  const env = process.env;
  if (env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || env.AWS_CONTAINER_CREDENTIALS_FULL_URI) {
    const endpoint = env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI
      ? new URL(env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI, "http://169.254.170.2")
      : new URL(env.AWS_CONTAINER_CREDENTIALS_FULL_URI!);
    if (
      endpoint.username ||
      endpoint.password ||
      !["http:", "https:"].includes(endpoint.protocol) ||
      (endpoint.protocol === "http:" &&
        !["169.254.170.2", "169.254.170.23", "[fd00:ec2::23]", "localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname))
    ) {
      throw new Error("Invalid ECS credential endpoint");
    }
    if (env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI && endpoint.origin !== "http://169.254.170.2") {
      throw new Error("Invalid ECS relative credential endpoint");
    }
    const authorization = env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE
      ? (await readFile(env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE, "utf8")).trim()
      : env.AWS_CONTAINER_AUTHORIZATION_TOKEN;
    const response = await httpRequest(endpoint, { headers: authorization ? { Authorization: authorization } : {} });
    return parseCredential((await response.json()) as Record<string, unknown>);
  }
  if (env.AWS_EC2_METADATA_DISABLED === "true") throw new Error("No AWS credentials available");
  const base =
    env.AWS_EC2_METADATA_SERVICE_ENDPOINT ??
    (env.AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE === "IPv6" ? "http://[fd00:ec2::254]" : "http://169.254.169.254");
  const token = await (
    await httpRequest(`${base}/latest/api/token`, { method: "PUT", headers: { "x-aws-ec2-metadata-token-ttl-seconds": "21600" } })
  ).text();
  const headers = { "x-aws-ec2-metadata-token": token };
  const role = (await (await httpRequest(`${base}/latest/meta-data/iam/security-credentials/`, { headers })).text()).trim();
  if (!/^[A-Za-z0-9+=,.@_-]+$/.test(role)) throw new Error("Invalid EC2 role metadata");
  return parseCredential((await (await httpRequest(`${base}/latest/meta-data/iam/security-credentials/${role}`, { headers })).json()) as Record<string, unknown>);
}

function xmlTag(source: string, tag: string) {
  const value = source.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1];
  return value?.replace(/&(amp|lt|gt|quot|apos);/g, (_, x) => ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" })[x as "amp"]);
}

async function callSts(parameters: Record<string, string>, source?: AwsCredential): Promise<AwsCredential> {
  const region = await awsRegion();
  const url = new URL(`https://sts.${region}.${awsDomain(region)}/`);
  const body = new URLSearchParams({ Version: "2011-06-15", ...parameters }).toString();
  const headers = { "content-type": "application/x-www-form-urlencoded" };
  const response = await httpRequest(url, {
    method: "POST",
    body,
    headers: source ? signAws({ url, method: "POST", body, headers, credentials: source, region, service: "sts" }) : headers,
  });
  const text = await response.text();
  return parseCredential({
    AccessKeyId: xmlTag(text, "AccessKeyId"),
    SecretAccessKey: xmlTag(text, "SecretAccessKey"),
    SessionToken: xmlTag(text, "SessionToken"),
    Expiration: xmlTag(text, "Expiration"),
  });
}

/** Standard AWS credential provider chain (ECS task role, EC2 IMDSv2, env, profiles, credential_process). */
export function awsCredentials(): () => Promise<AwsCredential> {
  let cached: AwsCredential | undefined;
  let pending: Promise<AwsCredential> | undefined;

  async function resolve(): Promise<AwsCredential> {
    const { profile } = await loadProfiles();
    const lookup = async (name: string, seen = new Set<string>()): Promise<AwsCredential> => {
      if (seen.has(name)) throw new Error("Cyclic AWS credential profile");
      seen.add(name);
      const p = profile(name);
      if (p.web_identity_token_file && p.role_arn) {
        return callSts({
          Action: "AssumeRoleWithWebIdentity",
          RoleArn: p.role_arn,
          RoleSessionName: p.role_session_name ?? `dispatch-${Date.now()}`,
          WebIdentityToken: await readFile(p.web_identity_token_file, "utf8"),
        });
      }
      if (p.role_arn) {
        let source: AwsCredential | undefined;
        if (p.source_profile && p.source_profile !== name) source = await lookup(p.source_profile, seen);
        else if (p.credential_source === "Environment") source = fromEnvironment();
        else if (["EcsContainer", "Ec2InstanceMetadata"].includes(p.credential_source)) source = await fromMetadata();
        else if (p.aws_access_key_id && p.aws_secret_access_key) {
          source = parseCredential({
            AccessKeyId: p.aws_access_key_id,
            SecretAccessKey: p.aws_secret_access_key,
            SessionToken: p.aws_session_token,
          });
        }
        if (!source) throw new Error("AWS role profile requires source credentials");
        return callSts(
          {
            Action: "AssumeRole",
            RoleArn: p.role_arn,
            RoleSessionName: p.role_session_name ?? `dispatch-${Date.now()}`,
            ...(p.external_id ? { ExternalId: p.external_id } : {}),
            ...(p.duration_seconds ? { DurationSeconds: p.duration_seconds } : {}),
          },
          source,
        );
      }
      if (p.aws_access_key_id && p.aws_secret_access_key) {
        return parseCredential({
          AccessKeyId: p.aws_access_key_id,
          SecretAccessKey: p.aws_secret_access_key,
          SessionToken: p.aws_session_token,
        });
      }
      if (p.credential_process) {
        const { stdout } = await runShell(p.credential_process, { timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true });
        const value = JSON.parse(stdout) as Record<string, unknown>;
        if (value.Version !== 1) throw new Error("Unsupported AWS credential_process version");
        return parseCredential(value);
      }
      throw new Error(`AWS profile has no supported credentials: ${name}`);
    };

    const env = process.env;
    if (!env.AWS_PROFILE) {
      const envCred = fromEnvironment();
      if (envCred) return envCred;
    }
    const selected = env.AWS_PROFILE ?? "default";
    const p = profile(selected);
    if (Object.keys(p).some(k => /^(aws_access|role_arn|credential_process)/.test(k))) return lookup(selected);
    if (env.AWS_ROLE_ARN && env.AWS_WEB_IDENTITY_TOKEN_FILE) {
      return callSts({
        Action: "AssumeRoleWithWebIdentity",
        RoleArn: env.AWS_ROLE_ARN,
        RoleSessionName: env.AWS_ROLE_SESSION_NAME ?? `dispatch-${Date.now()}`,
        WebIdentityToken: await readFile(env.AWS_WEB_IDENTITY_TOKEN_FILE, "utf8"),
      });
    }
    return fromMetadata();
  }

  return async () => {
    if (cached && (!cached.expiration || +cached.expiration > Date.now() + 60_000)) return cached;
    if (!pending) {
      pending = resolve().then(value => (cached = value));
      void pending.then(() => { pending = undefined; }, () => { pending = undefined; });
    }
    return pending;
  };
}

const IDENTITY_BODY = "Action=GetCallerIdentity&Version=2011-06-15";
const AUDIENCE_HEADER = "x-dispatch-gateway-audience";
const IDENTITY_HOST = "sts.us-east-1.amazonaws.com";

/** Authenticate to a Dispatch Inference Gateway using AWS IAM (ECS task role, EC2 role, or IAM Roles Anywhere). */
export function awsGatewayAuthorization(url: string): GatewayAuthorization {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("AWS gateway authentication requires a clean HTTPS origin.");
  }
  const audience = parsed.origin;
  const credentials = awsCredentials();
  let current: { token: string; expiresAt: number } | undefined;
  let pending: Promise<string> | undefined;

  return async ({ forceRefresh = false, signal } = {}) => {
    signal?.throwIfAborted();
    if (!forceRefresh && current && current.expiresAt > Date.now() + 60_000) return current.token;
    if (!pending) {
      pending = (async () => {
        const headers = signAws({
          url: new URL(`https://${IDENTITY_HOST}/`),
          method: "POST",
          body: IDENTITY_BODY,
          headers: { "content-type": "application/x-www-form-urlencoded", [AUDIENCE_HEADER]: audience },
          credentials: await credentials(),
          region: "us-east-1",
          service: "sts",
          checksum: false,
        });
        const response = await fetch(`${audience}/v1/auth/aws`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ headers }),
          redirect: "error",
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error(`Gateway AWS authentication failed (${response.status})`);
        const value = (await response.json()) as { token?: unknown; expiresAt?: unknown };
        if (typeof value.token !== "string" || typeof value.expiresAt !== "number") {
          throw new Error("Invalid gateway authentication response");
        }
        current = { token: value.token, expiresAt: value.expiresAt };
        return current.token;
      })();
      void pending.then(() => { pending = undefined; }, () => { pending = undefined; });
    }
    if (!signal) return pending;
    let abort: () => void = () => {};
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
    try {
      return await Promise.race([pending, cancelled]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  };
}
