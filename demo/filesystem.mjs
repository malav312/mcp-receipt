import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { localClient, claudeClient } from "./clients.mjs";
import { inspect } from "../dist/inspect.js";
import { readEvidence } from "../dist/verifier.mjs";
import { Vault } from "../dist/vault.js";

const claude = process.argv.includes("--claude");
const cli = resolve("dist/cli.js");
const server = resolve(
  "node_modules/@modelcontextprotocol/server-filesystem/dist/index.js",
);
const tools = ["list_directory", "read_text_file"];
const names = ["checks.csv", "release.txt"];
const scope = "filesystem:read";
const inputs = names.map((name) =>
  readFileSync(join("demo/files", name), "utf8"),
);
const [csv, release] = inputs;
const checks = csv
  .trim()
  .split("\n")
  .slice(1)
  .map((line) => line.split(","));
const key = randomBytes(32);
const env = { DEMO_VAULT: key.toString("base64") };

function verifyRun(work, root) {
  const receipt = join(work, "receipt.json");
  const pub = join(work, "signer.pub");
  const policy = [
    "--public",
    pub,
    "--scope",
    scope,
    "--allow",
    tools.join(","),
    "--require-success",
  ];
  const { receipt: r } = readEvidence([receipt, ...policy]);
  assert.deepEqual(
    r.events.map((e) => e.tool),
    [tools[0], tools[1], tools[1]],
  );
  const vault = new Vault(join(work, "fields.bin"), key);
  const paths = vault
    .reveal(
      r,
      r.events.map((_, i) => "/" + i + "/arguments/path"),
    )
    .fields.map((f) => f.value);
  assert.equal(paths[0], root);
  assert.deepEqual(
    paths.slice(1).sort(),
    names.map((n) => join(root, n)),
  );
  const fields = r.events.map((_, i) => "/" + i + "/output/content/0/text");
  const disclosed = vault.reveal(r, fields);
  const outputs = disclosed.fields.map((f) => f.value);
  assert.deepEqual(
    outputs[0].split("\n").sort(),
    names.map((n) => "[FILE] " + n),
  );
  assert.deepEqual(readdirSync(root).sort(), names);
  for (const [i, name] of names.entries()) {
    const file = join(root, name);
    assert.equal(outputs[paths.indexOf(file)], inputs[i]);
    assert.equal(readFileSync(file, "utf8"), inputs[i]);
  }
  const results = join(work, "results.json");
  writeFileSync(results, JSON.stringify(disclosed, null, 2));
  const verifier = resolve("dist/verifier.mjs");
  const flags = [...policy, ...fields.flatMap((p) => ["--require-field", p])];
  const verify = (file) =>
    spawnSync(process.execPath, [verifier, file, ...flags], {
      env: {},
      encoding: "utf8",
    });
  const verified = verify(results);
  assert.equal(verified.status, 0);
  const edited = join(work, "edited.json");
  disclosed.fields[1].value = "edited";
  writeFileSync(edited, JSON.stringify(disclosed));
  assert.equal(verify(edited).status, 1);
  console.log(verified.stdout.trim());
  console.log("Both reads match the files. Edited disclosure rejected.");
  const total = (column) =>
    checks.reduce((sum, row) => sum + Number(row[column]), 0);
  console.log(release.trim().replaceAll("\n", " / "));
  console.log(
    total(1) +
      " passed, " +
      total(2) +
      " failed. Failing service: " +
      checks
        .filter((row) => Number(row[2]) > 0)
        .map((row) => row[0])
        .join(", "),
  );
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "mcp-evidence-"));
  for (const file of [receipt, results, pub, verifier]) {
    copyFileSync(file, join(dir, basename(file)));
  }
  console.log("Evidence:", dir);
  return readEvidence([results, ...flags]);
}

async function record() {
  const work = mkdtempSync(join(realpathSync(tmpdir()), "mcp-private-"));
  const root = join(work, "files");
  try {
    mkdirSync(root);
    names.forEach((name, i) =>
      writeFileSync(join(root, name), inputs[i], { mode: 0o444 }),
    );
    chmodSync(root, 0o555);
    const pem = join(work, "signer.pem");
    const gen = spawnSync(
      process.execPath,
      [cli, "keygen", "--key", pem, "--public", join(work, "signer.pub")],
      { env: {} },
    );
    assert.equal(gen.status, 0);
    const args = [
      cli,
      "wrap",
      "--key",
      pem,
      "--out",
      join(work, "receipt.json"),
      "--actor",
      claude ? "claude-code-demo" : "local-demo",
      "--scope",
      scope,
      "--vault",
      join(work, "fields.bin"),
      "--vault-key-env",
      "DEMO_VAULT",
      "--",
      process.execPath,
      server,
      "--read-only",
      "--confine-roots",
      root,
    ];
    if (claude) {
      const prompt = `Use only readonlyfs. Call list_directory once for ${root}, then read_text_file once for each listed file, using its absolute path. No retries. Report release, build, stage, total passes, failures and the failing service. If unavailable, stop.`;
      claudeClient(root, args, work, env, "readonlyfs", tools, prompt);
    } else
      await localClient(root, args, env, [
        { name: tools[0], arguments: { path: root } },
        ...names.map((name) => ({
          name: tools[1],
          arguments: { path: join(root, name) },
        })),
      ]);
    return verifyRun(work, root);
  } finally {
    if (readdirSync(work).includes("files")) chmodSync(root, 0o700);
    rmSync(work, { recursive: true, force: true });
  }
}
try {
  console.log(
    "Read-only filesystem demo with " +
      (claude ? "Claude Code" : "the local client"),
  );
  const evidence = await record();
  if (process.argv.includes("--inspect")) inspect(evidence);
} catch (error) {
  console.error(
    error.message.startsWith("Claude Code failed.")
      ? error.message
      : "Filesystem demo failed. Use Node.js 24, run npm ci and check that the client made one listing and two successful reads.",
  );
  process.exitCode = 1;
}
