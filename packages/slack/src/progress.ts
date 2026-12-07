import { AssistantEntry, ToolTask, type LiveState, type TaskRuntime,
  type ToolTaskCheckpoint, type ToolTaskInput } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";

/** Public wording selected by trusted host code, never raw tool output. */
export type SlackActivity = { label: string; subject?: string };
export type SlackToolCall = { name: string; arguments: Readonly<Record<string, unknown>> };
export type SlackToolDescription = (call: SlackToolCall) => SlackActivity | undefined;
type Reader = Pick<TaskRuntime<unknown, unknown, unknown, object>, "getTask" | "entry">;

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
  const cleaned = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.some(seg => SENSITIVE_NAME_RE.test(seg) || seg === ".ssh" || seg === ".aws")) return undefined;
  const base = parts.at(-1);
  if (!base || !SAFE_FILE_RE.test(base)) return undefined;
  return base;
}

function safeSlug(raw?: string, maxLen = 28): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/^\/+|\/+$/g, "");
  const last = cleaned.includes("/") ? cleaned.split("/").pop() ?? "" : cleaned;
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
  if (lower === "publish_client_memory") return { label: "Publishing memory", subject: "snapshot" };
  if (lower === "report_progress") return { label: "Sharing progress" };
  if (lower === "fetch_slack_file") return { label: "Downloading attachment", subject: "Slack" };
  if (lower === "install_packages") return { label: "Installing packages", subject: "runtime" };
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

/** Read the native execution intent, including repaired arguments and nested calls. */
export async function currentToolActivity(live: Readonly<LiveState>, reader: Reader,
  context: Context, describe?: SlackToolDescription, allowDefaultDetails = true): Promise<{ activity: SlackActivity; name: string; running: boolean } | undefined> {
  const slot = live.nestedTools?.findLast(tool => tool.status === "running" || tool.status === "sleeping" || tool.status === "waiting")
    ?? live.tools?.find(tool => tool.status === "running" || tool.status === "sleeping" || tool.status === "waiting")
    ?? live.nestedTools?.findLast(tool => tool.status === "done")
    ?? live.tools?.findLast(tool => tool.status === "done");
  if (!slot) return undefined;
  const fallback = { label: labels[slot.name] ?? "Using a connected tool" };
  const result = (activity = fallback) => ({ activity, name: slot.name, running: slot.status === "running" || slot.status === "sleeping" || slot.status === "waiting" });
  const effectiveDescribe: SlackToolDescription | undefined = describe
    ? call => describe(call) ?? (allowDefaultDetails ? defaultDescribeTool(call) : undefined)
    : (allowDefaultDetails ? defaultDescribeTool : undefined);
  if (!effectiveDescribe) return result();
  let args: Record<string, unknown> | undefined;
  if (slot.taskId) {
    const task = await reader.getTask(slot.taskId, context);
    if (task && task.kind === ToolTask.definition.name) {
      const input = task.input as ToolTaskInput;
      const checkpoint = "checkpoint" in task.state ? task.state.checkpoint as ToolTaskCheckpoint : undefined;
      if (checkpoint?.phase === "execute" || checkpoint?.phase === "parked") args = checkpoint.arguments;
      else if (input.kind === "nested") args = input.call.arguments;
      else {
        const entry = await reader.entry(AssistantEntry, input.assistant, context);
        const message = entry?.model?.[0];
        const call = message?.role === "assistant"
          ? message.content.find(part => part.type === "toolCall" && part.id === input.callId) : undefined;
        if (call?.type === "toolCall") args = call.arguments;
      }
    }
  }
  return result(effectiveDescribe({ name: slot.name, arguments: args ?? {} }) ?? fallback);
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
