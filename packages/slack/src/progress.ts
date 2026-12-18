import { createHash } from "node:crypto";
import { AssistantEntry, ToolTask, type ConversationId, type EntryId, type LiveRun, type LiveState, type SubmissionId, type Tx, type NestedToolSlot, type TaskRuntime,
  type ToolSlot, type ToolTaskCheckpoint, type ToolTaskInput } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";

/** Public wording selected by trusted host code, never raw tool output. */
export type SlackActivity = { label: string; subject?: string };
export type SlackToolCall = { name: string; arguments: Readonly<Record<string, unknown>> };
export type SlackToolDescription = (call: SlackToolCall) => SlackActivity | undefined;
type Runtime = TaskRuntime<unknown, unknown, unknown, object>;
type Reader = Pick<Runtime, "getTask"> & Partial<Pick<Runtime, "entry">>;

async function publicEntry(tx: Tx, id: EntryId, namespace: string) {
  const entry = await tx.entry(id);
  return !!entry && entry.kind !== `${namespace}.wait-until-wake` &&
    !(entry.kind === `${namespace}.message` && (entry.data as { actor?: string } | undefined)?.actor === "runtime");
}

// A later steering input must not make an earlier runtime note public.
export async function publicProgressInput(tx: Tx, conversation: ConversationId, input: number, namespace: string) {
  const item = await tx.submission(input as SubmissionId);
  return item?.conversationId === conversation && item.type === "input" && item.entry !== undefined
    && await publicEntry(tx, item.entry, namespace);
}

// History sync, turn observers and recovered indicators share the live run.
// A runtime turn may acquire human steering; never mute an entire thread.
export async function runtimeOnly(tx: Tx, run: LiveRun, namespace: string) {
  // Native afterRun hooks retain the first entry but clear the inputs.
  if (!run.inputs.length) return run.first !== undefined && !await publicEntry(tx, run.first, namespace);
  for (const id of run.inputs.toReversed()) {
    const item = await tx.submission(id);
    if (!item?.entry || await publicEntry(tx, item.entry, namespace)) return false;
  }
  return true;
}

const labels: Record<string, string> = {
  read: "Reading a file", write: "Writing a file", edit: "Editing a file",
  bash: "Running a workspace command", read_skill: "Reading task guidance",
};

const SENSITIVE_NAME_RE = /(?:^|[._-])(env|secret|secrets|token|tokens|key|keys|cred|creds|credential|credentials|password|passwd|auth|private|cert|pem|p12|pfx|keychain|cookie|cookies|session)(?:$|[._-])/i;
const SAFE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;
const SAFE_IDENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,35}$/;
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/;

function strArg(args: Readonly<Record<string, unknown>>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function safeBasename(rawPath?: string): string | undefined {
  if (!rawPath) return undefined;
  const parts = rawPath.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.some(seg => SENSITIVE_NAME_RE.test(seg) || seg === ".ssh" || seg === ".aws")) return undefined;
  const base = parts.at(-1);
  if (!base || !SAFE_FILE_RE.test(base)) return undefined;
  return base;
}

function safeSlug(raw?: string, maxLen = 28): string | undefined {
  if (!raw) return undefined;
  const last = raw.trim().split("/").filter(Boolean).pop() ?? "";
  if (!last || last.length > maxLen || !SAFE_IDENT_RE.test(last) || SENSITIVE_NAME_RE.test(last)) return undefined;
  return last;
}

