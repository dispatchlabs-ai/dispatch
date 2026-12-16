import { sign } from "node:crypto";
import { jsonResult, textResult, type StdioTool } from "./stdio.js";

type Permissions = Record<string, "read" | "write">;
type Config = {
  org: string; appId?: string | number; privateKeyPem?: string; installationId?: string | number;
  staticToken?: string; apiBase?: string; fetchImpl?: typeof fetch;
};
type RequestOptions = { query?: Record<string, unknown>; body?: unknown; accept?: string };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const trimTrailingSlashes = (value: string) => {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
};

/** One installation per client. Neither cached installation tokens nor static tokens can become scoped grants. */
export function gitHubApp({ org, appId, privateKeyPem, installationId, staticToken, apiBase, fetchImpl = fetch }: Config) {
  if (!org || (!staticToken && (!appId || !privateKeyPem))) throw new Error("Missing GitHub App configuration.");
  const base = trimTrailingSlashes(apiBase || "https://api.github.com");
  function jwt() {
    if (!privateKeyPem || !appId) throw new Error("Scoped credentials require an App.");
    const now = Math.floor(Date.now() / 1000);
    const input = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({ iat: now - 60, exp: now + 540, iss: String(appId) });
    return input + "." + sign("RSA-SHA256", Buffer.from(input), privateKeyPem).toString("base64url");
  }

  async function call(token: string, method: string, path: string, { query, body, accept = "application/vnd.github+json" }: RequestOptions = {}) {
    if (!["GET", "POST", "PUT", "PATCH"].includes(method) || !/^\/(?![\/\\])/.test(path)) throw new Error("Invalid GitHub request.");
    const url = new URL(base + path);
    if (url.origin !== new URL(base).origin) throw new Error("Unexpected API origin.");
    for (const [k, v] of Object.entries(query ?? {})) if (v != null && v !== "") url.searchParams.set(k, String(v));
    const res = await fetchImpl(url, { method, signal: AbortSignal.timeout(45_000), redirect: "error",
      headers: { Authorization: "Bearer " + token, Accept: accept, "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "dispatch-github-app", ...(body !== undefined && { "Content-Type": "application/json" }) },
      ...(body !== undefined && { body: JSON.stringify(body) }) });
    const raw = await res.text();
    if (!res.ok) throw Object.assign(new Error(`GitHub ${method} ${url.pathname} failed (HTTP ${res.status}): ${raw.slice(0, 500)}`), { status: res.status });
    if (/diff|raw/.test(accept)) return raw;
    return raw ? JSON.parse(raw) : null;
  }
  async function mintInstallationToken({ repositories, permissions }: { repositories?: string[]; permissions?: Permissions } = {}) {
    const signed = jwt();
    installationId ??= (await call(signed, "GET", "/orgs/" + encodeURIComponent(org) + "/installation")).id;
    if (!installationId) throw new Error("Missing GitHub installation.");
    const result = await call(signed, "POST", "/app/installations/" + encodeURIComponent(installationId) + "/access_tokens",
      { body: { repositories, permissions } });
    if (!result?.token || !Number.isFinite(Date.parse(result.expires_at))) throw new Error("Invalid GitHub installation response.");
    return { token: String(result.token), expiresAt: String(result.expires_at), permissions: result.permissions as Permissions };
  }
  let cached: Awaited<ReturnType<typeof mintInstallationToken>> | undefined;
  let pending: ReturnType<typeof mintInstallationToken> | undefined;
  async function request(method: string, path: string, options?: RequestOptions) {
    if (staticToken) return call(staticToken, method, path, options);
    if (!cached || Date.now() >= Date.parse(cached.expiresAt) - 120000)
      cached = await (pending ??= mintInstallationToken().finally(() => { pending = undefined; }));
    return call(cached.token, method, path, options);
  }
  return { org, request, mintInstallationToken };
}

type Options = {
  merge?: boolean; jobs?: boolean; api?: boolean;
  grants?: { read: Permissions; write?: Permissions };
};
type Row = Record<string, unknown>;
const string = { type: "string" }, number = { type: "integer", minimum: 1 }, flag = { type: "boolean" };
const page = { limit: number, perPage: number, page: number };
const repo = { repo: string };
const simple = (value: unknown) => {
  if (typeof value !== "string" || !/^[\w.-]+$/.test(value) || value === "." || value === "..") throw new Error("Invalid repository name.");
  return value;
};
const integer = (value: unknown) => {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) throw new Error("Expected a positive integer.");
  return Number(value);
};

