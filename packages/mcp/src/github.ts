import { sign } from "node:crypto";
import {
  VALID_CODE_SCANNING_DISMISSAL_REASONS,
  aggregateCodeScanningAlerts,
  classifyCodeScanningError,
  isAlertDismissalApiCall,
  mergeCodeScanningAlertPages,
  parseCodeScanningSeverities,
  summarizeCodeScanningAlert,
  type CodeScanningDismissalReason,
} from "./code-scanning.js";
import {
  classifyDependabotBump,
  evaluateApprovedPrMerge,
  evaluateDependabotPrMerge,
  isDevDependenciesOnlyPackageJsonChange,
  isValidHumanApprover,
  resolveMergeMode,
  type DependabotMergeMode,
} from "./dependabot-policy.js";
import { errorResult, jsonResult, textResult, type StdioTool } from "./stdio.js";
import { trimTrailingSlashes } from "./url.js";

export {
  VALID_CODE_SCANNING_DISMISSAL_REASONS,
  VALID_CODE_SCANNING_SEVERITIES,
  aggregateCodeScanningAlerts,
  classifyCodeScanningError,
  extractCweIds,
  isAlertDismissalApiCall,
  mergeCodeScanningAlertPages,
  parseCodeScanningSeverities,
  summarizeCodeScanningAlert,
  type CodeScanningAlertSummary,
  type CodeScanningDismissalReason,
  type CodeScanningSeverity,
  type CodeScanningUnavailableResult,
} from "./code-scanning.js";

export {
  VALID_MERGE_MODES,
  classifyDependabotBump,
  compareSemverBump,
  evaluateApprovedPrMerge,
  evaluateDependabotPrMerge,
  isAllowedDependabotFile,
  isDevDependenciesOnlyPackageJsonChange,
  isSecurityDependabotPr,
  isValidHumanApprover,
  parseSemver,
  resolveMergeMode,
  type ApprovedPrMergeDecision,
  type BumpPair,
  type DependabotMergeDecision,
  type DependabotMergeMode,
  type DependabotPrPayload,
  type EvaluateApprovedPrMergeInput,
  type EvaluateDependabotPrMergeInput,
  type ParsedSemver,
  type PullRequestCheckSummary,
  type SemverBump,
} from "./dependabot-policy.js";

type Permissions = Record<string, "read" | "write">;
type Config = {
  org: string; appId?: string | number; privateKeyPem?: string; installationId?: string | number;
  staticToken?: string; apiBase?: string; fetchImpl?: typeof fetch;
};
type RequestOptions = { query?: Record<string, unknown>; body?: unknown; accept?: string };
type Row = Record<string, unknown>;
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