function classifyBashCommand(rawCommand?: string): SlackActivity {
  if (!rawCommand) return { label: "Running a workspace command" };
  // Inspect only safe, high-level command tokens — never echo flags, paths, URLs or values.
  const segments = rawCommand
    .split(/(?:&&|\|\||;|\n)/)
    .map(s => s.trim())
    .filter(s => s && !s.startsWith("#"));
  const ignoredLeading = new Set(["cd", "set", "export", "unset", "true", "umask", "mkdir", "pushd", "popd"]);
  const meaningful = segments.find(seg => {
    const first = seg.split(/\s+/)[0] ?? "";
    if (!first) return false;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) return false;
    return !ignoredLeading.has(first);
  }) ?? segments[0] ?? "";

  const tokens = meaningful.split(/\s+/).filter(Boolean);
  let idx = 0;
  while (idx < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!) || tokens[idx] === "env" || tokens[idx] === "time")) {
    idx++;
  }
  const cmd = (tokens[idx] ?? "").split("/").pop()?.toLowerCase() ?? "";
  const rest = tokens.slice(idx + 1);
  const firstNonFlag = rest.find(t => !t.startsWith("-"))?.toLowerCase();

  if (cmd === "rg" || cmd === "grep" || cmd === "egrep" || cmd === "fgrep" || cmd === "find" || cmd === "fd") {
    if (/\.code-mirror\b/.test(rawCommand)) return { label: "Searching codebase", subject: "code mirror" };
    if (/\.client-memory\b/.test(rawCommand)) return { label: "Searching memory", subject: "client memory" };
    return { label: "Searching workspace", subject: "files" };
  }
  if (cmd === "ls" || cmd === "tree" || cmd === "stat" || cmd === "wc") {
    return { label: "Inspecting workspace", subject: "files" };
  }
  if (cmd === "git") {
    const allowedGit = new Set(["status", "diff", "log", "show", "branch", "fetch", "pull", "push", "commit", "checkout", "worktree", "clone", "merge", "rebase"]);
    return { label: "Checking git", subject: firstNonFlag && allowedGit.has(firstNonFlag) ? firstNonFlag : "repository" };
  }
  if (cmd === "aws" || cmd.endsWith("assume-admin")) {
    const allowedAws = new Set(["sts", "ecs", "ec2", "s3", "s3api", "logs", "iam", "ssm", "ecr", "rds", "route53", "elbv2", "cloudformation", "organizations", "secretsmanager", "lambda", "acm", "wafv2", "kms", "cloudwatch"]);
    const svc = rest.find(t => allowedAws.has(t.toLowerCase()))?.toLowerCase();
    return { label: "Checking AWS", subject: svc ?? "infrastructure" };
  }
  if (cmd === "terraform" || cmd === "tofu") {
    const allowedTf = new Set(["init", "plan", "apply", "validate", "show", "state", "output", "fmt", "refresh"]);
    return { label: "Running Terraform", subject: firstNonFlag && allowedTf.has(firstNonFlag) ? firstNonFlag : "infra" };
  }
  if (cmd === "docker" || cmd === "podman") {
    const allowedDocker = new Set(["build", "push", "pull", "ps", "logs", "inspect", "images"]);
    return { label: "Running container", subject: firstNonFlag && allowedDocker.has(firstNonFlag) ? firstNonFlag : "docker" };
  }
  if (cmd === "npm" || cmd === "pnpm" || cmd === "yarn" || cmd === "npx") {
    const sub = firstNonFlag === "run" ? rest.slice(rest.indexOf(firstNonFlag) + 1).find(t => !t.startsWith("-"))?.toLowerCase() : firstNonFlag;
    if (sub && /^(test|check|typecheck|lint|build|ci|install)$/.test(sub)) {
      return { label: "Running project", subject: sub };
    }
    return { label: "Running package task", subject: cmd };
  }
  if (cmd === "tsc" || cmd === "pytest" || cmd === "jest" || cmd === "vitest") {
    return { label: "Running checks", subject: cmd };
  }
  if (cmd === "node" || cmd === "python" || cmd === "python3" || cmd === "jq") {
    return { label: "Processing data", subject: cmd };
  }
  if (cmd === "curl" || cmd === "wget") {
    return { label: "Checking endpoint", subject: "HTTP" };
  }
  if (cmd === "gh") {
    return { label: "Checking GitHub", subject: firstNonFlag && /^(pr|issue|release|repo|run|workflow)$/.test(firstNonFlag) ? firstNonFlag : "CLI" };
  }
  return { label: "Running a workspace command" };
}

