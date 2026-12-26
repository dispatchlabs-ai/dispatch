#!/usr/bin/env node
/**
 * Parse workspace `src/` and `server/` files with the TypeScript AST and fail if any
 * runtime import, export-from, `import x = require()`, dynamic `import()`,
 * `import.meta.resolve()`, `require()`, `require.resolve()`, or `createRequire()`
 * call points at an external package not declared in that package's package.json.
 *
 * - Published packages (`!private`) must declare runtime imports in dependencies,
 *   peerDependencies, or optionalDependencies.
 * - Bundled / private packages (`packages/web/src` built by Vite and `packages/eval`
 *   embedded via Nix) may also satisfy imports from devDependencies, while
 *   `packages/web/server` is checked strictly like a Node runtime package.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join, relative } from "node:path";
import ts from "typescript";

const ROOT = process.cwd();
const rootManifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const workspaces = rootManifest.workspaces ?? [];

function walkSourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "test") continue;
      out.push(...walkSourceFiles(full));
    } else if (/\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

function packageNameOf(specifier) {
  if (
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("#") ||
    specifier.startsWith("@/")
  ) {
    return null;
  }
  if (isBuiltin(specifier) || specifier.startsWith("node:")) return null;
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split("/")[0];
}

function collectRuntimeSpecifiers(sourceText, fileName) {
  const sf = ts.createSourceFile(
    fileName,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") || fileName.endsWith(".jsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const specifiers = [];
  const createRequireVars = new Set();

  function record(node) {
    if (node && ts.isStringLiteralLike(node)) specifiers.push(node.text);
  }

  function isCreateRequireCall(expr) {
    return (
      ts.isCallExpression(expr) &&
      ((ts.isIdentifier(expr.expression) && expr.expression.text === "createRequire") ||
        (ts.isPropertyAccessExpression(expr.expression) && expr.expression.name.text === "createRequire"))
    );
  }

  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isCreateRequireCall(node.initializer)) {
      createRequireVars.add(node.name.text);
    } else if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (clause?.isTypeOnly) return;
      if (
        clause &&
        !clause.name &&
        clause.namedBindings &&
        ts.isNamedImports(clause.namedBindings) &&
        clause.namedBindings.elements.length > 0 &&
        clause.namedBindings.elements.every((el) => el.isTypeOnly)
      ) {
        return;
      }
      record(node.moduleSpecifier);
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
        record(node.moduleReference.expression);
      }
    } else if (ts.isExportDeclaration(node)) {
      if (node.isTypeOnly || !node.moduleSpecifier) return;
      if (
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        return;
      }
      record(node.moduleSpecifier);
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        record(node.arguments[0]);
      } else if (
        ts.isIdentifier(node.expression) &&
        (node.expression.text === "require" || createRequireVars.has(node.expression.text))
      ) {
        record(node.arguments[0]);
      } else if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        (node.expression.expression.text === "require" || createRequireVars.has(node.expression.expression.text)) &&
        node.expression.name.text === "resolve"
      ) {
        record(node.arguments[0]);
      } else if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "resolve" &&
        ts.isMetaProperty(node.expression.expression) &&
        node.expression.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
        node.expression.expression.name.text === "meta"
      ) {
        record(node.arguments[0]);
      } else if (isCreateRequireCall(node.expression)) {
        record(node.arguments[0]);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return specifiers;
}

const failures = [];
let scannedPackages = 0;
let scannedFiles = 0;

for (const ws of workspaces) {
  const pkgDir = join(ROOT, ws);
  const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  const runtimeDeclared = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
  ]);
  const allDeclared = new Set([
    ...runtimeDeclared,
    ...Object.keys(manifest.devDependencies ?? {}),
  ]);

  const targets = [];
  const srcDir = join(pkgDir, "src");
  const serverDir = join(pkgDir, "server");
  if (existsSync(srcDir)) {
    const isBundledWeb = ws === "packages/web";
    const allowed = !manifest.private && !isBundledWeb ? runtimeDeclared : allDeclared;
    targets.push({ dir: srcDir, allowed, label: !manifest.private && !isBundledWeb ? "dependencies" : "dependencies/devDependencies" });
  }
  if (existsSync(serverDir)) {
    targets.push({ dir: serverDir, allowed: runtimeDeclared, label: "dependencies" });
  }
  if (targets.length === 0) continue;

  scannedPackages++;
  for (const { dir, allowed, label } of targets) {
    for (const file of walkSourceFiles(dir)) {
      scannedFiles++;
      const text = readFileSync(file, "utf8");
      for (const spec of collectRuntimeSpecifiers(text, file)) {
        const pkg = packageNameOf(spec);
        if (!pkg) continue;
        if (!allowed.has(pkg)) {
          failures.push(`${relative(ROOT, file)} imports "${spec}" (${pkg} missing from ${ws}/package.json ${label})`);
        }
      }
    }
  }
}

if (failures.length > 0) {
  console.error("Undeclared runtime imports in workspace src/ and server/ files:");
  for (const f of failures) console.error(`  ${f}`);
  process.exit(1);
}
console.log(`Checked ${scannedFiles} files across ${scannedPackages} workspaces (src/ and server/): all scanned runtime imports declared.`);