function parseNextLink(linkHeader: string | null, baseOrigin: string): string | null {
  if (!linkHeader?.trim()) return null;
  for (const part of linkHeader.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="next"/i.exec(part.trim());
    if (match) {
      try {
        const parsed = new URL(match[1]);
        if (parsed.origin === baseOrigin) return parsed.toString();
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** One installation per client. Neither cached installation tokens nor static tokens can become scoped grants. */
export function gitHubApp({ org, appId, privateKeyPem, installationId, staticToken, apiBase, fetchImpl = fetch }: Config) {
  if (!org || (!staticToken && (!appId || !privateKeyPem))) throw new Error("Missing GitHub App configuration.");
  const base = trimTrailingSlashes(apiBase || "https://api.github.com");
  const baseOrigin = new URL(base).origin;

  function jwt() {
    if (!privateKeyPem || !appId) throw new Error("Scoped credentials require an App.");
    const now = Math.floor(Date.now() / 1000);
    const input = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({ iat: now - 60, exp: now + 540, iss: String(appId) });
    return input + "." + sign("RSA-SHA256", Buffer.from(input), privateKeyPem).toString("base64url");
  }

  async function callWithMeta(
    token: string,
    method: string,
    path: string,
    { query, body, accept = "application/vnd.github+json" }: RequestOptions = {},
  ) {
    const isAbsolute = /^https?:\/\//i.test(path);
    if (!["GET", "POST", "PUT", "PATCH"].includes(method) || (!isAbsolute && !/^\/(?![\/\\])/.test(path))) {
      throw new Error("Invalid GitHub request.");
    }
    const url = new URL(isAbsolute ? path : base + path);
    if (url.origin !== baseOrigin) throw new Error("Unexpected API origin.");
    for (const [k, v] of Object.entries(query ?? {})) if (v != null && v !== "") url.searchParams.set(k, String(v));
    const res = await fetchImpl(url, {
      method,
      signal: AbortSignal.timeout(45_000),
      redirect: "error",
      headers: {
        Authorization: "Bearer " + token,
        Accept: accept,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "dispatch-github-app",
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const raw = await res.text();
    if (!res.ok) {
      throw Object.assign(
        new Error(`GitHub ${method} ${url.pathname} failed (HTTP ${res.status}): ${raw.slice(0, 500)}`),
        { status: res.status },
      );
    }
    const nextUrl = parseNextLink(res.headers?.get?.("link") ?? null, baseOrigin);
    const data = /diff|raw/.test(accept) ? raw : raw ? JSON.parse(raw) : null;
    return { data, nextUrl, status: res.status };
  }

  async function mintInstallationToken({ repositories, permissions }: { repositories?: string[]; permissions?: Permissions } = {}) {
    const signed = jwt();
    if (!installationId) {
      const { data } = await callWithMeta(signed, "GET", "/orgs/" + encodeURIComponent(org) + "/installation");
      installationId = data?.id;
    }
    if (!installationId) throw new Error("Missing GitHub installation.");
    const { data: result } = await callWithMeta(
      signed,
      "POST",
      "/app/installations/" + encodeURIComponent(installationId) + "/access_tokens",
      { body: { repositories, permissions } },
    );
    if (!result?.token || !Number.isFinite(Date.parse(result.expires_at))) throw new Error("Invalid GitHub installation response.");
    return { token: String(result.token), expiresAt: String(result.expires_at), permissions: result.permissions as Permissions };
  }

  let cached: Awaited<ReturnType<typeof mintInstallationToken>> | undefined;
  let pending: ReturnType<typeof mintInstallationToken> | undefined;

  async function resolveToken(): Promise<string> {
    if (staticToken) return staticToken;
    if (!cached || Date.now() >= Date.parse(cached.expiresAt) - 120000) {
      cached = await (pending ??= mintInstallationToken().finally(() => { pending = undefined; }));
    }
    return cached.token;
  }

  async function requestWithMeta(method: string, path: string, options?: RequestOptions) {
    return callWithMeta(await resolveToken(), method, path, options);
  }

  async function request(method: string, path: string, options?: RequestOptions) {
    const { data } = await requestWithMeta(method, path, options);
    return data;
  }

  async function fetchAllCheckRuns(repoName: string, headSha: string) {
    const perPage = 100;
    let page = 1;
    let rawFetched = 0;
    let pagesRead = 0;
    const rawRuns: Row[] = [];
    const errors: string[] = [];

    while (true) {
      let res: any;
      try {
        res = await request(
          "GET",
          `/repos/${encodeURIComponent(org)}/${encodeURIComponent(repoName)}/commits/${encodeURIComponent(headSha)}/check-runs`,
          { query: { per_page: perPage, page } },
        );
      } catch (error) {
        errors.push(`check-runs page ${page}: ${error instanceof Error ? error.message : String(error)}`);
        break;
      }
      pagesRead += 1;
      if (!res || typeof res !== "object" || Array.isArray(res) || !Array.isArray(res.check_runs)) {
        errors.push(`check-runs page ${page}: invalid response payload`);
        break;
      }
      const batch: Row[] = res.check_runs;
      rawFetched += batch.length;
      rawRuns.push(...batch);
      const totalCount = typeof res.total_count === "number" && Number.isFinite(res.total_count) ? res.total_count : null;
      if (batch.length === 0) {
        if (totalCount !== null && rawFetched < totalCount) errors.push(`check-runs pagination incomplete (${rawFetched}/${totalCount})`);
        break;
      }
      if (totalCount !== null) {
        if (rawFetched >= totalCount) break;
      } else if (batch.length < perPage) {
        break;
      }
      page += 1;
    }

    const runTs = (run: any) => {
      const ts = Date.parse(run?.started_at || run?.completed_at || "");
      return Number.isFinite(ts) ? ts : null;
    };
    const isNewer = (cand: any, inc: any) => {
      if (typeof cand?.id === "number" && typeof inc?.id === "number" && cand.id !== inc.id) return cand.id > inc.id;
      const cTs = runTs(cand), iTs = runTs(inc);
      if (cTs !== null && iTs !== null && cTs !== iTs) return cTs > iTs;
      if (cand?.status === "completed" && inc?.status !== "completed") return true;
      if (cand?.status !== "completed" && inc?.status === "completed") return false;
      return true;
    };

    const byId = new Map<string, any>();
    const withoutId: any[] = [];
    for (const run of rawRuns as any[]) {
      if (!run || typeof run !== "object" || typeof run.name !== "string" || !run.name.trim()) {
        errors.push("check-runs entry missing name");
        continue;
      }
      if (typeof run.head_sha === "string" && run.head_sha.trim() && run.head_sha.trim().toLowerCase() !== headSha.toLowerCase()) {
        errors.push(`check-run "${run.name}" head_sha ${run.head_sha} does not match PR head ${headSha}`);
        continue;
      }
      if (run.id !== undefined && run.id !== null) {
        const key = String(run.id);
        const existing = byId.get(key);
        if (!existing || isNewer(run, existing)) byId.set(key, run);
      } else {
        withoutId.push(run);
      }
    }

    const bySuiteAndName = new Map<string, any>();
    const distinctRuns: any[] = [];
    for (const run of [...byId.values(), ...withoutId]) {
      if (run.check_suite?.id !== undefined && run.check_suite?.id !== null) {
        const suiteKey = `${run.check_suite.id}\0${run.name}`;
        const existing = bySuiteAndName.get(suiteKey);
        if (!existing || isNewer(run, existing)) bySuiteAndName.set(suiteKey, run);
      } else {
        distinctRuns.push(run);
      }
    }

    return { runs: [...bySuiteAndName.values(), ...distinctRuns], pagesRead, errors };
  }

  async function fetchLatestCommitStatuses(repoName: string, headSha: string) {
    const perPage = 100;
    let page = 1;
    let rawFetched = 0;
    let pagesRead = 0;
    let combinedState: string | null = null;
    const rawStatuses: any[] = [];
    const errors: string[] = [];

    while (true) {
      let res: any;
      try {
        res = await request(
          "GET",
          `/repos/${encodeURIComponent(org)}/${encodeURIComponent(repoName)}/commits/${encodeURIComponent(headSha)}/status`,
          { query: { per_page: perPage, page } },
        );
      } catch (error) {
        errors.push(`commit-status page ${page}: ${error instanceof Error ? error.message : String(error)}`);
        break;
      }
      pagesRead += 1;
      if (!res || typeof res !== "object" || Array.isArray(res) || !Array.isArray(res.statuses)) {
        errors.push(`commit-status page ${page}: invalid response payload`);
        break;
      }
      if (typeof res.sha === "string" && res.sha.trim() && res.sha.trim().toLowerCase() !== headSha.toLowerCase()) {
        errors.push(`commit-status page ${page}: response sha ${res.sha} does not match PR head ${headSha}`);
        break;
      }
      if (page === 1 && typeof res.state === "string") combinedState = res.state;
      const batch: any[] = res.statuses;
      rawFetched += batch.length;
      rawStatuses.push(...batch);
      const totalCount = typeof res.total_count === "number" && Number.isFinite(res.total_count) ? res.total_count : null;
      if (batch.length === 0) {
        if (totalCount !== null && rawFetched < totalCount) errors.push(`commit-status pagination incomplete (${rawFetched}/${totalCount})`);
        break;
      }
      if (totalCount !== null) {
        if (rawFetched >= totalCount) break;
      } else if (batch.length < perPage) {
        break;
      }
      page += 1;
    }

    const statusTs = (s: any) => {
      const ts = Date.parse(s?.updated_at || s?.created_at || "");
      return Number.isFinite(ts) ? ts : null;
    };
    const isNewer = (cand: any, inc: any) => {
      const cTs = statusTs(cand), iTs = statusTs(inc);
      if (cTs !== null && iTs !== null && cTs !== iTs) return cTs > iTs;
      if (typeof cand?.id === "number" && typeof inc?.id === "number" && cand.id !== inc.id) return cand.id > inc.id;
      return false;
    };

    const byContext = new Map<string, any>();
    for (const s of rawStatuses) {
      if (!s || typeof s !== "object" || typeof s.context !== "string" || !s.context.trim()) {
        errors.push("commit-status entry missing context");
        continue;
      }
      const context = s.context.trim();
      const existing = byContext.get(context);
      if (!existing || isNewer(s, existing)) byContext.set(context, s);
    }
    if ((combinedState === "failure" || combinedState === "error") && byContext.size === 0) {
      errors.push(`combined commit status reported "${combinedState}" without status contexts`);
    }
    return { statuses: [...byContext.values()], combinedState, pagesRead, errors };
  }

  async function verifyPullRequest(repoName: string, pullNumber: number) {
    const cleanRepo = simple(
      repoName.toLowerCase().startsWith(org.toLowerCase() + "/") ? repoName.slice(org.length + 1) : repoName,
    );
    const num = integer(pullNumber);
    const prPath = `/repos/${encodeURIComponent(org)}/${encodeURIComponent(cleanRepo)}/pulls/${num}`;
    const pr: any = await request("GET", prPath);
    if (!pr || typeof pr !== "object" || Array.isArray(pr)) {
      throw new Error(`Malformed pull request payload for ${org}/${cleanRepo}#${num}.`);
    }
    const headSha = typeof pr?.head?.sha === "string" ? pr.head.sha.trim() : "";
    if (!headSha) throw new Error(`PR ${org}/${cleanRepo}#${num} has no head commit SHA.`);

    const [checksResult, statusResult] = await Promise.all([
      fetchAllCheckRuns(cleanRepo, headSha),
      fetchLatestCommitStatuses(cleanRepo, headSha),
    ]);

    const pendingRunStatuses = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);
    const failingConclusions = new Set(["failure", "timed_out", "cancelled", "action_required", "stale", "startup_failure"]);
    const passedConclusions = new Set(["success", "neutral", "skipped"]);

    const failedChecks: string[] = [];
    const pendingChecks: string[] = [];
    const unknownChecks: string[] = [];
    let passedCount = 0;
    let substantivePassedCount = 0;
    let pendingCount = 0;

    for (const c of checksResult.runs) {
      if (pendingRunStatuses.has(c.status)) {
        pendingCount += 1;
        pendingChecks.push(`${c.name} (${c.status})`);
      } else if (c.status === "completed") {
        if (failingConclusions.has(c.conclusion)) failedChecks.push(`${c.name} (${c.conclusion})`);
        else if (passedConclusions.has(c.conclusion)) {
          passedCount += 1;
          if (c.conclusion === "success") substantivePassedCount += 1;
        }
        else unknownChecks.push(`${c.name} (conclusion=${c.conclusion ?? "null"})`);
      } else {
        unknownChecks.push(`${c.name} (status=${c.status ?? "null"})`);
      }
    }

    for (const s of statusResult.statuses) {
      if (s.state === "failure" || s.state === "error") failedChecks.push(`${s.context.trim()} (${s.state})`);
      else if (s.state === "success") {
        passedCount += 1;
        substantivePassedCount += 1;
      }
      else if (s.state === "pending") {
        pendingCount += 1;
        pendingChecks.push(`${s.context.trim()} (pending)`);
      } else unknownChecks.push(`${s.context.trim()} (state=${s.state ?? "null"})`);
    }

    const apiErrors = [...checksResult.errors, ...statusResult.errors];
    const isUnknown = apiErrors.length > 0 || unknownChecks.length > 0;
    const total = checksResult.runs.length + statusResult.statuses.length;
    const checksStatus =
      failedChecks.length > 0
        ? "failed"
        : isUnknown
          ? "unknown"
          : pendingCount > 0
            ? "pending"
            : total === 0
              ? "none"
              : "passed";

    const summary =
      checksStatus === "failed"
        ? `${failedChecks.length}/${total} checks failed (${failedChecks.join(", ")})`
        : checksStatus === "unknown"
          ? `GitHub check status unknown (${[...apiErrors, ...unknownChecks].join("; ")})`
          : checksStatus === "pending"
            ? `${passedCount}/${total} checks passed, ${pendingCount} pending (${pendingChecks.join(", ")})`
            : checksStatus === "none"
              ? "0 configured GitHub checks"
              : `${passedCount}/${total} checks passed`;

    return {
      url: pr.html_url || `https://github.com/${org}/${cleanRepo}/pull/${num}`,
      org,
      repo: cleanRepo,
      number: pr.number ?? num,
      title: pr.title ?? "",
      state: pr.state ?? "unknown",
      draft: Boolean(pr.draft),
      merged: Boolean(pr.merged || pr.merged_at),
      mergeableState: pr.mergeable_state ?? null,
      headSha,
      headRef: pr.head?.ref ?? null,
      baseRef: pr.base?.ref ?? null,
      checks: {
        status: checksStatus,
        known: !isUnknown,
        unknown: isUnknown,
        unknownCount: unknownChecks.length,
        total,
        passed: passedCount,
        substantivePassed: substantivePassedCount,
        pending: pendingCount,
        failed: failedChecks.length,
        failingNames: failedChecks,
        pendingNames: pendingChecks,
        unknownNames: unknownChecks,
        errors: apiErrors,
        checkRunsCount: checksResult.runs.length,
        statusesCount: statusResult.statuses.length,
        pages: { checkRuns: checksResult.pagesRead, statuses: statusResult.pagesRead },
        summary,
        combinedStatusState: statusResult.combinedState,
      },
    };
  }

  return { org, request, requestWithMeta, mintInstallationToken, verifyPullRequest };
}

export type GitHubAppClient = ReturnType<typeof gitHubApp>;

export type DependabotToolOptions = {
  mergeMode?: DependabotMergeMode | string;
  allowAgentDependencyPrs?: boolean;
  allowedAgentAuthors?: string[];
  allowDevMajor?: boolean;
};

export type CodeScanningToolOptions = {
  allowApprovedDismissal?: boolean;
};

export type GrantOptions = {
  read: Permissions;
  write?: Permissions;
  optionalRead?: Permissions;
  optionalWrite?: Permissions;
};

type Options = {
  merge?: boolean;
  approvedPrMerge?: boolean;
  jobs?: boolean;
  api?: boolean;
  dependabot?: boolean | DependabotToolOptions;
  codeScanning?: boolean | CodeScanningToolOptions;
  grants?: GrantOptions;
};

const string = { type: "string" }, number = { type: "integer", minimum: 1 }, flag = { type: "boolean" };
const page = { limit: number, perPage: number, page: number };
const repo = { repo: string };

const simple = (value: unknown) => {
  if (typeof value !== "string" || !/^[\w.-]+$/.test(value) || value === "." || value === "..") {
    throw new Error("Invalid repository name.");
  }
  return value;
};

const integer = (value: unknown) => {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) throw new Error("Expected a positive integer.");
  return Number(value);
};

function summarizeDependabotAlert(alert: any, fallbackRepo: string | null = null) {
  return {
    number: alert.number,
    repo: alert.repository?.name ?? fallbackRepo,
    state: alert.state,
    severity: alert.security_advisory?.severity ?? alert.security_vulnerability?.severity ?? null,
    cvss: alert.security_advisory?.cvss?.score ?? null,
    cveId: alert.security_advisory?.cve_id ?? null,
    ghsaId: alert.security_advisory?.ghsa_id ?? null,
    summary: alert.security_advisory?.summary ?? null,
    ecosystem: alert.dependency?.package?.ecosystem ?? alert.security_vulnerability?.package?.ecosystem ?? null,
    packageName: alert.dependency?.package?.name ?? alert.security_vulnerability?.package?.name ?? null,
    manifestPath: alert.dependency?.manifest_path ?? null,
    scope: alert.dependency?.scope ?? null,
    vulnerableVersionRange: alert.security_vulnerability?.vulnerable_version_range ?? null,
    patchedVersion: alert.security_vulnerability?.first_patched_version?.identifier ?? null,
    createdAt: alert.created_at ?? null,
    url: alert.html_url ?? null,
  };
}

async function fetchPaginatedArray(
  gh: GitHubAppClient,
  path: string,
  query: Record<string, unknown>,
  limit: number,
) {
  const results: any[] = [];
  let nextPath: string | null = path;
  let nextQuery: Record<string, unknown> | null = { ...query, per_page: Math.min(100, limit) };
  let hasMore = false;
  const seenUrls = new Set<string>();

  while (results.length < limit && nextPath) {
    if (seenUrls.has(nextPath)) break;
    seenUrls.add(nextPath);
    const { data, nextUrl } = await gh.requestWithMeta("GET", nextPath, nextQuery ? { query: nextQuery } : {});
    if (!Array.isArray(data) || data.length === 0) break;
    results.push(...data);
    hasMore = Boolean(nextUrl);
    nextPath = nextUrl;
    nextQuery = null;
  }

  return { items: results.slice(0, limit), hasMore: hasMore || results.length > limit };
}

/** Policy-gated Dependabot triage, alert listing, PR verification, commenting, and merging tools. */
export function dependabotTools(gh: GitHubAppClient, options: DependabotToolOptions = {}): StdioTool[] {
  const { org, request } = gh;
  const mergeMode = resolveMergeMode(options.mergeMode, "auto-merge-patch-minor");
  const clean = (arg: unknown) => simple(typeof arg === "string" && arg.toLowerCase().startsWith(org.toLowerCase() + "/")
    ? arg.slice(org.length + 1) : arg);
  const root = (arg: unknown) => "/repos/" + simple(org) + "/" + clean(arg);
  const tools: StdioTool[] = [];

  function add(name: string, description: string, properties: Row, required: string[], handler: (args: Row) => Promise<unknown>) {
    tools.push({
      name,
      description,
      inputSchema: { type: "object", properties, required },
      async handler(args) {
        const value = await handler(args);
        if (value && typeof value === "object" && "content" in value) return value as ReturnType<typeof jsonResult>;
        return typeof value === "string" ? textResult(value) : jsonResult(value);
      },
    });
  }

  add(
    "list_dependabot_prs",
    `List open Dependabot pull requests across ${org} (or one repository) in a single search query.`,
    { repo: string, limit: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
    [],
    async a => {
      const limit = Math.min(100, integer(a.limit ?? 50));
      const scope = a.repo ? `repo:${org}/${clean(a.repo)}` : `org:${org}`;
      const data = await request("GET", "/search/issues", {
        query: { q: `is:pr is:open author:app/dependabot ${scope}`, sort: "updated", order: "desc", per_page: limit },
      });
      const items = (data?.items ?? []).map((item: any) => ({
        repo: item.repository_url?.split("/").pop() ?? (a.repo ? clean(a.repo) : null),
        number: item.number,
        title: item.title,
        draft: Boolean(item.draft),
        labels: (item.labels ?? []).map((l: any) => (typeof l === "string" ? l : l.name)),
        createdAt: item.created_at,
        updatedAt: item.updated_at,
        url: item.html_url,
      }));
      return { org, totalCount: data?.total_count ?? items.length, count: items.length, pullRequests: items };
    },
  );

  add(
    "list_org_dependabot_alerts",
    `List Dependabot vulnerability alerts across all repositories in ${org}.`,
    {
      state: { type: "string", enum: ["open", "fixed", "dismissed", "auto_dismissed"], default: "open" },
      severity: { type: "string", description: "Optional comma-separated severities (e.g. 'critical,high')." },
      limit: { type: "integer", minimum: 1, maximum: 300, default: 100 },
    },
    [],
    async a => {
      const state = String(a.state ?? "open");
      const limit = Math.min(300, integer(a.limit ?? 100));
      const { items: alerts, hasMore } = await fetchPaginatedArray(
        gh,
        `/orgs/${encodeURIComponent(org)}/dependabot/alerts`,
        { state, ...(a.severity ? { severity: String(a.severity) } : {}), sort: "created", direction: "desc" },
        limit,
      );
      const summarized = alerts.map(item => summarizeDependabotAlert(item));
      const bySeverity: Record<string, number> = {};
      const byRepo: Record<string, number> = {};
      for (const s of summarized) {
        const sev = s.severity || "unknown";
        bySeverity[sev] = (bySeverity[sev] || 0) + 1;
        const r = s.repo || "unknown";
        byRepo[r] = (byRepo[r] || 0) + 1;
      }
      return { org, state, count: summarized.length, hasMore, bySeverity, byRepo, alerts: summarized };
    },
  );

  add(
    "list_dependabot_alerts",
    `List Dependabot vulnerability alerts for a single ${org} repository.`,
    {
      ...repo,
      state: { type: "string", enum: ["open", "fixed", "dismissed", "auto_dismissed"], default: "open" },
      severity: { type: "string", description: "Optional comma-separated severities (e.g. 'critical,high')." },
      limit: { type: "integer", minimum: 1, maximum: 200, default: 100 },
    },
    ["repo"],
    async a => {
      const repoName = clean(a.repo);
      const state = String(a.state ?? "open");
      const limit = Math.min(200, integer(a.limit ?? 100));
      const { items: alerts, hasMore } = await fetchPaginatedArray(
        gh,
        `${root(repoName)}/dependabot/alerts`,
        { state, ...(a.severity ? { severity: String(a.severity) } : {}), sort: "created", direction: "desc" },
        limit,
      );
      const summarized = alerts.map(item => summarizeDependabotAlert(item, repoName));
      return { org, repo: repoName, state, count: summarized.length, hasMore, alerts: summarized };
    },
  );

  add(
    "verify_pr",
    `Verify paginated GitHub Actions check runs, commit statuses, head SHA, and mergeable state for a ${org} pull request.`,
    { ...repo, number, pullNumber: number },
    ["repo"],
    async a => gh.verifyPullRequest(clean(a.repo), integer(a.number ?? a.pullNumber)),
  );

  add(
    "comment_pr",
    `Post a comment on a pull request in ${org} (for example, '@dependabot rebase' or concise failure notes).`,
    { ...repo, number, pullNumber: number, body: string },
    ["repo", "body"],
    async a => {
      const text = String(a.body ?? "").trim();
      if (!text) return errorResult("Comment body must be non-empty.");
      const num = integer(a.number ?? a.pullNumber);
      const created = await request("POST", `${root(a.repo)}/issues/${num}/comments`, { body: { body: text } });
      return { id: created.id, url: created.html_url, createdAt: created.created_at };
    },
  );

  add(
    "list_open_neo_prs",
    `List open security-remediation pull requests on neo/* branches across ${org} (or one repository) so Neo can rebase, fix CI/CodeQL failures, or merge eligible dependency PRs.`,
    { repo: string, limit: { type: "integer", minimum: 1, maximum: 100, default: 50 } },
    [],
    async a => {
      const limit = Math.min(100, integer(a.limit ?? 50));
      const scope = a.repo ? `repo:${org}/${clean(a.repo)}` : `org:${org}`;
      const data = await request("GET", "/search/issues", {
        query: { q: `is:pr is:open head:neo/ ${scope}`, sort: "updated", order: "desc", per_page: limit },
      });
      const items = (data?.items ?? []).map((item: any) => ({
        repo: item.repository_url?.split("/").pop() ?? (a.repo ? clean(a.repo) : null),
        number: item.number,
        title: item.title,
        draft: Boolean(item.draft),
        user: item.user?.login ?? null,
        labels: (item.labels ?? []).map((l: any) => (typeof l === "string" ? l : l.name)),
        createdAt: item.created_at,
        updatedAt: item.updated_at,
        url: item.html_url,
      }));
      return { org, totalCount: data?.total_count ?? items.length, count: items.length, pullRequests: items };
    },
  );

  const JS_LOCKFILE_BASENAMES = new Set([
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "npm-shrinkwrap.json",
    "bun.lock",
    "bun.lockb",
  ]);

  async function detectDevDependenciesOnly(repoName: string, pr: any, files: any[]): Promise<boolean> {
    if (!options.allowDevMajor) return false;
    const baseSha = String(pr?.base?.sha ?? "").trim();
    const headSha = String(pr?.head?.sha ?? "").trim();
    if (!baseSha || !headSha) return false;

    const names = files
      .map((f: any) => String(typeof f === "string" ? f : f?.filename ?? "").replace(/^\/+/, ""))
      .filter(Boolean);
    if (names.length === 0) return false;

    const packageJsonPaths: string[] = [];
    for (const name of names) {
      const base = name.toLowerCase().split("/").pop() || "";
      if (base === "package.json") {
        packageJsonPaths.push(name);
      } else if (!JS_LOCKFILE_BASENAMES.has(base)) {
        return false;
      }
    }
    if (packageJsonPaths.length === 0) return false;

    const readText = async (filePath: string, ref: string): Promise<string | null> => {
      const parts = filePath.split("/").filter(Boolean);
      if (parts.includes("..")) return null;
      try {
        const data = await request("GET", `${root(repoName)}/contents/${parts.map(encodeURIComponent).join("/")}`, {
          query: { ref },
        });
        if (!data || Array.isArray(data) || data.encoding !== "base64" || typeof data.content !== "string") {
          return null;
        }
        return Buffer.from(data.content, "base64").toString("utf8");
      } catch {
        return null;
      }
    };

    for (const filePath of packageJsonPaths) {
      const [baseText, headText] = await Promise.all([readText(filePath, baseSha), readText(filePath, headSha)]);
      if (!baseText || !headText || !isDevDependenciesOnlyPackageJsonChange(baseText, headText)) {
        return false;
      }
    }
    return true;
  }

  add(
    "merge_dependabot_pr",
    `Policy-gated dependency PR merge in ${org} (current mode: ${mergeMode}). Programmatically enforces allowlisted dependency files, exact head SHA, passing GitHub CI (or verified local validation), patch/minor semver${options.allowDevMajor ? " (plus devDependencies-only major bumps with substantive passing CI)" : ""}${options.allowAgentDependencyPrs ? ", and eligible neo/* dependency-only patch/minor PRs" : ""}.`,
    {
      ...repo,
      number,
      pullNumber: number,
      expectedHeadSha: string,
      mergeMethod: { type: "string", enum: ["squash", "merge", "rebase"], default: "squash" },
      localValidationPassed: { type: "boolean", default: false },
      localValidationSummary: string,
      isSecurityUpdate: { type: "boolean", default: false },
    },
    ["repo", "expectedHeadSha"],
    async a => {
      const repoName = clean(a.repo);
      const num = integer(a.number ?? a.pullNumber);
      const expectedHeadSha = String(a.expectedHeadSha ?? "").trim();
      const mergeMethod = String(a.mergeMethod ?? "squash");
      const base = `${root(repoName)}/pulls/${num}`;

      const [pr, filesPage, verification] = await Promise.all([
        request("GET", base),
        fetchPaginatedArray(gh, `${base}/files`, {}, 200),
        gh.verifyPullRequest(repoName, num),
      ]);

      const bumpInfo = classifyDependabotBump({ title: pr?.title, body: pr?.body });
      const devDependenciesOnly =
        options.allowDevMajor && bumpInfo.bump === "major"
          ? await detectDevDependenciesOnly(repoName, pr, filesPage.items)
          : false;

      const decision = evaluateDependabotPrMerge({
        mode: mergeMode,
        pr,
        files: filesPage.items,
        verification,
        expectedHeadSha,
        localValidationPassed: Boolean(a.localValidationPassed),
        localValidationSummary: String(a.localValidationSummary ?? ""),
        isSecurityUpdate: Boolean(a.isSecurityUpdate),
        allowAgentDependencyPrs: Boolean(options.allowAgentDependencyPrs),
        allowedAgentAuthors: options.allowedAgentAuthors,
        allowDevMajor: Boolean(options.allowDevMajor),
        devDependenciesOnly,
      });

      if (!decision.allowed) {
        return {
          merged: false,
          dryRun: decision.dryRun,
          wouldMerge: decision.wouldMerge,
          decision,
          pr: { repo: repoName, number: num, title: pr.title, url: pr.html_url, headSha: pr.head?.sha },
        };
      }

      let mergeResult: any;
      try {
        mergeResult = await request("PUT", `${base}/merge`, {
          body: { sha: expectedHeadSha, merge_method: mergeMethod },
        });
      } catch (err: any) {
        if (mergeMethod === "squash" && err?.status === 405 && /squash/i.test(String(err.message))) {
          mergeResult = await request("PUT", `${base}/merge`, {
            body: { sha: expectedHeadSha, merge_method: "merge" },
          });
        } else {
          throw err;
        }
      }

      return {
        merged: Boolean(mergeResult?.merged),
        dryRun: false,
        wouldMerge: true,
        decision,
        pr: { repo: repoName, number: num, title: pr.title, url: pr.html_url, headSha: pr.head?.sha },
        mergeResult: { sha: mergeResult?.sha ?? null, message: mergeResult?.message ?? null },
      };
    },
  );

  return tools;
}

async function fetchCodeScanningAlerts(
  gh: GitHubAppClient,
  path: string,
  {
    state = "open",
    severity,
    toolName,
    ref,
    limit = 100,
    fallbackRepo = null,
  }: {
    state?: string;
    severity?: string;
    toolName?: string;
    ref?: string;
    limit?: number;
    fallbackRepo?: string | null;
  } = {},
) {
  const severities = parseCodeScanningSeverities(severity);
  const baseQuery: Record<string, unknown> = {
    state,
    ...(toolName ? { tool_name: toolName } : {}),
    ...(ref ? { ref } : {}),
    sort: "created",
    direction: "desc",
  };

  if (severities.length <= 1) {
    const query = severities.length === 1 ? { ...baseQuery, severity: severities[0] } : baseQuery;
    const { items, hasMore } = await fetchPaginatedArray(gh, path, query, limit);
    return { items: items.map(a => summarizeCodeScanningAlert(a, fallbackRepo)), hasMore };
  }

  const pages = await Promise.all(
    severities.map(async sev => {
      const { items, hasMore } = await fetchPaginatedArray(gh, path, { ...baseQuery, severity: sev }, limit);
      return { items: items.map(a => summarizeCodeScanningAlert(a, fallbackRepo)), hasMore };
    }),
  );
  return mergeCodeScanningAlertPages(pages, limit);
}

/** GitHub Code Scanning (CodeQL) inspection tools (with optional approval-gated dismissal). */
export function codeScanningTools(gh: GitHubAppClient, options: CodeScanningToolOptions = {}): StdioTool[] {
  const { org, request } = gh;
  const clean = (arg: unknown) => simple(typeof arg === "string" && arg.toLowerCase().startsWith(org.toLowerCase() + "/")
    ? arg.slice(org.length + 1) : arg);
  const root = (arg: unknown) => "/repos/" + simple(org) + "/" + clean(arg);
  const tools: StdioTool[] = [];

  function add(name: string, description: string, properties: Row, required: string[], handler: (args: Row) => Promise<unknown>) {
    tools.push({
      name,
      description,
      inputSchema: { type: "object", properties, required },
      async handler(args) {
        const value = await handler(args);
        if (value && typeof value === "object" && "content" in value) return value as ReturnType<typeof jsonResult>;
        return typeof value === "string" ? textResult(value) : jsonResult(value);
      },
    });
  }

  add(
    "list_org_code_scanning_alerts",
    `List CodeQL / code-scanning alerts across all repositories in ${org}. Returns available: false (instead of failing) if Code Scanning is not enabled or the GitHub App lacks security_events: read.`,
    {
      state: { type: "string", enum: ["open", "closed", "dismissed", "fixed"], default: "open" },
      severity: { type: "string", description: "Optional single or comma-separated severities (critical, high, medium, low, error, warning, note)." },
      toolName: { type: "string", description: "Optional code-scanning tool name filter (e.g. 'CodeQL')." },
      limit: { type: "integer", minimum: 1, maximum: 300, default: 100 },
    },
    [],
    async a => {
      const state = String(a.state ?? "open");
      const toolName = a.toolName ? String(a.toolName) : undefined;
      const severity = a.severity ? String(a.severity) : undefined;
      const limit = Math.min(300, integer(a.limit ?? 100));
      try {
        const { items: alerts, hasMore } = await fetchCodeScanningAlerts(
          gh,
          `/orgs/${encodeURIComponent(org)}/code-scanning/alerts`,
          { state, severity, toolName, limit },
        );
        const { bySeverity, byRepo, byTool } = aggregateCodeScanningAlerts(alerts);
        return {
          org,
          available: true,
          state,
          ...(toolName ? { toolName } : {}),
          count: alerts.length,
          hasMore,
          bySeverity,
          byRepo,
          byTool,
          alerts,
        };
      } catch (err) {
        const unavailable = classifyCodeScanningError(err, { org });
        if (unavailable) {
          return {
            org,
            ...unavailable,
            state,
            ...(toolName ? { toolName } : {}),
            count: 0,
            hasMore: false,
            bySeverity: {},
            byRepo: {},
            byTool: {},
            alerts: [],
          };
        }
        throw err;
      }
    },
  );

  add(
    "list_code_scanning_alerts",
    `List CodeQL / code-scanning alerts for a single ${org} repository. Returns available: false if Code Scanning is not enabled on the repository or unpermitted.`,
    {
      ...repo,
      state: { type: "string", enum: ["open", "closed", "dismissed", "fixed"], default: "open" },
      severity: { type: "string", description: "Optional single or comma-separated severities (critical, high, medium, low, error, warning, note)." },
      toolName: { type: "string", description: "Optional code-scanning tool name filter (e.g. 'CodeQL')." },
      ref: { type: "string", description: "Optional Git reference filter (e.g. 'refs/heads/main')." },
      limit: { type: "integer", minimum: 1, maximum: 200, default: 100 },
    },
    ["repo"],
    async a => {
      const repoName = clean(a.repo);
      const state = String(a.state ?? "open");
      const toolName = a.toolName ? String(a.toolName) : undefined;
      const severity = a.severity ? String(a.severity) : undefined;
      const ref = a.ref ? String(a.ref) : undefined;
      const limit = Math.min(200, integer(a.limit ?? 100));
      try {
        const { items: alerts, hasMore } = await fetchCodeScanningAlerts(
          gh,
          `${root(repoName)}/code-scanning/alerts`,
          { state, severity, toolName, ref, limit, fallbackRepo: repoName },
        );
        return {
          org,
          repo: repoName,
          available: true,
          state,
          ...(toolName ? { toolName } : {}),
          ...(ref ? { ref } : {}),
          count: alerts.length,
          hasMore,
          alerts,
        };
      } catch (err) {
        const unavailable = classifyCodeScanningError(err, { org, repo: repoName });
        if (unavailable) {
          return {
            org,
            repo: repoName,
            ...unavailable,
            state,
            ...(toolName ? { toolName } : {}),
            ...(ref ? { ref } : {}),
            count: 0,
            hasMore: false,
            alerts: [],
          };
        }
        throw err;
      }
    },
  );

  add(
    "get_code_scanning_alert",
    `Get full details, rule remediation help, dataflow message markdown, and location for a single CodeQL / code-scanning alert in ${org}.`,
    { ...repo, number },
    ["repo", "number"],
    async a => {
      const repoName = clean(a.repo);
      const num = integer(a.number);
      try {
        const alert = await request("GET", `${root(repoName)}/code-scanning/alerts/${num}`);
        return { org, available: true, alert: summarizeCodeScanningAlert(alert, repoName, { includeHelp: true }) };
      } catch (err) {
        const unavailable = classifyCodeScanningError(err, { org, repo: repoName });
        if (unavailable) return { org, repo: repoName, number: num, ...unavailable, alert: null };
        throw err;
      }
    },
  );

  if (options.allowApprovedDismissal) {
    add(
      "dismiss_code_scanning_alert",
      `Dismiss a CodeQL / code-scanning alert in ${org} ONLY after explicit human approval in an interactive Slack thread (never during scheduled runs). Records approver and rationale in the GitHub dismissal audit comment.`,
      {
        ...repo,
        number,
        dismissedReason: { type: "string", enum: ["false positive", "won't fix", "used in tests"] },
        dismissedComment: string,
        approvedBy: string,
        approvalContext: string,
      },
      ["repo", "number", "dismissedReason", "dismissedComment", "approvedBy", "approvalContext"],
      async a => {
        const repoName = clean(a.repo);
        const num = integer(a.number);
        const reason = String(a.dismissedReason ?? "").trim() as CodeScanningDismissalReason;
        if (!VALID_CODE_SCANNING_DISMISSAL_REASONS.has(reason)) {
          return errorResult(
            `Invalid dismissedReason "${reason}". Expected one of: ${[...VALID_CODE_SCANNING_DISMISSAL_REASONS].join(", ")}.`,
          );
        }
        const comment = String(a.dismissedComment ?? "").trim();
        if (!comment) return errorResult("dismissedComment must be non-empty.");
        const approverCheck = isValidHumanApprover(a.approvedBy, a.approvalContext);
        if (!approverCheck.ok) {
          return errorResult(approverCheck.reason ?? "Explicit human approval is required.");
        }
        const approvedBy = String(a.approvedBy).trim();
        const approvalContext = String(a.approvalContext).trim();
        const auditComment = `${comment} [Approved by ${approvedBy}; ${approvalContext}]`.slice(0, 280);
        try {
          const updated = await request("PATCH", `${root(repoName)}/code-scanning/alerts/${num}`, {
            body: {
              state: "dismissed",
              dismissed_reason: reason,
              dismissed_comment: auditComment,
            },
          });
          return {
            org,
            repo: repoName,
            number: num,
            dismissed: true,
            available: true,
            state: updated?.state ?? "dismissed",
            dismissedReason: updated?.dismissed_reason ?? reason,
            dismissedComment: updated?.dismissed_comment ?? auditComment,
            url: updated?.html_url ?? null,
          };
        } catch (err) {
          const unavailable = classifyCodeScanningError(err, { org, repo: repoName, forWrite: true });
          if (unavailable) {
            return { org, repo: repoName, number: num, dismissed: false, ...unavailable };
          }
          throw err;
        }
      },
    );
  }

  return tools;
}

/** Additional write and credential tools are opt-in. Keep local choices with the caller. */
export function gitHubTools(gh: GitHubAppClient, options: Options = {}) {
  const { org, request } = gh;
  const clean = (arg: unknown) => simple(typeof arg === "string" && arg.toLowerCase().startsWith(org.toLowerCase() + "/")
    ? arg.slice(org.length + 1) : arg);
  const root = (arg: unknown) => "/repos/" + simple(org) + "/" + clean(arg);
  const tools: StdioTool[] = [];
  function add(name: string, description: string, properties: Row, required: string[], handler: (args: Row) => Promise<unknown>) {
    tools.push({
      name,
      description,
      inputSchema: { type: "object", properties, required },
      async handler(args) {
        const value = await handler(args);
        if (value && typeof value === "object" && "content" in value) return value as ReturnType<typeof jsonResult>;
        return typeof value === "string" ? textResult(value) : jsonResult(value);
      },
    });
  }
  const pagination = (a: Row, size: number) => ({ per_page: Math.min(100, integer(a.perPage ?? a.limit ?? size)), page: integer(a.page ?? 1) });

  add("list_repos", "List installation repositories (paginated when page is omitted).", { ...page, includeArchived: flag }, [], async a => {
    const includeArchived = a.includeArchived !== false;
    if (a.page !== undefined) {
      const data = await request("GET", "/installation/repositories", { query: pagination(a, 50) });
      const repositories = (data.repositories ?? [])
        .filter((r: Row) => includeArchived || !r.archived)
        .map((r: Row) => ({
          name: r.name, fullName: r.full_name, private: r.private, description: r.description,
          defaultBranch: r.default_branch, pushedAt: r.pushed_at, url: r.html_url, htmlUrl: r.html_url, archived: r.archived,
        }));
      return { org, totalCount: data.total_count, count: repositories.length, repositories };
    }
    const maxLimit = Math.min(500, integer(a.perPage ?? a.limit ?? 200));
    const all: Row[] = [];
    let currentPage = 1;
    let totalCount: number | undefined;
    while (all.length < maxLimit) {
      const perPage = Math.min(100, maxLimit - all.length);
      const data = await request("GET", "/installation/repositories", { query: { per_page: perPage, page: currentPage } });
      if (typeof data?.total_count === "number") totalCount = data.total_count;
      const batch: Row[] = Array.isArray(data?.repositories) ? data.repositories : [];
      if (batch.length === 0) break;
      all.push(...batch);
      if (batch.length < perPage || (totalCount !== undefined && all.length >= totalCount)) break;
      currentPage += 1;
    }
    const repositories = all
      .filter((r: Row) => includeArchived || !r.archived)
      .slice(0, maxLimit)
      .map((r: Row) => ({
        name: r.name, fullName: r.full_name, private: r.private, description: r.description,
        defaultBranch: r.default_branch, pushedAt: r.pushed_at, url: r.html_url, htmlUrl: r.html_url, archived: r.archived,
      }));
    return { org, totalCount: totalCount ?? repositories.length, count: repositories.length, repositories };
  });

  add("get_file", "Read a file or directory.", { ...repo, path: string, ref: string }, ["repo", "path"], async a => {
    const path = String(a.path).split("/").filter(Boolean);
    if (path.includes("..")) throw Error("Invalid file path.");
    const data = await request("GET", root(a.repo) + "/contents/" + path.map(encodeURIComponent).join("/"), { query: { ref: a.ref } });
    if (Array.isArray(data)) return data.map(({ name, path, type, size }) => ({ name, path, type, size }));
    return data.encoding === "base64" ? Buffer.from(data.content, "base64").toString("utf8") : data;
  });

  add("list_prs", "List pull requests.", { ...repo, ...page, state: string }, ["repo"], async a =>
    (await request("GET", root(a.repo) + "/pulls", { query: { state: a.state ?? "open", ...pagination(a, 30) } }))
      .map((p: Row) => ({
        number: p.number, title: p.title, state: p.state, draft: p.draft, url: p.html_url, htmlUrl: p.html_url,
        head: (p.head as Row)?.ref, base: (p.base as Row)?.ref, user: (p.user as Row)?.login, updatedAt: p.updated_at,
      })));

  add("get_pr", "Read a PR by number, including reviews, comments, files and checks.", { ...repo, number, pullNumber: number, includeDiff: flag }, ["repo"], async a => {
    const num = integer(a.number ?? a.pullNumber);
    const path = root(a.repo) + "/pulls/" + num;
    const read = (suffix: string) => request("GET", path + suffix, { query: { per_page: 100 } });
    const [p, files, reviews, comments] = await Promise.all([
      read(""),
      read("/files"),
      read("/reviews"),
      request("GET", `${root(a.repo)}/issues/${num}/comments`, { query: { per_page: 30 } }).catch(() => []),
    ]);
    const checks = p.head?.sha ? await request("GET", root(a.repo) + "/commits/" + p.head.sha + "/check-runs").catch(() => null) : null;
    return {
      number: p.number, title: p.title, state: p.state, draft: p.draft, merged: p.merged, mergeable: p.mergeable,
      mergeableState: p.mergeable_state,
      labels: (Array.isArray(p.labels) ? p.labels : []).map((l: any) => (typeof l === "string" ? l : l?.name)),
      body: p.body, user: p.user?.login, url: p.html_url, htmlUrl: p.html_url,
      head: { ref: p.head?.ref, sha: p.head?.sha }, base: { ref: p.base?.ref, sha: p.base?.sha },
      files: files.map(({ filename, status, additions, deletions }: Row) => ({ filename, status, additions, deletions })),
      reviews: reviews.map((r: Row) => ({ user: (r.user as Row)?.login, state: r.state, body: r.body, submittedAt: r.submitted_at })),
      recentComments: (Array.isArray(comments) ? comments : []).slice(-10).map((c: any) => ({
        user: c.user?.login, createdAt: c.created_at, body: typeof c.body === "string" ? c.body.slice(0, 1000) : "",
      })),
      checks: checks?.check_runs?.map((r: Row) => ({ name: r.name, status: r.status, conclusion: r.conclusion, url: r.html_url })) ?? null,
      ...(a.includeDiff === true && { diff: await request("GET", path, { accept: "application/vnd.github.diff" }) }),
    };
  });

  add("list_workflow_runs", "List workflow runs.", { ...repo, branch: string, ...page }, ["repo"], async a =>
    (await request("GET", root(a.repo) + "/actions/runs", { query: { branch: a.branch, ...pagination(a, 15) } }))
      .workflow_runs.map((r: Row) => ({
        id: r.id, name: r.name, status: r.status, conclusion: r.conclusion,
        branch: r.head_branch, sha: r.head_sha, headSha: r.head_sha, url: r.html_url, htmlUrl: r.html_url, createdAt: r.created_at,
      })));

  if (options.jobs) {
    add("get_workflow_run_jobs", "Inspect jobs and steps.", { ...repo, runId: number }, ["repo", "runId"], async a =>
      request("GET", root(a.repo) + "/actions/runs/" + integer(a.runId) + "/jobs", { query: { per_page: 100 } }));
  }

  add("search_code", "Find code in this organization or a repository.", { query: string, ...repo, ...page }, ["query"], async a => {
    const q = String(a.query) + " " + (a.repo ? "repo:" + org + "/" + clean(a.repo) : "org:" + org);
    const data = await request("GET", "/search/code", { query: { q, ...pagination(a, 15) } });
    return { totalCount: data.total_count, items: data.items.map((i: Row) => ({ repo: (i.repository as Row)?.name, path: i.path, url: i.html_url, htmlUrl: i.html_url })) };
  });

  if (options.dependabot) {
    tools.push(...dependabotTools(gh, typeof options.dependabot === "object" ? options.dependabot : {}));
  }

  if (options.codeScanning) {
    tools.push(...codeScanningTools(gh, typeof options.codeScanning === "object" ? options.codeScanning : {}));
  }

  if (options.api) {
    const blockRawPrMerge = Boolean(options.dependabot && !options.merge);
    const blockAlertDismissal = Boolean(options.dependabot || options.codeScanning);
    add(
      "api",
      blockRawPrMerge || blockAlertDismissal
        ? "GitHub REST (GET/POST/PUT/PATCH; raw PR merges and alert dismissals disabled — use merge_dependabot_pr for Dependabot merges). Writes require authorization."
        : "GitHub REST. Writes require authorization.",
      { method: { enum: ["GET", "POST", "PUT", "PATCH"], type: "string" }, path: string, query: { type: "object" }, body: { type: "object" } },
      ["method", "path"],
      async a => {
        const method = String(a.method);
        const path = String(a.path);
        if (blockRawPrMerge && method === "PUT" && /\/pulls\/\d+\/merge\/?$/i.test(path)) {
          return errorResult(
            "Direct PR merges via raw api tool are blocked; use merge_dependabot_pr so deterministic merge guardrails are enforced.",
          );
        }
        if (blockAlertDismissal && isAlertDismissalApiCall(method, path)) {
          return errorResult(
            "Dismissing or modifying Dependabot/code-scanning alerts via raw api tool is blocked; alert dismissal requires human review.",
          );
        }
        return request(method, path, { query: a.query as Row, body: a.body });
      },
    );
  }

  if (options.merge) {
    add("merge_pr", "Merge an authorized PR. Supply sha to enforce the reviewed head.", {
      ...repo, pullNumber: number, mergeMethod: string, commitTitle: string, commitMessage: string, sha: string,
    }, ["repo", "pullNumber"], async a => {
      const mergeMethod = a.mergeMethod ?? "squash";
      const r = await request("PUT", root(a.repo) + "/pulls/" + integer(a.pullNumber) + "/merge", {
        body: { merge_method: mergeMethod, commit_title: a.commitTitle, commit_message: a.commitMessage, sha: a.sha },
      });
      return { repo: org + "/" + clean(a.repo), pullNumber: a.pullNumber, mergeMethod, ...r };
    });
  }

  if (options.approvedPrMerge) {
    add(
      "merge_approved_pr",
      `Merge an open pull request in ${org} ONLY after explicit human approval in an interactive Slack thread (never during scheduled runs). Enforces exact head SHA, clean mergeable state, non-failing CI checks, and human approver audit trail.`,
      {
        ...repo,
        number,
        pullNumber: number,
        expectedHeadSha: string,
        approvedBy: string,
        approvalContext: string,
        mergeMethod: { type: "string", enum: ["squash", "merge", "rebase"], default: "squash" },
      },
      ["repo", "expectedHeadSha", "approvedBy", "approvalContext"],
      async a => {
        const repoName = clean(a.repo);
        const num = integer(a.number ?? a.pullNumber);
        const expectedHeadSha = String(a.expectedHeadSha ?? "").trim();
        const mergeMethod = String(a.mergeMethod ?? "squash");
        const approvedBy = String(a.approvedBy ?? "").trim();
        const approvalContext = String(a.approvalContext ?? "").trim();
        const base = `${root(repoName)}/pulls/${num}`;

        const [pr, verification] = await Promise.all([
          request("GET", base),
          gh.verifyPullRequest(repoName, num),
        ]);

        const decision = evaluateApprovedPrMerge({
          pr,
          verification,
          expectedHeadSha,
          approvedBy,
          approvalContext,
        });

        if (!decision.allowed) {
          return {
            merged: false,
            decision,
            pr: { repo: repoName, number: num, title: pr?.title, url: pr?.html_url, headSha: pr?.head?.sha },
          };
        }

        const commitMessage = `Merged following explicit approval from ${approvedBy} (${approvalContext}).`;
        let mergeResult: any;
        try {
          mergeResult = await request("PUT", `${base}/merge`, {
            body: { sha: expectedHeadSha, merge_method: mergeMethod, commit_message: commitMessage },
          });
        } catch (err: any) {
          if (mergeMethod === "squash" && err?.status === 405 && /squash/i.test(String(err.message))) {
            mergeResult = await request("PUT", `${base}/merge`, {
              body: { sha: expectedHeadSha, merge_method: "merge", commit_message: commitMessage },
            });
          } else {
            throw err;
          }
        }

        return {
          merged: Boolean(mergeResult?.merged),
          decision,
          pr: { repo: repoName, number: num, title: pr?.title, url: pr?.html_url, headSha: pr?.head?.sha },
          mergeResult: { sha: mergeResult?.sha ?? null, message: mergeResult?.message ?? null },
        };
      },
    );
  }

  if (options.grants) {
    add(
      "scoped_git_token",
      "Issue a temporary token for one repository (and optional sibling repositories for private dependency installs). Never log or persist the token.",
      {
        ...repo,
        write: flag,
        additionalRepos: {
          type: "array",
          items: string,
          description: "Optional additional org repositories (up to 4) needed to clone/install private dependencies.",
        },
      },
      ["repo"],
      async a => {
        const name = clean(a.repo);
        const isWrite = a.write === true;
        const permissions = isWrite ? options.grants?.write : options.grants?.read;
        const optionalPermissions = isWrite ? options.grants?.optionalWrite : options.grants?.optionalRead;
        if (!permissions || !Object.keys(permissions).length) throw new Error("Requested grant is disabled.");

        const extraRaw = Array.isArray(a.additionalRepos) ? a.additionalRepos : [];
        const repositories = [name];
        for (const entry of extraRaw.slice(0, 4)) {
          const cleanedExtra = clean(entry);
          if (!repositories.includes(cleanedExtra)) repositories.push(cleanedExtra);
        }

        const hasOptional = Boolean(optionalPermissions && Object.keys(optionalPermissions).length > 0);
        if (hasOptional) {
          try {
            const grant = await gh.mintInstallationToken({
              repositories,
              permissions: { ...permissions, ...optionalPermissions },
            });
            return {
              org,
              repo: name,
              repositories,
              cloneUrl: "https://github.com/" + org + "/" + name + ".git",
              ...grant,
            };
          } catch (err: any) {
            if (err?.status !== 422) throw err;
            const grant = await gh.mintInstallationToken({ repositories, permissions });
            return {
              org,
              repo: name,
              repositories,
              cloneUrl: "https://github.com/" + org + "/" + name + ".git",
              missingOptionalPermissions: Object.keys(optionalPermissions ?? {}),
              ...grant,
            };
          }
        }

        const grant = await gh.mintInstallationToken({ repositories, permissions });
        return {
          org,
          repo: name,
          repositories,
          cloneUrl: "https://github.com/" + org + "/" + name + ".git",
          ...grant,
        };
      },
    );
  }

  return tools;
}