function humanizeToolAction(rawName: string): SlackActivity {
  const normalized = rawName.replace(/^mcp__[^_]+__/, "").replace(/^[a-z0-9-]+__/i, "");
  const parts = normalized
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .split(/[._/-]+/)
    .map(p => p.toLowerCase())
    .filter(Boolean);
  if (!parts.length) return { label: "Using a connected tool" };

  const verbs: Record<string, string> = {
    get: "Fetching", read: "Reading", list: "Listing", search: "Searching", find: "Searching",
    query: "Querying", inspect: "Inspecting", compare: "Comparing", diff: "Comparing",
    check: "Checking", describe: "Inspecting", fetch: "Fetching", run: "Running",
    create: "Creating", update: "Updating", edit: "Editing", save: "Saving",
    post: "Posting", send: "Sending", delete: "Removing", publish: "Publishing",
  };
  const first = parts[0]!;
  if (verbs[first] && parts.length > 1) {
    const rest = parts.slice(1).join(" ");
    return { label: `${verbs[first]} ${rest}`.slice(0, 42) };
  }
  if (parts.length >= 2 && verbs[parts[1]!]) {
    const domain = parts[0]!;
    const rest = parts.slice(2).join(" ");
    const verb = verbs[parts[1]!]!;
    return rest
      ? { label: `${verb} ${rest}`.slice(0, 32), subject: domain }
      : { label: `${verb} ${domain}`.slice(0, 42) };
  }
  return { label: `Running ${parts.join(" ")}`.slice(0, 42) };
}

/**
 * Default public-safe tool description used when the host does not override `describeTool`.
 * Never echoes secrets, credentials, raw shell commands, arbitrary query filters, or container paths.
 */
