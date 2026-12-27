import assert from "node:assert/strict";
import test from "node:test";
import { redact } from "../dist/records.js";

test("saved records are read without the credentials in them", () => {
  const github = `ghp_${"a1B2".repeat(9)}`;
  for (const [text, shown] of [
    ["PASSWORD=hunter2 ./deploy", "PASSWORD=[redacted] ./deploy"],
    ["export API_KEY='abc def'", "export API_KEY=[redacted]"],
    ["GH_TOKEN=abc", "GH_TOKEN=[redacted]"],
    [`git push https://${github}@github.com/acme/app`, "git push https://[credential redacted]@github.com/acme/app"],
    ["The password is set in MAX_TOKENS=5 mode", "The password is set in MAX_TOKENS=5 mode"],
  ]) assert.equal(redact(text), shown);
  assert.deepEqual(redact({ arguments: { command: "TOKEN=abc x" }, headers: { a: 1 } }), { arguments: { command: "TOKEN=[redacted] x" }, headers: "[redacted]" });
});
