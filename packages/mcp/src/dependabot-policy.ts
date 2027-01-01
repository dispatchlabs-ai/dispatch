/**
 * Deterministic Dependabot auto-merge policy enforced in Coordinator MCP code.
 * Keeps merge guardrails programmatic rather than prompt-only.
 */

export type DependabotMergeMode =
  | "auto-merge-patch-minor"
  | "auto-merge-security"
  | "dry-run"
  | "off";

export type SemverBump = "none" | "patch" | "minor" | "downgrade" | "unknown" | "major";

export const VALID_MERGE_MODES: ReadonlySet<DependabotMergeMode> = new Set([
  "auto-merge-patch-minor",
  "auto-merge-security",
  "dry-run",
  "off",
]);

export function resolveMergeMode(
  raw: unknown,
  fallback: DependabotMergeMode = "auto-merge-patch-minor",
): DependabotMergeMode {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) return fallback;
  if (VALID_MERGE_MODES.has(value as DependabotMergeMode)) return value as DependabotMergeMode;
  throw new Error(
    `Invalid SECURITY_AGENT_MERGE_MODE "${String(raw)}". Expected one of: ${[...VALID_MERGE_MODES].join(", ")}`,
  );
}

const DEPENDABOT_AUTHORS = new Set(["dependabot[bot]", "app/dependabot"]);
const AUTOMATED_APPROVER_PATTERN =
  /^(?:neo|bot|auto|automated|self|system|cron|schedule|scheduled|dependabot|dispatchworks)(?:\[bot\])?$/i;

export function isValidHumanApprover(
  approvedBy: unknown,
  approvalContext: unknown,
): { ok: boolean; reason?: string } {
  const approver = String(approvedBy ?? "").trim();
  const context = String(approvalContext ?? "").trim();
  if (!approver || approver.length < 2) {
    return { ok: false, reason: "Missing explicit human approver (approvedBy)." };
  }
  if (AUTOMATED_APPROVER_PATTERN.test(approver) || /\[bot\]$/i.test(approver)) {
    return {
      ok: false,
      reason: `Approver "${approver}" appears automated; explicit human approval from an interactive Slack thread is required.`,
    };
  }
  if (!context || context.length < 8) {
    return {
      ok: false,
      reason: "Missing approvalContext citing the interactive Slack thread or human approval message.",
    };
  }
  if (/\b(?:scheduled\s+run|cron\s+run|daily\s+review)\b/i.test(context)) {
    return {
      ok: false,
      reason: "Approval context indicates a scheduled run; interactive human approval is required.",
    };
  }
  return { ok: true };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Returns true iff both inputs are valid package.json objects, `devDependencies`
 * changed, and every other top-level field (including `dependencies`,
 * `peerDependencies`, `optionalDependencies`, `overrides`, `scripts`, etc.) is identical.
 */
export function isDevDependenciesOnlyPackageJsonChange(baseText: string, headText: string): boolean {
  let baseObj: unknown;
  let headObj: unknown;
  try {
    baseObj = JSON.parse(baseText);
    headObj = JSON.parse(headText);
  } catch {
    return false;
  }
  if (
    !baseObj || typeof baseObj !== "object" || Array.isArray(baseObj) ||
    !headObj || typeof headObj !== "object" || Array.isArray(headObj)
  ) {
    return false;
  }
  const baseRec = baseObj as Record<string, unknown>;
  const headRec = headObj as Record<string, unknown>;
  const keys = new Set([...Object.keys(baseRec), ...Object.keys(headRec)]);
  if (!keys.has("devDependencies")) return false;
  if (canonicalJson(baseRec.devDependencies) === canonicalJson(headRec.devDependencies)) {
    return false;
  }
  for (const key of keys) {
    if (key === "devDependencies") continue;
    if (canonicalJson(baseRec[key]) !== canonicalJson(headRec[key])) {
      return false;
    }
  }
  return true;
}

const ALWAYS_ALLOWED_BASENAMES = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "npm-shrinkwrap.json",
  "bun.lock",
  "bun.lockb",
  "pyproject.toml",
  "poetry.lock",
  "uv.lock",
  "pipfile",
  "pipfile.lock",
  "setup.py",
  "setup.cfg",
  "gemfile",
  "gemfile.lock",
  "go.mod",
  "go.sum",
  "cargo.toml",
  "cargo.lock",
  "composer.json",
  "composer.lock",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "gradle.lockfile",
  "libs.versions.toml",
  "directory.packages.props",
  "packages.lock.json",
  ".terraform.lock.hcl",
]);