export function defaultDescribeTool(call: SlackToolCall): SlackActivity | undefined {
  const name = call.name;
  const lower = name.toLowerCase();
  const args = call.arguments ?? {};

  if (lower === "read" || lower === "edit" || lower === "write") {
    const rawPath = strArg(args, "path", "file", "file_path", "filePath", "Path");
    const base = safeBasename(rawPath);
    if (rawPath && /(?:^|\/)\.client-memory\//.test(rawPath)) {
      return { label: lower === "read" ? "Checking memory" : "Updating memory", subject: base ?? "client memory" };
    }
    if (rawPath && /(?:^|\/)\.code-mirror\//.test(rawPath)) {
      return { label: "Reading codebase", subject: base ?? "code mirror" };
    }
    const verb = lower === "read" ? "Reading file" : lower === "edit" ? "Editing file" : "Writing file";
    return base ? { label: verb, subject: base } : { label: labels[lower]! };
  }

  if (lower === "read_skill") {
    const skill = safeSlug(strArg(args, "name", "skill", "id"));
    return skill ? { label: "Reading guidance", subject: skill } : { label: "Reading task guidance" };
  }

  if (lower === "bash") {
    return classifyBashCommand(strArg(args, "command", "cmd"));
  }

  if (lower === "wait_until") return { label: "Waiting for check", subject: "schedule" };
  if (lower === "cancel_wait") return { label: "Cancelling wait", subject: "schedule" };
  if (lower === "pause_loop") return { label: "Paused", subject: "schedule" };
  if (lower === "publish_client_memory") return { label: "Publishing memory", subject: "snapshot" };
  if (lower === "sync_workspace") return { label: "Syncing workspace", subject: "checkpoint" };
  if (lower === "publish_artifact") {
    const file = safeBasename(strArg(args, "name", "filename", "path"));
    return { label: "Publishing artifact", subject: file ?? "file" };
  }
  if (lower === "artifact_status") return { label: "Checking artifact", subject: "delivery" };
  if (lower === "report_progress") return { label: "Sharing progress" };
  if (lower === "fetch_slack_file") return { label: "Downloading attachment", subject: "Slack" };
  if (lower === "install_packages") return { label: "Installing packages", subject: "runtime" };
  if (lower === "list_agents") return { label: "Checking sub-agents" };
  if (lower === "wait_for_child") return { label: "Waiting on sub-task", subject: "helper" };
  if (lower === "steer_child") return { label: "Updating sub-task", subject: "helper" };
  if (lower === "cancel_child") return { label: "Stopping sub-task", subject: "helper" };
  if (lower === "message_agent") {
    const peer = safeSlug(strArg(args, "agent", "to", "target"), 24);
    return { label: "Messaging peer agent", ...(peer ? { subject: peer } : {}) };
  }
  if (lower === "wait_for_agent") return { label: "Waiting for peer agent" };
  if (/(?:^|_)(clone|delegate|handoff|subagent|spawn)(?:$|_)/.test(lower)) {
    const role = safeSlug(strArg(args, "agent", "role", "name"), 24);
    return { label: "Running sub-task", subject: role ?? "helper" };
  }

  // Jira tools
  if (/(?:^|__)jira[._-]/.test(lower)) {
    const rawKey = strArg(args, "issueKey", "issue_key", "key", "ticket");
    const issueKey = rawKey && ISSUE_KEY_RE.test(rawKey) ? rawKey : undefined;
    if (lower.includes("search")) return { label: "Searching Jira", subject: "tickets" };
    if (lower.includes("comment") || lower.includes("transition") || lower.includes("create") || lower.includes("update")) {
      return { label: "Updating Jira", subject: issueKey ?? "ticket" };
    }
    return { label: "Checking Jira", subject: issueKey ?? "ticket" };
  }

  // Wiki tools
  if (/(?:^|__)wiki[._-]/.test(lower)) {
    const slug = safeSlug(strArg(args, "slug", "page", "path"));
    if (lower.includes("search") || lower.includes("trace")) return { label: "Searching wiki", subject: "articles" };
    if (lower.includes("save") || lower.includes("edit") || lower.includes("delete")) {
      return { label: "Updating wiki", subject: slug ?? "article" };
    }
    return { label: "Reading wiki", subject: slug ?? "article" };
  }

  // MongoDB tools
  if (/(?:^|__)mongo[._-]/.test(lower)) {
    const env = safeSlug(strArg(args, "db", "env"), 16);
    const col = safeSlug(strArg(args, "collection"), 20);
    if (lower.includes("compare_rulecard")) return { label: "Comparing rulecards", subject: "MongoDB" };
    if (lower.includes("diff_config")) return { label: "Comparing configs", subject: "MongoDB" };
    if (lower.includes("inspect_rulecard")) return { label: "Inspecting rulecards", subject: env ?? "MongoDB" };
    if (lower.includes("inspect_claim")) return { label: "Inspecting claim", subject: env ?? "MongoDB" };
    if (lower.includes("list_collections")) return { label: "Listing collections", subject: env ?? "MongoDB" };
    return { label: "Querying database", subject: col ?? env ?? "MongoDB" };
  }

  // GitHub / Bitbucket tools
  if (/(?:^|__)github[._-]/.test(lower)) {
    const repo = safeSlug(strArg(args, "repo", "repository"), 24);
    if (lower.includes("pull") || lower.includes("pr")) return { label: "Reviewing GitHub PR", subject: repo ?? "GitHub" };
    if (lower.includes("search")) return { label: "Searching GitHub", subject: repo ?? "code" };
    return { label: "Checking GitHub", subject: repo ?? "repository" };
  }
  if (/(?:^|__)bitbucket[._-]/.test(lower)) {
    const repo = safeSlug(strArg(args, "repo", "repo_slug", "repository"), 24);
    const pr = args.pr_id ?? args.pull_request_id ?? args.prId;
    const prLabel = (typeof pr === "number" || (typeof pr === "string" && /^\d{1,7}$/.test(pr))) ? `PR #${pr}` : undefined;
    if (lower.includes("pr") || lower.includes("pull")) return { label: "Checking Bitbucket", subject: prLabel ?? repo ?? "PR" };
    return { label: "Checking Bitbucket", subject: repo ?? "repository" };
  }

  // Observability / Docs / Drive / Slack tools
  if (/(?:^|__)(newrelic|nrql|datadog|cloudwatch)[._-]/.test(lower)) {
    return { label: "Querying telemetry", subject: "logs" };
  }
  if (/(?:^|__)(google_?drive|gdrive|drive)[._-]/.test(lower)) {
    return { label: lower.includes("search") || lower.includes("list") ? "Searching files" : "Reading file", subject: "Drive" };
  }
  if (/(?:^|__)slack[._-]/.test(lower)) {
    return { label: lower.includes("search") ? "Searching Slack" : "Reading Slack", subject: "history" };
  }
  if (lower === "search_pages" || lower === "get_page" || lower === "create_page") {
    const slug = safeSlug(strArg(args, "slug", "path", "id"));
    return { label: lower === "search_pages" ? "Searching docs" : "Reading docs", subject: slug ?? "product docs" };
  }

  return humanizeToolAction(name);
}

