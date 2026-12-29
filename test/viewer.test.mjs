import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Recorder } from "../dist/receipt.js";
import { Vault } from "../dist/vault.js";

let viewer, origin, closed;
before(async () => {
  viewer = spawn(process.execPath, ["viewer/server.mjs"], {
    env: { ...process.env, PORT: "0" },
    timeout: 30000,
  });
  closed = once(viewer, "close");
  const [startup] = await Promise.race([once(viewer.stdout, "data"), closed]);
  origin = String(startup).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(origin, "Viewer must announce a loopback URL");
});
after(async () => {
  viewer.kill();
  await closed;
});

async function post(path, data, status = 200, headers = {}) {
  const res = await fetch(origin + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin, ...headers },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(res.status, status);
  const text = await res.text();
  assert.doesNotMatch(text, /private order|PRIVATE KEY|not-for-sharing/);
  if (status === 200) return JSON.parse(text);
}

test("viewer verifies a signed session and restores the original after a local edit", async () => {
  const res = await fetch(origin + "/api/demo");
  assert.equal(res.headers.get("cache-control"), "no-store");
  const initial = await res.json();
  assert.ok(initial.verified && initial.anchored && initial.certified);
  assert.deepEqual(initial.disclosed, []);
  assert.deepEqual(
    initial.receipt.events.map((e) => e.status),
    ["ok", "ok", "ok", "ok"],
  );
  const paths = ["/0/arguments/item", "/0/output/content/0/text"];
  const opened = await post("/api/demo", { paths });
  assert.deepEqual(
    opened.disclosed.map((f) => f.value),
    ["tea", "8"],
  );
  assert.deepEqual(opened.receipt, initial.receipt);
  const edited = await post("/api/demo", { tampered: 1, paths });
  assert.equal(edited.verified, false);
  assert.equal(edited.anchored, false);
  assert.equal(edited.certified, false);
  assert.deepEqual(edited.disclosed, []);
  assert.match(edited.error, /step 2/);
  assert.deepEqual(await post("/api/demo", { tampered: null }), initial);
  await post("/api/demo", { paths: ["/0/arguments/note"] }, 400);
});

test("viewer exposes checkpoint arguments but no missing result", async () => {
  const state = await post("/api/demo", {
    crashed: true,
    paths: ["/3/arguments/item"],
  });
  assert.ok(
    state.crashed && state.certified && state.verified && state.anchored,
  );
  assert.equal(state.receipt.exitCode, -1);
  assert.deepEqual(
    state.receipt.events.map((e) => e.status),
    ["ok", "ok", "ok", "incomplete"],
  );
  assert.equal(state.disclosed[0].value, "water");
  await post(
    "/api/demo",
    { crashed: true, paths: ["/3/output/content/0/text"] },
    400,
  );
});

test("viewer validates imported receipts and presentations using supplied public keys", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "viewer-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" });
  const vault = new Vault(join(dir, "vault.bin"), randomBytes(32));
  const recorder = new Recorder(
    { actor: "worker", scope: "read", raw: true },
    undefined,
    vault,
  );
  recorder.observe("client", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "stock",
      arguments: { item: "coffee", note: "not-for-sharing" },
    },
  });
  recorder.observe("server", { jsonrpc: "2.0", id: 1, result: { count: 3 } });
  const receipt = recorder.finish(privateKey, 0);
  vault.stage(receipt);
  vault.published(receipt);
  const imported = await post("/api/verify", { receipt, publicKey: pem });
  assert.ok(imported.verified && !imported.certified && !imported.anchored);
  assert.deepEqual(imported.disclosed, []);
  const doc = vault.reveal(receipt, ["/0/output/count"]);
  const shown = await post("/api/verify", { receipt: doc, publicKey: pem });
  assert.deepEqual(
    shown.disclosed.map((f) => f.value),
    [3],
  );
  doc.fields[0].value = 99;
  await post("/api/verify", { receipt: doc, publicKey: pem }, 400);
  await post(
    "/api/verify",
    { receipt: { ...receipt, actor: "not-for-sharing" }, publicKey: pem },
    400,
  );
  await post(
    "/api/verify",
    { receipt, publicKey: privateKey.export({ type: "pkcs8", format: "pem" }) },
    400,
  );
});

test("viewer rejects foreign origins and malformed requests", async () => {
  await post("/api/demo", {}, 403, { Origin: "https://outside.invalid" });
  await post("/api/verify", {}, 415, { "Content-Type": "text/plain" });
  await post("/api/verify", {}, 400);
  await post("/api/demo", { tampered: -1 }, 400);
  await post("/api/demo", { paths: "not-for-sharing" }, 400);
  await post("/api/verify", { receipt: "x".repeat(2 * 1024 * 1024) }, 413);
  assert.equal((await post("/api/demo", {})).verified, true);
});
