// Exercise real stdio pipes and the normal signed, synced storage path.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { verifyReceipt } from "../dist/verifier.mjs";

const { values } = parseArgs({
  options: {
    calls: { type: "string", default: "60" },
    rounds: { type: "string", default: "5" },
  },
});
const calls = Number(values.calls);
const rounds = Number(values.rounds);
assert(
  Number.isInteger(calls) && calls >= 10 && calls <= 1000,
  "Use 10–1000 calls",
);
assert(
  Number.isInteger(rounds) && rounds >= 1 && rounds <= 20,
  "Use 1–20 rounds",
);

const modes = ["direct", "hashed", "vault"];
const samples = new Map(modes.map((mode) => [mode, []]));
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const dir = mkdtempSync("bench/.session-");
const key = join(dir, "signer.pem");
const inventory = [
  ["tea", "8"],
  ["coffee", "3"],
  ["cocoa", "5"],
  ["water", "12"],
];

function percentile(data, p = 0.5) {
  const sorted = data.toSorted((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * p) - 1];
}

async function session(mode, round) {
  const base = join(dir, mode + "-" + round);
  const receiptPath = base + ".json";
  const vaultPath = base + ".vault";
  const env = { PATH: process.env.PATH };
  const server = ["demo/server.mjs"];
  const wrapper = [
    "dist/cli.js",
    "wrap",
    "--key",
    key,
    "--out",
    receiptPath,
    "--actor",
    "benchmark",
    "--scope",
    "inventory:read",
  ];
  if (mode === "vault") {
    env.BENCH_KEY = randomBytes(32).toString("base64");
    wrapper.push("--vault", vaultPath, "--vault-key-env", "BENCH_KEY");
  }
  const child = spawn(
    process.execPath,
    mode === "direct"
      ? server
      : [...wrapper, "--", process.execPath, ...server],
    {
      env,
      stdio: ["pipe", "pipe", "inherit"],
      timeout: 180000,
      killSignal: "SIGKILL",
    },
  );
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  let id = 0;
  async function send(method, params) {
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n",
    );
    const line = await lines.next();
    assert(!line.done, "Server exited during a request");
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    return response.result;
  }

  const latency = [];
  try {
    await send("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "benchmark", version: "1" },
    });
    child.stdin.write(
      '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
    );
    const { tools } = await send("tools/list", {});
    assert.equal(tools[0].name, "stock");
    for (let i = 0; i < calls; i++) {
      const [item, expected] = inventory[i % inventory.length];
      const start = performance.now();
      const result = await send("tools/call", {
        name: "stock",
        arguments: { item },
      });
      latency.push(performance.now() - start);
      assert.equal(result.content[0].text, expected);
    }
  } finally {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  }

  if (mode === "direct") return { latency };
  const text = readFileSync(receiptPath, "utf8");
  function verify() {
    return verifyReceipt(JSON.parse(text), publicKey, {
      requireSuccess: true,
      allow: ["stock"],
    });
  }
  const receipt = verify();
  assert.equal(receipt.events.length, calls);
  assert.equal(!!receipt.selective, mode === "vault");
  assert(receipt.events.every((event, i) => event.id === i + 3));
  const verification = [];
  for (let i = 0; i < 21; i++) {
    const start = performance.now();
    verify();
    verification.push(performance.now() - start);
  }
  return {
    latency,
    verification,
    receiptBytes: Buffer.byteLength(text),
    vaultBytes: mode === "vault" ? statSync(vaultPath).size : 0,
  };
}

try {
  console.log(
    process.version,
    process.platform,
    process.arch,
    cpus()[0]?.model,
  );
  console.log(
    rounds +
      " sessions per mode, " +
      calls +
      " sequential stock calls per session",
  );
  writeFileSync(key, privateKey.export({ type: "pkcs8", format: "pem" }), {
    mode: 0o600,
    flag: "wx",
  });
  for (let round = 0; round < rounds; round++) {
    // Rotate order to spread cold caches and transient load across modes.
    for (let i = 0; i < modes.length; i++) {
      const mode = modes[(i + round) % modes.length];
      samples.get(mode).push(await session(mode, round));
    }
  }

  const fifth = Math.floor(calls / 5);
  console.log(
    "All times in ms. Early and late are medians for the first and last " +
      fifth +
      " calls.",
  );
  console.table(
    modes.map((mode) => {
      const rows = samples.get(mode);
      const times = rows.flatMap((row) => row.latency);
      const rounded = (xs, p) => percentile(xs, p).toFixed(3);
      return {
        mode,
        p50: rounded(times),
        p95: rounded(times, 0.95),
        early: rounded(rows.flatMap((row) => row.latency.slice(0, fifth))),
        late: rounded(rows.flatMap((row) => row.latency.slice(-fifth))),
        verify:
          mode === "direct"
            ? "–"
            : rounded(rows.flatMap((row) => row.verification)),
        receiptBytes:
          mode === "direct"
            ? "–"
            : percentile(rows.map((row) => row.receiptBytes)),
        vaultBytes:
          mode === "vault"
            ? percentile(rows.map((row) => row.vaultBytes))
            : "–",
      };
    }),
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