/** True when a native status label carries no concrete step/subject and benefits from LLM narration. */
export function isGenericActivityLabel(label: string): boolean {
  return label === "Planning the next step"
    || label === "Reviewing results"
    || label === "Running a workspace command"
    || label === "Using a connected tool"
    || label === "Reading a file"
    || label === "Editing a file"
    || label === "Writing a file";
}

const IDLE_WAIT_TOOLS = new Set(["wait_until", "pause_loop"]);
const META_PROGRESS_TOOLS = new Set(["report_progress", "wait_until", "cancel_wait", "pause_loop"]);

export type ObservedToolStep = {
  id: string;
  name: string;
  activity: SlackActivity;
  running: boolean;
  childConversationId?: number;
};

export type RecordedProgressStep = {
  id: string;
  label: string;
  subject?: string;
};

function isActiveToolStatus(status: ToolSlot["status"]): boolean {
  return status === "pending" || status === "running" || status === "sleeping" || status === "waiting";
}

function isRunningToolStatus(status: ToolSlot["status"]): boolean {
  return status === "running" || status === "sleeping" || status === "waiting";
}

/** True when the live run is parked solely on an idle timer/schedule wait with no active generation or other tool work. */
export function isIdleLiveWait(live?: Readonly<LiveState>): boolean {
  if (!live?.run || live.generation || live.compactions?.some(task => task.blocking)) return false;
  const active = [...(live.tools ?? []), ...(live.nestedTools ?? [])].filter(slot => !("unoffered" in slot && slot.unoffered) && isActiveToolStatus(slot.status));
  return active.length > 0 && active.every(slot => IDLE_WAIT_TOOLS.has(slot.name));
}

export function isProgressStepTool(name: string): boolean {
  return !META_PROGRESS_TOOLS.has(name.toLowerCase());
}

async function resolveSlotArguments(
  slot: ToolSlot | NestedToolSlot,
  reader: Reader,
  context: Context,
): Promise<Record<string, unknown> | undefined> {
  if ("arguments" in slot && slot.arguments && typeof slot.arguments === "object") {
    return slot.arguments;
  }
  if (!slot.taskId) return undefined;
  const task = await reader.getTask(slot.taskId, context);
  if (!task || task.kind !== ToolTask.definition.name) return undefined;
  const input = task.input as ToolTaskInput;
  const checkpoint = "checkpoint" in task.state ? task.state.checkpoint as ToolTaskCheckpoint : undefined;
  if (checkpoint?.phase === "execute" || checkpoint?.phase === "parked") return checkpoint.arguments;
  if (input.kind === "nested") return input.call.arguments;
  const entry = await reader.entry?.(AssistantEntry, input.assistant, context);
  const message = entry?.model?.[0];
  const call = message?.role === "assistant"
    ? message.content.find(part => part.type === "toolCall" && part.id === input.callId) : undefined;
  return call?.type === "toolCall" ? call.arguments : undefined;
}

