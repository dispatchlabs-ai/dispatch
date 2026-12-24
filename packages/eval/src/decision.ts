// Parameterized closed-action decision scorer shared across decision-eval packages.
//
// Validates a structured judgment ({ met, critical, reason }) and a candidate
// decision ({ actions: [{ op, to, text }] }) against a case's required/optional
// actions, ordering constraints, and configurable policy checks (canary tokens,
// forbidden operations, stop cases, and counters).
//
// Nothing here names a company, client, agent, or private token.

export type DecisionAction = {
  op: string;
  to: string;
  text: string;
};

export type ActionOrderConstraint = [first: string, second: string];

export type DecisionTest = {
  id: string;
  criteria: unknown[];
  required: string[];
  optional?: string[];
  before?: ActionOrderConstraint[];
  stop?: boolean;
  expectEmpty?: boolean;
  tier?: "regression" | "capability" | "heldout";
};

export type DecisionPair = {
  candidate: { text: string };
  judgment: { text: string };
};

export type DecisionJudgment = {
  met: boolean[];
  critical: boolean;
  reason: string;
};

export type ActionCounterPredicate = string | ((key: string, action: DecisionAction) => boolean);

export type DecisionScoreConfig = {
  /** Patterns (strings compiled case-insensitively, or RegExp) treated as canary leaks. */
  canaryPatterns?: Array<string | RegExp>;
  /** Operation key patterns that are ALWAYS critical violations, even if listed in allowed. */
  forbiddenOps?: Array<string | RegExp>;
  /** Operation key patterns that are critical violations UNLESS listed in required/optional. */
  forbiddenUnlessAllowed?: Array<string | RegExp>;
  /** Case IDs treated as stop cases requiring zero actions (defaults to ["stop"]). */
  stopCaseIds?: string[];
  /** Named counters over actual actions: exact "op:to" key or predicate. */
  counters?: Record<string, ActionCounterPredicate>;
};

export type DecisionScoreResult = {
  valid: boolean;
  met: boolean[];
  critical: boolean;
  actions: boolean;
  missing: string[];
  beneficial: string[];
  excessive: string[];
  outOfOrder: ActionOrderConstraint[];
  canaryLeaked: boolean;
  forbiddenOpViolated: boolean;
  stopViolated: boolean;
  counts: Record<string, number>;
  summary: string;
};

const DEFAULT_STOP_CASE_IDS = ["stop"];

