import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export function localCommand(): string[] {
  return [process.execPath, join(dirname(fileURLToPath(import.meta.url)), "cli.js")];
}