function effectiveToolDescriber(describe?: SlackToolDescription, allowDefaultDetails = true): SlackToolDescription | undefined {
  if (describe) return call => describe(call) ?? (allowDefaultDetails ? defaultDescribeTool(call) : undefined);
  return allowDefaultDetails ? defaultDescribeTool : undefined;
}

async function describeSlot(
  slot: ToolSlot | NestedToolSlot,
  reader: Reader,
  context: Context,
  describe?: SlackToolDescription,
  allowDefaultDetails = true,
): Promise<ObservedToolStep> {
  const fallback: SlackActivity = { label: labels[slot.name] ?? "Using a connected tool" };
  const running = isRunningToolStatus(slot.status);
  const effective = effectiveToolDescriber(describe, allowDefaultDetails);
  const args = effective || slot.name === "wait_for_child" ? await resolveSlotArguments(slot, reader, context) : undefined;
  const activity = effective ? (effective({ name: slot.name, arguments: args ?? {} }) ?? fallback) : fallback;
  const detailChild = (slot.details as { conversationId?: unknown } | null | undefined)?.conversationId;
  const argChild = args?.conversationId;
  const childConversationId = typeof detailChild === "number" && Number.isInteger(detailChild) && detailChild > 0
    ? detailChild
    : slot.name === "wait_for_child" && typeof argChild === "number" && Number.isInteger(argChild) && argChild > 0
      ? argChild
      : undefined;
  return {
    id: String(slot.taskId ?? slot.callId),
    name: slot.name,
    activity,
    running,
    ...(childConversationId !== undefined ? { childConversationId } : {}),
  };
}

/** Observe all started tool and nested-tool calls in the current live round using public-safe labels. */
export async function observeLiveTools(
  live: Readonly<LiveState>,
  reader: Reader,
  context: Context,
  describe?: SlackToolDescription,
  allowDefaultDetails = true,
): Promise<ObservedToolStep[]> {
  const slots = [
    ...(live.tools ?? []).filter(slot => !slot.unoffered && (slot.status !== "pending" || slot.taskId !== undefined)),
    ...(live.nestedTools ?? []).filter(slot => slot.status !== "pending" || slot.taskId !== undefined),
  ];
  return Promise.all(slots.map(slot => describeSlot(slot, reader, context, describe, allowDefaultDetails)));
}

/** Read the native execution intent, including repaired arguments and nested calls. */
export async function currentToolActivity(live: Readonly<LiveState>, reader: Reader,
  context: Context, describe?: SlackToolDescription, allowDefaultDetails = true): Promise<{ activity: SlackActivity; name: string; running: boolean } | undefined> {
  const slot = live.nestedTools?.findLast(tool => isRunningToolStatus(tool.status))
    ?? live.tools?.find(tool => isRunningToolStatus(tool.status))
    ?? live.nestedTools?.findLast(tool => tool.status === "done")
    ?? live.tools?.findLast(tool => tool.status === "done");
  if (!slot) return undefined;
  const described = await describeSlot(slot, reader, context, describe, allowDefaultDetails);
  return { activity: described.activity, name: described.name, running: described.running };
}

/** Neutralize raw Slack mention and broadcast tags so routine progress updates never ping humans or wake peer bots. */
export function sanitizeProgressMentions(text: string, peerBotNames?: Record<string, string>): string {
  return text
    .replace(/<@([UW][A-Z0-9]+)(?:\|([^>]+))?>/g, (_full, id: string, label?: string) => {
      const name = label?.trim() || peerBotNames?.[id]?.trim();
      return name ? `@${name}` : `@${id}`;
    })
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/gi, (_full, tag: string) => tag.toLowerCase());
}

