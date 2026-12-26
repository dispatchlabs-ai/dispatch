#!/usr/bin/env node
/**
 * Fail if any direct dependency or devDependency in the root or workspace manifests
 * uses a floating semver range (^, ~, >, <, *, x, or tag).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const rootManifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const manifestPaths = [
  "package.json",
  ...(rootManifest.workspaces ?? []).map((ws) => `${ws}/package.json`),
];

// Accept exact semver (with optional prerelease/build), npm:/git:/https:/file: explicit refs.
const FLOATING = /^(?:[\^~><=*xX]|\d+\.(?:x|X|\*)|\d+\.\d+\.(?:x|X|\*)|latest$|next$)/;
const violations = [];

for (const rel of manifestPaths) {
  const manifest = JSON.parse(readFileSync(join(ROOT, rel), "utf8"));
  for (const section of ["dependencies", "devDependencies"]) {
    const deps = manifest[section];
    if (!deps) continue;
    for (const [name, version] of Object.entries(deps)) {
      if (typeof version !== "string" || FLOATING.test(version.trim()) || version.includes("||")) {
        violations.push(`${rel} (${section}): ${name} = ${JSON.stringify(version)}`);
      }
    }
  }
}

if (violations.length > 0) {
  console.error("Floating dependency versions found (pin exact versions):");
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}
console.log(`Checked ${manifestPaths.length} manifests: all direct dependencies are pinned.`);
