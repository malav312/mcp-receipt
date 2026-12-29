// Create evidence once, before opening either inspector. Discard the
// signing keys and vaults, keeping only public artifacts and allowed fields.
import { spawn, spawnSync } from "node:child_process";
import { createPublicKey, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

import { checkFields, verifyAnchor, verifyReceipt } from "../dist/verifier.mjs";

const cli = resolve(import.meta.dirname, "../dist/cli.js");
const pantry = resolve(import.meta.dirname, "../demo/server.mjs");
const pub = ["--public", "worker.pub"];
const authority = ["--authority", "authority.pub"];
const actor = ["--actor", "pantry-service", "--scope", "inventory:read"];
const items = ["tea", "coffee", "cocoa", "water"];
const inputs = items.map(
  (item, i) =>
    JSON.stringify({
      jsonrpc: "2.0",
      method: "tools/call",
      id: i + 1,
      params: {
        name: "stock",
        arguments: { item, note: "private order" },
        _meta: { progressToken: i + 1 },
      },
    }) + "\n",
);

async function record(cwd, env, args, crash) {
  const child = spawn(
    process.execPath,
    [
      cli,
      ...args,
      "--",
      process.execPath,
      pantry,
      ...(crash ? ["--hold-fourth"] : []),
    ],
    { cwd, env, timeout: 10000 },
  );
  const closed = once(child, "close");
  const reader = createInterface({ input: child.stdout });
  let index = 0;
  // Issue one request at a time. The last notification marks a real in-flight call.
  child.stdin.write(inputs[0]);
  for await (const line of reader) {
    const msg = JSON.parse(line);
    if (msg.method === "notifications/progress" && crash && index === 3) {
      child.kill("SIGKILL");
      break;
    }
    if (msg.id !== index + 1 || !msg.result)
      throw Error("Unexpected demo reply");
    if (++index === inputs.length) child.stdin.end();
    else child.stdin.write(inputs[index]);
  }
  const [code, signal] = await closed;
  if (crash ? signal !== "SIGKILL" : code !== 0)
    throw Error("Cannot record demo");
}
export async function fixtures() {
  const cwd = mkdtempSync(join(tmpdir(), "mcp-viewer-"));
  const env = { DEMO_KEY: randomBytes(32).toString("base64") };
  const text = (name) => readFileSync(join(cwd, name), "utf8");
  const json = (name) => JSON.parse(text(name));
  function run(...args) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd,
      env: args.includes("--vault") ? env : {},
      timeout: 10000,
    });
    if (result.status !== 0) throw Error("Demo setup failed during " + args[0]);
  }
  let service;
  try {
    for (const role of ["worker", "authority", "witness"])
      run("keygen", "--key", role + ".pem", "--public", role + ".pub");
    run(
      "certify",
      "--key",
      "authority.pem",
      ...pub,
      ...actor,
      "--out",
      "identity.json",
    );
    service = spawn(
      process.execPath,
      [cli, "witness", "--dir", "ledger", "--key", "witness.pem", ...pub],
      { cwd, env: {}, timeout: 30000 },
    );
    const [line] = await Promise.race([
      once(service.stdout, "data"),
      once(service, "exit").then(() => {
        throw Error("Cannot start local witness");
      }),
    ]);
    const url = line.toString().trim();
    const sessions = [];
    for (const crashed of [false, true]) {
      const id = crashed ? "crash" : "complete";
      const file = id + ".json";
      const vault = ["--vault", id + ".bin", "--vault-key-env", "DEMO_KEY"];
      await record(
        cwd,
        env,
        [
          "wrap",
          "--key",
          "worker.pem",
          "--out",
          file,
          ...actor,
          ...authority,
          "--identity",
          "identity.json",
          ...vault,
        ],
        crashed,
      );
      const receipt = json(file);
      const fields = receipt.events.flatMap((event, i) => [
        { path: "/" + i + "/arguments/item", label: "Item" },
        ...(event.status === "ok"
          ? [{ path: "/" + i + "/output/content/0/text", label: "Stock count" }]
          : []),
      ]);
      run(
        "disclose",
        file,
        ...pub,
        ...authority,
        ...vault,
        ...fields.flatMap((f) => ["--field", f.path]),
        "--out",
        id + ".show",
      );
      run(
        "anchor",
        file,
        "--key",
        "worker.pem",
        ...authority,
        "--witness",
        "witness.pub",
        "--url",
        url,
        "--out",
        id + ".proof",
      );
      sessions.push({
        receipt,
        fields,
        openings: json(id + ".show").fields,
        anchor: json(id + ".proof"),
        publicKey: text("worker.pub"),
        authority: text("authority.pub"),
        witness: text("witness.pub"),
      });
    }
    return sessions;
  } finally {
    if (service && service.exitCode === null && service.signalCode === null) {
      const done = once(service, "close");
      service.kill();
      await done;
    }
    rmSync(cwd, { recursive: true, force: true });
  }
}

export function terminalDemo(sessions) {
  return (index, edit) => {
    const { receipt, openings, publicKey, authority, witness, anchor } =
      sessions[index];
    const copy = structuredClone(receipt);
    if (edit !== undefined) copy.events[edit].tool = "stock_edited";
    const signer = createPublicKey(publicKey);
    verifyReceipt(copy, signer, { authority: createPublicKey(authority) });
    checkFields(copy, openings);
    verifyAnchor(anchor, copy, signer, createPublicKey(witness));
    return { receipt: copy, fields: openings, anchored: true };
  };
}