export function isAllowedDependabotFile(filename: unknown, headRef = ""): boolean {
  const normalized = String(filename ?? "").replace(/^\/+/, "");
  if (!normalized || normalized.includes("..")) return false;

  const lower = normalized.toLowerCase();
  const base = lower.split("/").pop() || "";

  if (ALWAYS_ALLOWED_BASENAMES.has(base)) return true;

  if (
    /^requirements(?:[-_.][a-z0-9._-]+)?\.txt$/.test(base) ||
    /^constraints(?:[-_.][a-z0-9._-]+)?\.txt$/.test(base) ||
    /(?:^|\/)requirements\/[a-z0-9._-]+\.txt$/.test(lower)
  ) {
    return true;
  }

  if (base.endsWith(".gemspec") || base.endsWith(".csproj")) return true;

  const ref = String(headRef ?? "").toLowerCase();
  if (
    ref.startsWith("dependabot/github_actions/") &&
    (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(lower) ||
      /^\.github\/actions\/.+\/action\.ya?ml$/.test(lower))
  ) {
    return true;
  }

  if (
    ref.startsWith("dependabot/docker/") &&
    (base === "dockerfile" || base.startsWith("dockerfile.") || base.endsWith(".dockerfile"))
  ) {
    return true;
  }

  if (ref.startsWith("dependabot/terraform/") && base.endsWith(".tf")) return true;

  return false;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  raw: string;
}

export function parseSemver(raw: unknown): ParsedSemver | null {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/^[`"'~^>=<\s]+/, "")
    .replace(/(?<![`"'\s,])[`"'\s,]+$/, "")
    .replace(/^v(?=\d)/i, "");
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+][0-9A-Za-z.-]+)?$/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: match[2] !== undefined ? Number(match[2]) : 0,
    patch: match[3] !== undefined ? Number(match[3]) : 0,
    raw: cleaned,
  };
}

export function compareSemverBump(fromRaw: unknown, toRaw: unknown): SemverBump {
  const from = parseSemver(fromRaw);
  const to = parseSemver(toRaw);
  if (!from || !to) return "unknown";
  if (to.major > from.major) return "major";
  if (to.major < from.major) return "downgrade";
  if (to.minor > from.minor) return "minor";
  if (to.minor < from.minor) return "downgrade";
  if (to.patch > from.patch) return "patch";
  if (to.patch < from.patch) return "downgrade";
  return to.raw !== from.raw ? "patch" : "none";
}

const BUMP_RANK: Record<SemverBump, number> = {
  none: 0,
  patch: 1,
  minor: 2,
  downgrade: 3,
  unknown: 4,
  major: 5,
};

function stripDependabotDetails(body: unknown): string {
  return String(body ?? "")
    .replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, "\n")
    .split(/\n---\s*\n/)[0] ?? "";
}

export interface BumpPair {
  from: string;
  to: string;
  source: "title" | "body-line" | "body-table";
  bump: SemverBump;
}