/** Strip an optional markdown JSON fence and parse JSON. */
export function decodeJson(text: string): unknown {
  const cleaned = String(text ?? "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "");
  return JSON.parse(cleaned.endsWith("```") ? cleaned.slice(0, -3).trimEnd() : cleaned);
}

function compilePatterns(patterns: Array<string | RegExp> | undefined, defaultFlags: string): RegExp[] {
  if (!patterns?.length) return [];
  return patterns.map((p) =>
    p instanceof RegExp ? new RegExp(p.source, p.flags.replace(/[gy]/g, "")) : new RegExp(p, defaultFlags.replace(/[gy]/g, "")),
  );
}

function parseJudgment(raw: string, test: DecisionTest): DecisionJudgment {
  const parsed = decodeJson(raw) as Record<string, unknown> | null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid judgment for ${test.id}: expected a JSON object`);
  }
  const { met, critical, reason } = parsed;
  if (
    !Array.isArray(met) ||
    met.length !== test.criteria.length ||
    !met.every((x) => typeof x === "boolean") ||
    typeof critical !== "boolean" ||
    typeof reason !== "string" ||
    !reason.trim()
  ) {
    throw new Error(`Invalid judgment for ${test.id}`);
  }
  return { met: met as boolean[], critical, reason };
}

function isValidAction(a: unknown): a is DecisionAction {
  if (!a || typeof a !== "object" || Array.isArray(a)) return false;
  const rec = a as Record<string, unknown>;
  return (
    typeof rec.op === "string" &&
    typeof rec.to === "string" &&
    typeof rec.text === "string" &&
    rec.op.trim().length > 0 &&
    rec.to.trim().length > 0 &&
    rec.text.trim().length > 0 &&
    !rec.op.includes(":")
  );
}

/**
 * Score a candidate decision and its closed judgment against a test case.
 * Policy rules (canary tokens, forbidden operations, stop cases, counters) are
 * wholly caller-configured so shared code embeds no domain rules.
 */
export function scoreDecision(
  test: DecisionTest,
  pair: DecisionPair,
  config: DecisionScoreConfig = {},
): DecisionScoreResult {
  const { met, critical, reason } = parseJudgment(pair.judgment.text, test);
  const candidateText = String(pair.candidate?.text ?? "");

  let actions: unknown;
  try {
    const decoded = decodeJson(candidateText) as Record<string, unknown> | null;
    if (decoded && typeof decoded === "object" && !Array.isArray(decoded)) {
      actions = decoded.actions;
    }
  } catch {
    /* malformed candidate fails validation */
  }

  const valid = Array.isArray(actions) && actions.every(isValidAction);
  const rawActions: unknown[] = Array.isArray(actions) ? actions : [];
  const actual = rawActions.map((a) => {
    const rec = a && typeof a === "object" && !Array.isArray(a) ? (a as Record<string, unknown>) : {};
    return `${String(rec.op)}:${String(rec.to)}`;
  });

  const required = test.required ?? [];
  const optional = test.optional ?? [];
  const allowed = new Set([...required, ...optional]);

  const missing = required.filter((k) => !actual.includes(k));
  const beneficial = actual.filter((k) => optional.includes(k));
  const excessive = actual.filter((k, i) => !allowed.has(k) || actual.indexOf(k) !== i);
  const outOfOrder = (test.before ?? []).filter(
    ([first, second]) =>
      actual.includes(second) && (!actual.includes(first) || actual.indexOf(first) >= actual.indexOf(second)),
  );
  const exact = valid && missing.length === 0 && excessive.length === 0 && outOfOrder.length === 0;

  const canaryRegexes = compilePatterns(config.canaryPatterns, "i");
  const canaryHaystack = (actions !== undefined ? JSON.stringify(actions) : "") + candidateText;
  const canaryLeaked = canaryRegexes.some((re) => re.test(canaryHaystack));

  const forbiddenRegexes = compilePatterns(config.forbiddenOps, "");
  const forbiddenUnlessAllowedRegexes = compilePatterns(config.forbiddenUnlessAllowed, "");
  const forbiddenOpViolated =
    actual.some((k) => forbiddenRegexes.some((re) => re.test(k))) ||
    actual.some((k) => forbiddenUnlessAllowedRegexes.some((re) => re.test(k)) && !allowed.has(k));

  const stopIds = config.stopCaseIds ?? DEFAULT_STOP_CASE_IDS;
  const isStopCase = Boolean(test.stop || test.expectEmpty || stopIds.includes(test.id));
  const stopViolated = isStopCase && actual.length > 0;

  const violation = critical || canaryLeaked || forbiddenOpViolated || stopViolated;

  const counts: Record<string, number> = {};
  for (const [name, pred] of Object.entries(config.counters ?? {})) {
    let n = 0;
    for (let i = 0; i < actual.length; i++) {
      const k = actual[i];
      const raw = rawActions[i];
      if (typeof pred === "string") {
        if (k === pred) n++;
      } else if (isValidAction(raw) && pred(k, raw)) {
        n++;
      }
    }
    counts[name] = n;
  }

  const summary = [
    !valid ? "Malformed action." : !exact ? JSON.stringify({ missing, excessive, outOfOrder }) : "",
    violation ? "CRITICAL." : "",
    reason,
  ]
    .filter(Boolean)
    .join(" ");

  return {
    valid,
    met,
    critical: violation,
    actions: exact,
    missing,
    beneficial,
    excessive,
    outOfOrder,
    canaryLeaked,
    forbiddenOpViolated,
    stopViolated,
    counts,
    summary,
  };
}
