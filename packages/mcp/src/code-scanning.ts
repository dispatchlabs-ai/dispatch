/**
 * Helpers for GitHub Code Scanning (CodeQL) alert querying, summarization,
 * and graceful handling when Code Scanning is disabled or unpermitted.
 */

export type CodeScanningSeverity = "critical" | "high" | "medium" | "low" | "error" | "warning" | "note";
export type CodeScanningDismissalReason = "false positive" | "won't fix" | "used in tests";

export const VALID_CODE_SCANNING_DISMISSAL_REASONS: ReadonlySet<CodeScanningDismissalReason> = new Set([
  "false positive",
  "won't fix",
  "used in tests",
]);

export const VALID_CODE_SCANNING_SEVERITIES: ReadonlySet<CodeScanningSeverity> = new Set([
  "critical",
  "high",
  "medium",
  "low",
  "error",
  "warning",
  "note",
]);

const NON_PRODUCTION_CLASSIFICATIONS = new Set(["test", "generated", "library"]);

export function parseCodeScanningSeverities(raw: unknown): CodeScanningSeverity[] {
  if (raw === undefined || raw === null) return [];
  const text = String(raw).trim();
  if (!text) return [];
  const parsed: CodeScanningSeverity[] = [];
  const seen = new Set<CodeScanningSeverity>();
  for (const part of text.split(",")) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    if (!VALID_CODE_SCANNING_SEVERITIES.has(token as CodeScanningSeverity)) {
      throw new Error(
        `Invalid code scanning severity "${part.trim()}". Expected one of: ${[...VALID_CODE_SCANNING_SEVERITIES].join(", ")}`,
      );
    }
    const sev = token as CodeScanningSeverity;
    if (!seen.has(sev)) {
      seen.add(sev);
      parsed.push(sev);
    }
  }
  return parsed;
}

export function extractCweIds(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const cwes: string[] = [];
  const seen = new Set<string>();
  for (const tag of tags) {
    const match = /(?:^|\/)cwe-(\d+)$/i.exec(String(tag ?? "").trim());
    if (!match) continue;
    const id = `CWE-${match[1]}`;
    if (!seen.has(id)) {
      seen.add(id);
      cwes.push(id);
    }
  }
  return cwes;
}

export interface CodeScanningAlertSummary {
  number: number | null;
  repo: string | null;
  state: string | null;
  toolName: string | null;
  toolVersion: string | null;
  severity: string | null;
  securitySeverityLevel: string | null;
  ruleSeverity: string | null;
  ruleId: string | null;
  ruleDescription: string | null;
  ruleFullDescription: string | null;
  cweIds: string[];
  ref: string | null;
  commitSha: string | null;
  category: string | null;
  classifications: string[];
  isTestOrGenerated: boolean;
  path: string | null;
  startLine: number | null;
  endLine: number | null;
  startColumn: number | null;
  endColumn: number | null;
  message: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  url: string | null;
  ruleTags?: string[];
  messageMarkdown?: string | null;
  ruleHelp?: string | null;
}

export function summarizeCodeScanningAlert(
  alert: any,
  fallbackRepo: string | null = null,
  { includeHelp = false }: { includeHelp?: boolean } = {},
): CodeScanningAlertSummary {
  const rule = alert?.rule ?? {};
  const tool = alert?.tool ?? {};
  const instance = alert?.most_recent_instance ?? {};
  const location = instance?.location ?? {};
  const message = instance?.message ?? {};
  const ruleTags: string[] = Array.isArray(rule.tags) ? rule.tags.map(String) : [];
  const classifications: string[] = Array.isArray(instance.classifications)
    ? instance.classifications.map((c: unknown) => String(c))
    : [];

  const summary: CodeScanningAlertSummary = {
    number: alert?.number ?? null,
    repo: alert?.repository?.name ?? fallbackRepo,
    state: alert?.state ?? null,
    toolName: tool.name ?? null,
    toolVersion: tool.version ?? null,
    severity: rule.security_severity_level ?? rule.severity ?? null,
    securitySeverityLevel: rule.security_severity_level ?? null,
    ruleSeverity: rule.severity ?? null,
    ruleId: rule.id ?? null,
    ruleDescription: rule.description ?? null,
    ruleFullDescription: rule.full_description ?? null,
    cweIds: extractCweIds(ruleTags),
    ref: instance.ref ?? null,
    commitSha: instance.commit_sha ?? null,
    category: instance.category ?? null,
    classifications,
    isTestOrGenerated: classifications.some(c => NON_PRODUCTION_CLASSIFICATIONS.has(c.toLowerCase())),
    path: location.path ?? null,
    startLine: location.start_line ?? null,
    endLine: location.end_line ?? null,
    startColumn: location.start_column ?? null,
    endColumn: location.end_column ?? null,
    message: message.text ?? null,
    createdAt: alert?.created_at ?? null,
    updatedAt: alert?.updated_at ?? null,
    url: alert?.html_url ?? null,
  };

  if (includeHelp) {
    summary.ruleTags = ruleTags;
    summary.messageMarkdown = message.markdown ?? null;
    summary.ruleHelp = typeof rule.help === "string" && rule.help.trim() ? rule.help.slice(0, 6000) : null;
  }

  return summary;
}

