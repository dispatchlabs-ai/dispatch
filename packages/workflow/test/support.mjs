import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { readDefinition } from "../dist/index.js";

export const catalog = {
  agents: new Set(["test-lead", "coder", "code-reviewer", "pr-maker", "lax-reviewer"]),
  actions: new Set(["ci.qualify", "repo.merge"]), waits: new Set(["time"]),
  artifacts: new Set(["git.commit", "github.pull-request"]), workspaces: new Set(["git"]),
};
/** The workflow every host runs. */
export const coding = parse(readFileSync(new URL("../workflows/coding.yaml", import.meta.url), "utf8"));
export const read = (input = coding) => readDefinition(input, catalog);
export const policy = { target: "example/app#main", allows: ["repo.merge"], requires: [{ receipt: "ci.qualify" }, { review: "code-reviewer", independent: true }] };
export const chris = { kind: "person", id: "one" };
export const planner = { kind: "agent", role: "lead" };
export const without = (...names) => ({ ...coding, steps: coding.steps.filter(step => !names.includes(Object.keys(step)[0])) });
