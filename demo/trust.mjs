// Exercise the public CLI from both sides of the trust boundary.
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
const cli = resolve("dist/cli.js");
const cwd = mkdtempSync(join(tmpdir(), "pantry-private-"));
const share = mkdtempSync(join(tmpdir(), "pantry-proof-"));
const vaultKey = randomBytes(32).toString("base64");
const pub = ["--public", "worker.pub"];
const authority = ["--authority", "authority.pub"];
const actor = ["--actor", "pantry-service", "--scope", "inventory:read"];
const vault = ["--vault", "fields.bin", "--vault-key-env", "PANTRY_KEY"];
let service;
function run(args, input = "") {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    input,
    encoding: "utf8",
    timeout: 10000,
    env: args.includes("--vault")
      ? { ...process.env, PANTRY_KEY: vaultKey }
      : process.env,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
try {
  mkdirSync(join(cwd, "receipts"));
  for (const id of ["authority", "worker", "witness"]) {
    run(["keygen", "--key", id + ".pem", "--public", id + ".pub"]);
    copyFileSync(join(cwd, id + ".pub"), join(share, id + ".pub"));
  }
  run([
    "certify",
    "--key",
    "authority.pem",
    ...pub,
    ...actor,
    "--out",
    "identity.json",
  ]);
  const receipt = "receipts/stock.json";
  const msg =
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "stock",
        arguments: { item: "tea", note: "private purchase order" },
      },
    }) + "\n";
  run(
    [
      "wrap",
      "--key",
      "worker.pem",
      "--out",
      receipt,
      ...actor,
      ...authority,
      "--identity",
      "identity.json",
      ...vault,
      "--",
      process.execPath,
      resolve("demo/server.mjs"),
    ],
    msg,
  );
  const fields = ["/0/arguments/item", "/0/output/content/0/text"];
  run([
    "disclose",
    receipt,
    ...pub,
    ...authority,
    ...vault,
    ...fields.flatMap((p) => ["--field", p]),
    "--out",
    join(share, "show.json"),
  ]);
  const view = readFileSync(join(share, "show.json"), "utf8");
  assert.ok(!view.includes("private purchase order"));
  console.log(
    "Disclosed",
    JSON.parse(view)
      .fields.map((f) => f.value)
      .join(" → "),
  );
  service = spawn(
    process.execPath,
    [cli, "witness", "--dir", "ledger", "--key", "witness.pem", ...pub],
    { cwd, timeout: 20000 },
  );
  const [data] = await Promise.race([
    once(service.stdout, "data"),
    once(service, "exit").then(() => {
      throw Error("Witness failed to start");
    }),
  ]);
  const witness = ["--witness", "witness.pub"];
  const remote = [...witness, "--url", String(data).trim()];
  run([
    "anchor",
    receipt,
    "--key",
    "worker.pem",
    ...authority,
    ...remote,
    "--out",
    join(share, "proof.json"),
  ]);
  console.log(
    run(["audit", "--dir", "receipts", ...pub, ...authority, ...remote]).trim(),
  );
  copyFileSync(resolve("dist/verifier.mjs"), join(share, "verifier.mjs"));
  const args = [
    "verifier.mjs",
    "show.json",
    ...pub,
    ...authority,
    ...actor,
    ...witness,
    "--anchor",
    "proof.json",
    "--require-success",
    ...fields.flatMap((p) => ["--require-field", p]),
  ];
  const result = spawnSync(process.execPath, args, {
    cwd: share,
    env: {},
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  console.log(result.stdout.trim());
  writeFileSync(
    join(share, "README.txt"),
    "Disposable demo keys only. In production, obtain trusted public keys separately.\n\nnode " +
      args.join(" ") +
      "\n",
  );
  console.log("Offline example:", share);
} catch (e) {
  rmSync(share, { recursive: true, force: true });
  throw e;
} finally {
  if (service && service.exitCode === null && service.signalCode === null) {
    const closed = once(service, "close");
    service.kill();
    await closed;
  }
  rmSync(cwd, { recursive: true, force: true });
}
