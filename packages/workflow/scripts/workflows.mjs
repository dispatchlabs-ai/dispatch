// A host that is bundled into one file cannot read a YAML file beside it, so the workflows are also built as a module.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { parse } from "yaml";

const folder = new URL("../workflows/", import.meta.url);
const workflows = Object.fromEntries(readdirSync(folder).filter(file => file.endsWith(".yaml")).sort()
  .map(file => [file.slice(0, -".yaml".length), parse(readFileSync(new URL(file, folder), "utf8"))]));
const dist = new URL("../dist/", import.meta.url);
writeFileSync(new URL("workflows.js", dist), `export const workflows = ${JSON.stringify(workflows, null, 2)};\n`);
writeFileSync(new URL("workflows.d.ts", dist), `/** The files in \`workflows/\`, by name, as \`readDefinition\` takes them. */\nexport declare const workflows: Readonly<Record<${Object.keys(workflows).map(name => JSON.stringify(name)).join(" | ")}, unknown>>;\n`);
