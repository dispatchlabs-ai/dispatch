#!/usr/bin/env node
/**
 * Fail if any direct dependency or devDependency in the root or workspace manifests
 * is not pinned to an exact version (`x.y.z`, optional `-prerelease`/`+build`).
 * Explicit `file:` specs are allowed; `npm:` aliases must also pin an exact version.
 * A GitHub release archive is pinned when its tag names an exact version.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const EXACT_SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const RELEASE_ARCHIVE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/download\/v([^/]+)\/[\w.-]+\.tgz$/;
const EXACT_NPM_ALIAS = /^npm:(?:@[0-9A-Za-z._-]+\/)?[0-9A-Za-z._-]+@(.+)$/;

export function isPinnedVersion(spec) {
  if (typeof spec !== "string") return false;
  const trimmed = spec.trim();
  if (trimmed.length === 0) return false;
  if (EXACT_SEMVER.test(trimmed)) return true;
  const alias = EXACT_NPM_ALIAS.exec(trimmed);
  if (alias) return EXACT_SEMVER.test(alias[1]);
  const archive = RELEASE_ARCHIVE.exec(trimmed);
  if (archive) return EXACT_SEMVER.test(archive[1]);
  if (trimmed.startsWith("file:")) return trimmed.length > "file:".length;
  return false;
}

if (import.meta.main) {
  const ROOT = process.cwd();
  const rootManifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const manifestPaths = [
    "package.json",
    ...(rootManifest.workspaces ?? []).map((ws) => `${ws}/package.json`),
  ];

  const violations = [];
  for (const rel of manifestPaths) {
    const manifest = JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
    for (const section of ["dependencies", "devDependencies"]) {
      const deps = manifest[section];
      if (!deps) continue;
      for (const [name, version] of Object.entries(deps)) {
        if (!isPinnedVersion(version)) {
          violations.push(`${rel} (${section}): ${name} = ${JSON.stringify(version)}`);
        }
      }
    }
  }

  if (violations.length > 0) {
    console.error("Non-exact dependency versions found (pin exact x.y.z versions):");
    for (const v of violations) console.error(`  ${v}`);
    process.exit(1);
  }
  console.log(`Checked ${manifestPaths.length} manifests: all direct dependencies are pinned.`);
}
