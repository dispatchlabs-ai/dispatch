import { parse } from "yaml";

export const agentName = /^[a-z][a-z0-9-]*$/;

export type AgentMarkdown = {
  description: string;
  model: { provider: string; id: string; thinking: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" };
  instructions: string;
  /** Runner validates these after merging them with agent.ts. */
  settings: Record<string, unknown>;
};

const frontmatterKeys = ["description", "model", "mcp", "optionalMcp", "environment", "progressNotes"];
const modelKeys = ["provider", "id", "thinking"];
const agentModuleKeys = ["trigger", "baseInstructions", "input", "schedules", "programScheduleReaders", "extensions", "coding", "workspace", "skills", "delegates", "workflows", "workflowPlans", "clones", "messages", "coordinateFor", "privateAssignments", "messageTools", "handoff"];

/** Settings Dispatch does not read must not silently change an agent's fingerprint. */
function validateFrontmatter(meta: unknown, source: string): void {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new Error(`${source} frontmatter must be a YAML mapping.`);
  const module = source.replace(/\.md$/, ".ts");
  for (const key of Object.keys(meta)) {
    if (frontmatterKeys.includes(key)) continue;
    if (agentModuleKeys.includes(key)) throw new Error(`${source}: ${key} is set in ${module} with defineAgent({ ${key} }), not in frontmatter.`);
    throw new Error(`${source}: unsupported frontmatter key ${key}. Frontmatter accepts ${frontmatterKeys.join(", ")}. Move a descriptive note into the instructions; if your application's code reads ${key}, move it to an application-owned file together with that reader.`);
  }
  const model = (meta as { model?: unknown }).model;
  if (model && typeof model === "object" && !Array.isArray(model)) {
    for (const key of Object.keys(model)) {
      if (!modelKeys.includes(key)) throw new Error(`${source}: unsupported model setting ${key}. model accepts ${modelKeys.join(", ")}.`);
    }
  }
}

/** Read the authored role without loading code, repository instructions or a host. */
export function parseAgentMarkdown(markdown: string, source = "agent.md"): AgentMarkdown {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(markdown);
  if (!match) throw new Error(`${source} must contain YAML frontmatter followed by instructions.`);
  const meta = parse(match[1]);
  validateFrontmatter(meta, source);
  if (!meta || typeof meta.description !== "string" || !meta.description.trim()
    || typeof meta.model?.provider !== "string" || !meta.model.provider.trim()
    || typeof meta.model?.id !== "string" || !meta.model.id.trim()
    || (meta.model?.thinking !== undefined && !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(meta.model.thinking))
    || !match[2].trim()) {
    throw new Error(`${source} requires description, model.provider, model.id, and instructions.`);
  }
  const { description, model, ...settings } = meta;
  return { description, model: { ...model, thinking: model.thinking ?? "off" }, instructions: match[2].trim(), settings };
}