/** Additional write and credential tools are opt-in. Keep local choices with the caller. */
export function gitHubTools(gh: ReturnType<typeof gitHubApp>, options: Options = {}) {
  const { org, request } = gh;
  const clean = (arg: unknown) => simple(typeof arg === "string" && arg.toLowerCase().startsWith(org.toLowerCase() + "/")
    ? arg.slice(org.length + 1) : arg);
  const root = (arg: unknown) => "/repos/" + simple(org) + "/" + clean(arg);
  const tools: StdioTool[] = [];
  function add(name: string, description: string, properties: Row, required: string[], handler: (args: Row) => Promise<unknown>) {
    tools.push({ name, description, inputSchema: { type: "object", properties, required },
      async handler(args) {
        const value = await handler(args);
        return typeof value === "string" ? textResult(value) : jsonResult(value);
      } });
  }
  const pagination = (a: Row, size: number) => ({ per_page: Math.min(100, integer(a.perPage ?? a.limit ?? size)), page: integer(a.page ?? 1) });
  add("list_repos", "List installation repositories.", page, [], async a => {
    const data = await request("GET", "/installation/repositories", { query: pagination(a, 50) });
    const repositories = data.repositories.map((r: Row) => ({ name: r.name, fullName: r.full_name, private: r.private,
      description: r.description, defaultBranch: r.default_branch, url: r.html_url, htmlUrl: r.html_url, archived: r.archived }));
    return { org, totalCount: data.total_count, count: repositories.length, repositories };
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
      .map((p: Row) => ({ number: p.number, title: p.title, state: p.state, draft: p.draft, url: p.html_url, htmlUrl: p.html_url,
        head: (p.head as Row)?.ref, base: (p.base as Row)?.ref, user: (p.user as Row)?.login, updatedAt: p.updated_at })));
  add("get_pr", "Read a PR by number, including reviews, files and checks.", { ...repo, number, pullNumber: number, includeDiff: flag }, ["repo"], async a => {
    const path = root(a.repo) + "/pulls/" + integer(a.number ?? a.pullNumber);
    const read = (suffix: string) => request("GET", path + suffix, { query: { per_page: 100 } });
    const [p, files, reviews] = await Promise.all([read(""), read("/files"), read("/reviews")]);
    const checks = p.head?.sha ? await request("GET", root(a.repo) + "/commits/" + p.head.sha + "/check-runs").catch(() => null) : null;
    return { number: p.number, title: p.title, state: p.state, draft: p.draft, merged: p.merged, mergeable: p.mergeable,
      mergeableState: p.mergeable_state, body: p.body, user: p.user?.login, url: p.html_url, htmlUrl: p.html_url,
      head: { ref: p.head?.ref, sha: p.head?.sha }, base: { ref: p.base?.ref, sha: p.base?.sha },
      files: files.map(({ filename, status, additions, deletions }: Row) => ({ filename, status, additions, deletions })),
      reviews: reviews.map((r: Row) => ({ user: (r.user as Row)?.login, state: r.state, body: r.body, submittedAt: r.submitted_at })),
      checks: checks?.check_runs?.map((r: Row) => ({ name: r.name, status: r.status, conclusion: r.conclusion, url: r.html_url })) ?? null,
      ...(a.includeDiff === true && { diff: await request("GET", path, { accept: "application/vnd.github.diff" }) }) };
  });
  add("list_workflow_runs", "List workflow runs.", { ...repo, branch: string, ...page }, ["repo"], async a =>
    (await request("GET", root(a.repo) + "/actions/runs", { query: { branch: a.branch, ...pagination(a, 15) } }))
      .workflow_runs.map((r: Row) => ({ id: r.id, name: r.name, status: r.status, conclusion: r.conclusion,
        branch: r.head_branch, sha: r.head_sha, headSha: r.head_sha, url: r.html_url, htmlUrl: r.html_url, createdAt: r.created_at })));
  if (options.jobs) add("get_workflow_run_jobs", "Inspect jobs and steps.", { ...repo, runId: number }, ["repo", "runId"], async a =>
    request("GET", root(a.repo) + "/actions/runs/" + integer(a.runId) + "/jobs", { query: { per_page: 100 } }));
  add("search_code", "Find code in this organization or a repository.", { query: string, ...repo, ...page }, ["query"], async a => {
    const q = String(a.query) + " " + (a.repo ? "repo:" + org + "/" + clean(a.repo) : "org:" + org);
    const data = await request("GET", "/search/code", { query: { q, ...pagination(a, 15) } });
    return { totalCount: data.total_count, items: data.items.map((i: Row) => ({ repo: (i.repository as Row)?.name, path: i.path, url: i.html_url, htmlUrl: i.html_url })) };
  });
  if (options.api) add("api", "GitHub REST. Writes require authorization.", { method: { enum: ["GET","POST","PUT","PATCH"], type: "string" },
    path: string, query: { type: "object" }, body: { type: "object" } }, ["method", "path"], async a =>
    request(String(a.method), String(a.path), { query: a.query as Row, body: a.body }));
  if (options.merge) add("merge_pr", "Merge an authorized PR. Supply sha to enforce the reviewed head.", {
    ...repo, pullNumber: number, mergeMethod: string, commitTitle: string, commitMessage: string, sha: string,
  }, ["repo","pullNumber"], async a => {
    const mergeMethod = a.mergeMethod ?? "squash";
    const r = await request("PUT", root(a.repo) + "/pulls/" + integer(a.pullNumber) + "/merge", { body: {
      merge_method: mergeMethod, commit_title: a.commitTitle, commit_message: a.commitMessage, sha: a.sha } });
    return { repo: org + "/" + clean(a.repo), pullNumber: a.pullNumber, mergeMethod, ...r };
  });
  if (options.grants) add("scoped_git_token", "Issue a temporary token for one repository. Never log or persist the token.", { ...repo, write: flag }, ["repo"], async a => {
    const name = clean(a.repo), permissions = a.write === true ? options.grants?.write : options.grants?.read;
    if (!permissions || !Object.keys(permissions).length) throw new Error("Requested grant is disabled.");
    const grant = await gh.mintInstallationToken({ repositories: [name], permissions });
    return { org, repo: name, cloneUrl: "https://github.com/" + org + "/" + name + ".git", ...grant };
  });
  return tools;
}
