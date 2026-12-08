import { cp, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

export type BundledSkill = {
  name: string;
  description: string;
  sourceDir: string;
  files: string[];
};

export type SkillInstallStatus = "up-to-date" | "outdated" | "not-installed";

function bundledSkillsRoot(): string {
  return fileURLToPath(new URL("./skills", import.meta.url));
}

async function listFilesRecursive(rootDir: string, current = rootDir): Promise<string[]> {
  const entries = await readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFilesRecursive(rootDir, full)));
    } else if (entry.isFile()) {
      files.push(relative(rootDir, full));
    }
  }
  return files.sort();
}

function parseSkillDescription(markdown: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (!match) return "";
  try {
    const meta = parse(match[1]) as { description?: unknown } | null;
    return typeof meta?.description === "string" ? meta.description.trim() : "";
  } catch {
    return "";
  }
}

export async function listBundledSkills(): Promise<BundledSkill[]> {
  const root = bundledSkillsRoot();
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const skills: BundledSkill[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sourceDir = join(root, entry.name);
    const skillMd = join(sourceDir, "SKILL.md");
    try {
      const content = await readFile(skillMd, "utf8");
      const files = await listFilesRecursive(sourceDir);
      skills.push({ name: entry.name, description: parseSkillDescription(content), sourceDir, files });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

async function directoryMatches(sourceDir: string, targetDir: string, sourceFiles: string[]): Promise<SkillInstallStatus> {
  try {
    const info = await stat(targetDir);
    if (!info.isDirectory()) return "outdated";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "not-installed";
    throw error;
  }
  const targetFiles = await listFilesRecursive(targetDir);
  if (targetFiles.length !== sourceFiles.length) return "outdated";
  for (let i = 0; i < sourceFiles.length; i++) {
    if (targetFiles[i] !== sourceFiles[i]) return "outdated";
    const [srcBytes, dstBytes] = await Promise.all([
      readFile(join(sourceDir, sourceFiles[i]!)),
      readFile(join(targetDir, targetFiles[i]!)),
    ]);
    if (!srcBytes.equals(dstBytes)) return "outdated";
  }
  return "up-to-date";
}

function resolveSkillsTarget(options: { global?: boolean; dir?: string; root?: string }): string {
  if (options.global && options.dir) throw new Error("Choose either --global or --dir, not both.");
  if (options.global) return join(homedir(), ".agents", "skills");
  if (options.dir) return resolve(options.dir);
  return resolve(options.root ?? ".", ".agents", "skills");
}

export async function skillsCommand(
  action: "list" | "install" | "status",
  options: { global?: boolean; dir?: string; root?: string; skill?: string; json?: boolean },
): Promise<void> {
  const bundled = await listBundledSkills();
  const selected = options.skill
    ? bundled.filter(skill => skill.name === options.skill)
    : bundled;
  if (options.skill && selected.length === 0) {
    throw new Error(`Unknown bundled skill: ${options.skill}. Available: ${bundled.map(s => s.name).join(", ") || "(none)"}`);
  }

  if (action === "list") {
    const items = selected.map(({ name, description, files }) => ({ name, description, files }));
    if (options.json) {
      console.log(JSON.stringify({ skills: items }, null, 2));
      return;
    }
    if (!items.length) {
      console.log("No bundled Dispatch skills found.");
      return;
    }
    for (const item of items) {
      console.log(`${item.name}${item.description ? ` — ${item.description}` : ""}`);
    }
    return;
  }

  const targetRoot = resolveSkillsTarget(options);

  if (action === "status") {
    const results = await Promise.all(selected.map(async skill => {
      const destination = join(targetRoot, skill.name);
      const status = await directoryMatches(skill.sourceDir, destination, skill.files);
      return { name: skill.name, status, path: destination };
    }));
    if (options.json) {
      console.log(JSON.stringify({ target: targetRoot, skills: results }, null, 2));
      return;
    }
    console.log(`Target: ${targetRoot}`);
    for (const item of results) {
      console.log(`  ${item.name}: ${item.status} (${item.path})`);
    }
    return;
  }

  // install
  await mkdir(targetRoot, { recursive: true });
  const results: { name: string; action: "installed" | "updated" | "unchanged"; path: string }[] = [];
  for (const skill of selected) {
    const destination = join(targetRoot, skill.name);
    const before = await directoryMatches(skill.sourceDir, destination, skill.files);
    if (before === "up-to-date") {
      results.push({ name: skill.name, action: "unchanged", path: destination });
      continue;
    }
    await rm(destination, { recursive: true, force: true });
    await cp(skill.sourceDir, destination, { recursive: true });
    results.push({ name: skill.name, action: before === "not-installed" ? "installed" : "updated", path: destination });
  }

  if (options.json) {
    console.log(JSON.stringify({ target: targetRoot, skills: results }, null, 2));
    return;
  }
  console.log(`Installed Dispatch skills to ${targetRoot}:`);
  for (const item of results) {
    console.log(`  ${item.name}: ${item.action} (${item.path})`);
  }
}