export function classifyDependabotBump({
  title = "",
  body = "",
}: { title?: string; body?: string } = {}): { bump: SemverBump; pairs: BumpPair[] } {
  const rawPairs: Array<{ from: string; to: string; source: BumpPair["source"] }> = [];

  const titleMatch = /\bfrom\s+([^\s]+)\s+to\s+([^\s]+)(?:\s|$)/i.exec(String(title));
  if (titleMatch) {
    rawPairs.push({ from: titleMatch[1], to: titleMatch[2], source: "title" });
  } else {
    const arrowTitleMatch = /\b(v?\d+(?:\.\d+){1,2}(?:[-+][0-9A-Za-z.-]+)?)\s*(?:→|->)\s*(v?\d+(?:\.\d+){1,2}(?:[-+][0-9A-Za-z.-]+)?)(?:\s|$|[),])/i.exec(String(title));
    if (arrowTitleMatch) {
      rawPairs.push({ from: arrowTitleMatch[1], to: arrowTitleMatch[2], source: "title" });
    }
  }

  if (rawPairs.length === 0 && typeof body === "string" && body.trim()) {
    const summary = stripDependabotDetails(body);
    const lineRegex =
      /(?:bumps?|updates?)\s+\[?[^\]\n]+\]?(?:\([^)]+\))?\s+from\s+`?([^\s`]+)`?\s+to\s+`?([^\s`.,;)]+(?:\.[^\s`.,;)]+)*)`?/gi;
    for (const match of summary.matchAll(lineRegex)) {
      rawPairs.push({ from: match[1], to: match[2], source: "body-line" });
    }
    const arrowBodyRegex =
      /`?(v?\d+(?:\.\d+){1,2}(?:[-+][0-9A-Za-z.-]+)?)`?\s*(?:→|->)\s*`?(v?\d+(?:\.\d+){1,2}(?:[-+][0-9A-Za-z.-]+)?)`?/g;
    if (rawPairs.length === 0) {
      for (const match of summary.matchAll(arrowBodyRegex)) {
        rawPairs.push({ from: match[1], to: match[2], source: "body-line" });
      }
    }
    const tableRegex =
      /^\|\s*\[?[^|\n]+\]?(?:\([^)]+\))?\s*\|\s*`?([v\d][^|\s`]*)`?\s*\|\s*`?([v\d][^|\s`]*)`?\s*\|/gim;
    for (const match of summary.matchAll(tableRegex)) {
      if (parseSemver(match[1]) && parseSemver(match[2])) {
        rawPairs.push({ from: match[1], to: match[2], source: "body-table" });
      }
    }
  }

  if (rawPairs.length === 0) return { bump: "unknown", pairs: [] };

  let worst: SemverBump = "none";
  const pairs: BumpPair[] = rawPairs.map(p => {
    const bump = compareSemverBump(p.from, p.to);
    if (BUMP_RANK[bump] > BUMP_RANK[worst]) worst = bump;
    return { ...p, bump };
  });

  return { bump: worst, pairs };
}

export function isSecurityDependabotPr({
  title = "",
  body = "",
  labels = [],
}: { title?: string; body?: string; labels?: Array<string | { name?: string }> } = {}): boolean {
  const labelNames = (Array.isArray(labels) ? labels : []).map(l =>
    String(typeof l === "string" ? l : l?.name ?? "").toLowerCase(),
  );
  if (labelNames.some(name => name.includes("security") || name.includes("vulnerability"))) {
    return true;
  }
  const combined = `${title}\n${body}`;
  return (
    /\bCVE-\d{4}-\d{4,}\b/i.test(combined) ||
    /\bGHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}\b/i.test(combined) ||
    /dependabot\s+security\s+update/i.test(combined)
  );
}

export interface DependabotPrPayload {
  state?: string;
  draft?: boolean;
  merged?: boolean;
  mergeable_state?: string | null;
  title?: string;
  body?: string;
  labels?: Array<string | { name?: string }>;
  user?: string | { login?: string };
  head?: { ref?: string; sha?: string };
  headRef?: string;
  headSha?: string;
}

export interface PullRequestCheckSummary {
  mergeableState?: string | null;
  checks?: {
    status?: string;
    summary?: string;
    substantivePassed?: number;
  };
}

export interface EvaluateDependabotPrMergeInput {
  mode?: DependabotMergeMode | string;
  pr?: DependabotPrPayload | null;
  files?: Array<string | { filename?: string }>;
  verification?: PullRequestCheckSummary | null;
  expectedHeadSha?: string;
  localValidationPassed?: boolean;
  localValidationSummary?: string;
  isSecurityUpdate?: boolean;
  allowAgentDependencyPrs?: boolean;
  allowedAgentAuthors?: readonly string[];
  allowDevMajor?: boolean;
  devDependenciesOnly?: boolean;
}

export interface DependabotMergeDecision {
  allowed: boolean;
  wouldMerge: boolean;
  dryRun: boolean;
  mode: DependabotMergeMode;
  bump: SemverBump;
  bumpPairs?: BumpPair[];
  isSecurity: boolean;
  isAgentDependencyPr?: boolean;
  devDependenciesOnly?: boolean;
  verificationMethod: "github-checks" | "local-validation" | null;
  headSha?: string;
  reasons: string[];
}

export function evaluateDependabotPrMerge({
  mode = "auto-merge-patch-minor",
  pr,
  files = [],
  verification,
  expectedHeadSha,
  localValidationPassed = false,
  localValidationSummary = "",
  isSecurityUpdate = false,
  allowAgentDependencyPrs = false,
  allowedAgentAuthors,
  allowDevMajor = false,
  devDependenciesOnly = false,
}: EvaluateDependabotPrMergeInput): DependabotMergeDecision {
  const resolvedMode = resolveMergeMode(mode);
  const reasons: string[] = [];

  if (resolvedMode === "off") {
    reasons.push("Automated merging is disabled (SECURITY_AGENT_MERGE_MODE=off).");
  }

  if (!pr || typeof pr !== "object") {
    return {
      allowed: false,
      wouldMerge: false,
      dryRun: resolvedMode === "dry-run",
      mode: resolvedMode,
      bump: "unknown",
      isSecurity: false,
      verificationMethod: null,
      reasons: ["Missing pull request payload."],
    };
  }

  if (pr.state !== "open") reasons.push(`PR is not open (state=${pr.state}).`);
  if (pr.draft) reasons.push("PR is a draft.");
  if (pr.merged) reasons.push("PR is already merged.");

  const author = String(typeof pr.user === "string" ? pr.user : pr.user?.login ?? "").toLowerCase();
  const headRef = String(pr.head?.ref ?? pr.headRef ?? "");
  const actualHeadSha = String(pr.head?.sha ?? pr.headSha ?? "").trim();

  const isDependabotAuthor = DEPENDABOT_AUTHORS.has(author);
  const normalizedAllowedAgents = Array.isArray(allowedAgentAuthors) && allowedAgentAuthors.length > 0
    ? new Set(allowedAgentAuthors.map(a => String(a).trim().toLowerCase()).filter(Boolean))
    : null;
  const isAllowedAgentAuthor =
    allowAgentDependencyPrs &&
    !isDependabotAuthor &&
    Boolean(author) &&
    (normalizedAllowedAgents ? normalizedAllowedAgents.has(author) : author.endsWith("[bot]"));
  const isAgentDependencyPr = isAllowedAgentAuthor && /^neo\/(?:fix|deps)-/i.test(headRef);

  if (!isDependabotAuthor && !isAllowedAgentAuthor) {
    reasons.push(`PR author "${author || "unknown"}" is not dependabot[bot].`);
  }
  if (isDependabotAuthor) {
    if (!headRef.startsWith("dependabot/")) {
      reasons.push(`PR head branch "${headRef || "unknown"}" does not start with dependabot/.`);
    }
  } else if (isAllowedAgentAuthor) {
    if (!/^neo\/(?:fix|deps)-/i.test(headRef)) {
      reasons.push(`Agent PR head branch "${headRef || "unknown"}" must start with neo/fix- or neo/deps-.`);
    }
  } else if (!headRef.startsWith("dependabot/")) {
    reasons.push(`PR head branch "${headRef || "unknown"}" does not start with dependabot/.`);
  }
  if (!expectedHeadSha || actualHeadSha.toLowerCase() !== String(expectedHeadSha).trim().toLowerCase()) {
    reasons.push(
      `Head SHA mismatch (expected ${expectedHeadSha || "none"}, actual ${actualHeadSha || "none"}).`,
    );
  }

  const fileList = Array.isArray(files) ? files : [];
  if (fileList.length === 0) {
    reasons.push("PR has no changed files listed.");
  } else {
    // Agent dependency PRs may only touch manifest/lockfile allowlist entries (pass empty headRef so workflow/docker/tf rules don't apply).
    const fileRefForCheck = isDependabotAuthor ? headRef : "";
    const disallowed = fileList
      .map(f => (typeof f === "string" ? f : f?.filename))
      .filter(name => !isAllowedDependabotFile(name, fileRefForCheck));
    if (disallowed.length > 0) {
      reasons.push(`Changed files outside dependency allowlist: ${disallowed.join(", ")}.`);
    }
  }

  const bumpInfo = classifyDependabotBump({ title: pr.title, body: pr.body });
  const eligibleDevMajor =
    allowDevMajor &&
    devDependenciesOnly &&
    bumpInfo.bump === "major" &&
    !isAgentDependencyPr;

  if (bumpInfo.bump !== "patch" && bumpInfo.bump !== "minor" && !eligibleDevMajor) {
    reasons.push(
      `Version bump "${bumpInfo.bump}" is not eligible for auto-merge (only patch and minor updates are allowed${allowDevMajor ? ", or devDependencies-only major bumps with passing CI" : ""}).`,
    );
  }

  const securityFlag = Boolean(
    isSecurityUpdate ||
      isSecurityDependabotPr({ title: pr.title, body: pr.body, labels: pr.labels }),
  );
  if (resolvedMode === "auto-merge-security" && !securityFlag) {
    reasons.push(
      "PR is not classified as a security update under SECURITY_AGENT_MERGE_MODE=auto-merge-security.",
    );
  }

  const mergeableState = String(verification?.mergeableState ?? pr.mergeable_state ?? "").toLowerCase();
  if (mergeableState === "dirty") {
    reasons.push("PR has merge conflicts (mergeable_state=dirty); rebase required.");
  } else if (mergeableState === "blocked") {
    reasons.push("PR is blocked by branch protection rules (mergeable_state=blocked).");
  }

  const checksStatus = verification?.checks?.status ?? "unknown";
  const substantivePassed = verification?.checks?.substantivePassed;
  const requireSubstantiveChecks = eligibleDevMajor || isAgentDependencyPr;
  const hasSubstantiveGitHubChecks =
    checksStatus === "passed" && (substantivePassed === undefined || substantivePassed > 0);
  const hasLocalValidation = Boolean(localValidationPassed && String(localValidationSummary ?? "").trim().length > 0);

  let verificationMethod: "github-checks" | "local-validation" | null = null;
  if (checksStatus === "passed") {
    if (!requireSubstantiveChecks || hasSubstantiveGitHubChecks) {
      verificationMethod = "github-checks";
    } else if (hasLocalValidation) {
      verificationMethod = "local-validation";
    } else {
      reasons.push(
        "Only neutral/skipped GitHub checks ran; substantive passing build/lint/test CI or verified local validation is required for this PR.",
      );
    }
  } else if (checksStatus === "none") {
    if (hasLocalValidation) {
      verificationMethod = "local-validation";
    } else {
      reasons.push(
        "Repo has 0 configured GitHub CI checks; local build/test validation (localValidationPassed + localValidationSummary) is required before merging.",
      );
    }
  } else {
    reasons.push(
      `GitHub CI verification is not passing (status=${checksStatus}: ${verification?.checks?.summary ?? "no details"}).`,
    );
  }

  const wouldMerge = reasons.length === 0 && resolvedMode !== "off";
  const dryRun = resolvedMode === "dry-run";
  const allowed = wouldMerge && !dryRun;

  return {
    allowed,
    wouldMerge,
    dryRun,
    mode: resolvedMode,
    bump: bumpInfo.bump,
    bumpPairs: bumpInfo.pairs,
    isSecurity: securityFlag,
    isAgentDependencyPr,
    devDependenciesOnly,
    verificationMethod,
    headSha: actualHeadSha,
    reasons,
  };
}

export interface EvaluateApprovedPrMergeInput {
  pr?: DependabotPrPayload | null;
  verification?: PullRequestCheckSummary | null;
  expectedHeadSha?: string;
  approvedBy?: string;
  approvalContext?: string;
}

export interface ApprovedPrMergeDecision {
  allowed: boolean;
  headSha?: string;
  checksStatus: string;
  reasons: string[];
}

export function evaluateApprovedPrMerge({
  pr,
  verification,
  expectedHeadSha,
  approvedBy,
  approvalContext,
}: EvaluateApprovedPrMergeInput): ApprovedPrMergeDecision {
  const reasons: string[] = [];
  const approverCheck = isValidHumanApprover(approvedBy, approvalContext);
  if (!approverCheck.ok && approverCheck.reason) {
    reasons.push(approverCheck.reason);
  }

  if (!pr || typeof pr !== "object") {
    return {
      allowed: false,
      checksStatus: "unknown",
      reasons: [...reasons, "Missing pull request payload."],
    };
  }

  if (pr.state !== "open") reasons.push(`PR is not open (state=${pr.state}).`);
  if (pr.draft) reasons.push("PR is a draft.");
  if (pr.merged) reasons.push("PR is already merged.");

  const actualHeadSha = String(pr.head?.sha ?? pr.headSha ?? "").trim();
  if (!expectedHeadSha || actualHeadSha.toLowerCase() !== String(expectedHeadSha).trim().toLowerCase()) {
    reasons.push(
      `Head SHA mismatch (expected ${expectedHeadSha || "none"}, actual ${actualHeadSha || "none"}).`,
    );
  }

  const mergeableState = String(verification?.mergeableState ?? pr.mergeable_state ?? "").toLowerCase();
  if (mergeableState === "dirty") {
    reasons.push("PR has merge conflicts (mergeable_state=dirty); rebase required.");
  } else if (mergeableState === "blocked") {
    reasons.push("PR is blocked by branch protection rules (mergeable_state=blocked).");
  }

  const checksStatus = verification?.checks?.status ?? "unknown";
  if (checksStatus === "failed" || checksStatus === "pending" || checksStatus === "unknown") {
    reasons.push(
      `GitHub CI checks are not ready for merge (status=${checksStatus}: ${verification?.checks?.summary ?? "no details"}).`,
    );
  }

  return {
    allowed: reasons.length === 0,
    headSha: actualHeadSha,
    checksStatus,
    reasons,
  };
}