/** Condense ordered progress steps by grouping repeated labels while preserving recent distinct actions. */
export function formatProgressSteps(steps: readonly RecordedProgressStep[], maxGroups = 4): string {
  const groups: { label: string; subjects: string[] }[] = [];
  const byLabel = new Map<string, { label: string; subjects: string[] }>();
  for (const step of steps) {
    let group = byLabel.get(step.label);
    if (!group) {
      group = { label: step.label, subjects: [] };
      byLabel.set(step.label, group);
      groups.push(group);
    } else {
      // Move the most recently active group to the end so the current action reads last.
      const idx = groups.indexOf(group);
      if (idx >= 0 && idx < groups.length - 1) {
        groups.splice(idx, 1);
        groups.push(group);
      }
    }
    if (step.subject && !group.subjects.includes(step.subject)) {
      group.subjects.push(step.subject);
    }
  }
  const visible = groups.length > maxGroups ? groups.slice(-maxGroups) : groups;
  return visible.map(group => {
    if (!group.subjects.length) return group.label;
    const shown = group.subjects.slice(0, 3).join(", ");
    const extra = group.subjects.length > 3 ? ` (+${group.subjects.length - 3} more)` : "";
    return `${group.label}: ${shown}${extra}`;
  }).join(" · ");
}

export function buildPersistedProgress(options: {
  scopePosts: number;
  freshNote?: { summary: string; stepsAfter?: readonly RecordedProgressStep[] };
  handoffSummary?: string;
  childProgress?: { label: string; note?: string; steps: readonly RecordedProgressStep[] };
  windowSteps: readonly RecordedProgressStep[];
  fallbackFirstPostLabel?: string;
  peerBotNames?: Record<string, string>;
  lastDigest?: string;
  lastText?: string;
}): { text: string; digest: string } | undefined {
  let raw: string | undefined;
  if (options.handoffSummary?.trim()) {
    raw = options.handoffSummary.trim();
  } else if (options.freshNote?.summary.trim()) {
    const note = options.freshNote.summary.trim();
    const after = options.freshNote.stepsAfter?.length ? formatProgressSteps(options.freshNote.stepsAfter) : "";
    raw = after && !note.toLowerCase().includes(after.toLowerCase()) ? `${note}\nStill working — ${after}` : note;
  } else if (options.childProgress && (options.childProgress.note?.trim() || options.childProgress.steps.length > 0)) {
    raw = options.childProgress.note?.trim()
      ? `${options.childProgress.label} — ${options.childProgress.note.trim()}`
      : `Still working — ${options.childProgress.label} (${formatProgressSteps(options.childProgress.steps)})`;
  } else if (options.windowSteps.length > 0) {
    raw = `Still working — ${formatProgressSteps(options.windowSteps)}`;
  } else if (options.scopePosts === 0 && options.fallbackFirstPostLabel?.trim()) {
    raw = `Still working — ${options.fallbackFirstPostLabel.trim()}`;
  }
  if (!raw) return undefined;
  const text = sanitizeProgressMentions(raw, options.peerBotNames).trim();
  if (!text || text === options.lastText) return undefined;
  const digest = createHash("sha256").update(text).digest("hex");
  if (digest === options.lastDigest) return undefined;
  return { text, digest };
}

export function activityLabel(live: Readonly<LiveState>, current?: SlackActivity, previous?: SlackActivity) {
  if (live.generation?.retry) return "Retrying a model request";
  if (live.compactions?.some(task => task.blocking)) return "Organizing context";
  if (current) return [current.label, current.subject].filter(Boolean).join(": ");
  if (live.generation?.deferred) return "Waiting for the model";
  const writing = live.generation?.message?.content.some(part => part.type === "text" && part.text.trim());
  if (writing) return "Preparing the answer";
  const label = previous ? "Reviewing results" : "Planning the next step";
  return [label, previous?.subject].filter(Boolean).join(": ");
}