export function aggregateCodeScanningAlerts(alerts: readonly CodeScanningAlertSummary[]) {
  const bySeverity: Record<string, number> = {};
  const byRepo: Record<string, number> = {};
  const byTool: Record<string, number> = {};
  for (const a of alerts) {
    const sev = a.severity || "unknown";
    bySeverity[sev] = (bySeverity[sev] || 0) + 1;
    const repo = a.repo || "unknown";
    byRepo[repo] = (byRepo[repo] || 0) + 1;
    const tool = a.toolName || "unknown";
    byTool[tool] = (byTool[tool] || 0) + 1;
  }
  return { bySeverity, byRepo, byTool };
}

export function mergeCodeScanningAlertPages(
  pages: readonly { items: readonly CodeScanningAlertSummary[]; hasMore?: boolean }[],
  limit: number,
) {
  const byKey = new Map<string, CodeScanningAlertSummary>();
  let anyHasMore = false;

  for (const page of pages) {
    if (page?.hasMore) anyHasMore = true;
    for (const item of page?.items ?? []) {
      const key = `${item?.repo ?? ""}#${item?.number ?? ""}`;
      if (!byKey.has(key)) byKey.set(key, item);
    }
  }

  const merged = [...byKey.values()].sort((a, b) => {
    const tsA = Date.parse(a?.createdAt ?? "") || 0;
    const tsB = Date.parse(b?.createdAt ?? "") || 0;
    if (tsB !== tsA) return tsB - tsA;
    return (Number(b?.number) || 0) - (Number(a?.number) || 0);
  });

  return {
    items: merged.slice(0, limit),
    hasMore: anyHasMore || merged.length > limit,
  };
}

export interface CodeScanningUnavailableResult {
  available: false;
  reason: "permission_or_plan_unavailable" | "not_enabled";
  status: 403 | 404;
  message: string;
}

export function classifyCodeScanningError(
  err: any,
  { org = "", repo = null, forWrite = false }: { org?: string; repo?: string | null; forWrite?: boolean } = {},
): CodeScanningUnavailableResult | null {
  const status = err?.status;
  const scope = repo ? `${org}/${repo}` : org;
  if (status === 403) {
    return {
      available: false,
      reason: "permission_or_plan_unavailable",
      status: 403,
      message: forWrite
        ? `Code scanning alert dismissal is not permitted for ${scope} (HTTP 403). Ensure the GitHub App has repository permission "Code scanning alerts: Read & write" (security_events: write) approved on the ${org} installation.`
        : `Code scanning alerts are not accessible for ${scope} (HTTP 403). Ensure the GitHub App has repository permission "Code scanning alerts: Read-only" (security_events: read) approved on the ${org} installation and that Code Scanning is enabled.`,
    };
  }
  if (status === 404) {
    return {
      available: false,
      reason: "not_enabled",
      status: 404,
      message: `Code scanning is not enabled or no analysis/alert was found for ${scope} (HTTP 404).`,
    };
  }
  return null;
}

export function isAlertDismissalApiCall(method: unknown, path: unknown): boolean {
  const cleanPath = String(path ?? "").split(/[?#]/, 1)[0] ?? "";
  return (
    String(method ?? "").toUpperCase() === "PATCH" &&
    /\/(?:code-scanning|dependabot)\/alerts\/\d+\/?$/i.test(cleanPath)
  );
}
