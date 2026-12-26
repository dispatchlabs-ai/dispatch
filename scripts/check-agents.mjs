#!/usr/bin/env node
// Run apps/agents as an application outside this checkout, installed from packed archives.
// Workspace links hide a missing file or dependency; a clean install does not.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const [output, ...extra] = process.argv.slice(2);
if (!output || extra.length) throw new Error('Usage: node scripts/check-agents.mjs DIRECTORY_FROM_PACK_PACKAGES');
const archives = resolve(output);
const { packages } = JSON.parse(readFileSync(join(archives, 'manifest.json'), 'utf8'));
const application = mkdtempSync(join(tmpdir(), 'dispatch-agents-app-'));
const source = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z', 'apps/agents'], { cwd: root, encoding: 'utf8' });
for (const path of source.split('\0').filter(Boolean)) cpSync(join(root, path), join(application, path.slice('apps/agents/'.length)));
const manifestPath = join(application, 'package.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
for (const { name, tarball } of packages) if (manifest.dependencies[name]) manifest.dependencies[name] = `file:${join(archives, tarball)}`;
writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
for (const args of [['install', '--ignore-scripts', '--no-audit', '--no-fund'], ['run', 'build'], ['run', 'typecheck'], ['test']]) {
  try { execFileSync('npm', args, { cwd: application, stdio: 'inherit' }); }
  catch { console.error(`npm ${args.join(' ')} failed in ${application}.`); process.exit(1); }
}
rmSync(application, { recursive: true });
console.log(`The agents application works with the archives in ${archives}.`);
