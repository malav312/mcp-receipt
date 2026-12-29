import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import assert from "node:assert/strict";

const cli = resolve("dist/cli.js");
const cwd = mkdtempSync(join(tmpdir(), "pantry-"));
function run(...args) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
}
const keygen = run("keygen", "--key", "demo.pem", "--public", "public.pem");
assert.equal(keygen.status, 0, keygen.stderr);
const child = spawn(
  process.execPath,
  [
    cli,
    "wrap",
    "--key",
    "demo.pem",
    "--out",
    "receipt.json",
    "--actor",
    "demo",
    "--scope",
    "inventory:read",
    "--raw",
    "--",
    process.execPath,
    resolve("demo/server.mjs"),
  ],
  { cwd, stdio: ["pipe", "pipe", "inherit"] },
);
const closed = once(child, "close");
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
let id = 0;
async function request(method, params) {
  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", method, params, id: ++id }) + "\n",
  );
  const response = JSON.parse((await lines.next()).value);
  assert.equal(response.id, id);
  return response.result;
}
try {
  await request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "demo", version: "1" },
  });
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const { tools } = await request("tools/list", {});
  for (const item of ["tea", "coffee", "cocoa", "water"]) {
    const result = await request("tools/call", {
      name: tools[0].name,
      arguments: { item },
    });
    console.log(item, result.content[0].text);
  }
} finally {
  child.stdin.end();
  const [status] = await closed;
  unlinkSync(join(cwd, "demo.pem"));
  assert.equal(status, 0);
}
const verify = (file) =>
  run("verify", file, "--public", "public.pem", "--allow", "stock");
const original = verify("receipt.json");
assert.equal(original.status, 0, original.stderr);
console.log(original.stdout.trim());
const receipt = JSON.parse(readFileSync(join(cwd, "receipt.json")));
receipt.events[2].arguments.item = "cocob";
writeFileSync(join(cwd, "edited.json"), JSON.stringify(receipt));
const edited = verify("edited.json");
assert.equal(edited.status, 1);
assert.match(edited.stderr, /step 3/);
console.log("Edited copy rejected:", edited.stderr.trim());
console.log("Inspect both receipts in", cwd);
