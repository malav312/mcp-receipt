// Run with Node 24 against a trusted checkout of MCPJam/inspector.
// This test exercises the upstream display helper, not the DBHub demo.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

if (!process.argv[2]) throw Error("Pass a path to an Inspector checkout");
const modulePath = resolve(
  process.argv[2],
  "mcpjam-inspector/client/src/components/chat-v2/shared/tool-result-text.ts",
);
const { extractDisplayFromToolResult } = await import(
  pathToFileURL(modulePath)
);

function copy(text) {
  const result = { content: [{ type: "text", text }] };
  const display = extractDisplayFromToolResult(result);
  // Match ResultsPanel's choice between the parsed JSON and original result.
  const value = display?.kind === "json" ? display.value : result;
  return JSON.stringify(value, null, 2);
}
for (const id of [
  "42",
  "9007199254740991",
  "9007199254740993",
  "-9007199254740993",
  "9223372036854775807",
]) {
  const output = copy('{"orders":[{"id":' + id + "}]}");
  assert.ok(output.includes(id), "Lost order ID " + id + " in " + output);
}
assert.ok(copy('{"id":"9007199254740993"}').includes("9007199254740993"));
assert.equal(JSON.parse(copy('{"paid":610}')).paid, 610);
console.log(
  "All order IDs preserved. Ordinary JSON still displays as structured data.",
);
