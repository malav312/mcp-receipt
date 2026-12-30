import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readEvidence } from "../dist/verifier.mjs";
import { Inspector } from "../dist/inspect.js";

test(
  "filesystem demo verifies the exact reads and exports only public evidence",
  {
    skip:
      Number(process.versions.node.split(".")[0]) < 24 &&
      "Filesystem server requires Node 24",
  },
  (t) => {
    const base = mkdtempSync(join(tmpdir(), "receipt demo "));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const result = spawnSync(
      process.execPath,
      ["demo/filesystem.mjs", "--inspect"],
      {
        env: { TMPDIR: base, SENTINEL: "never-export-this-value" },
        encoding: "utf8",
        timeout: 30000,
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Edited disclosure rejected/);
    assert.match(result.stdout, /42 passed, 1 failed/);
    assert.match(result.stdout, /Signature verified/);
    const [folder] = readdirSync(base).filter((n) =>
      n.startsWith("mcp-evidence-"),
    );
    assert.ok(folder);
    assert.equal(
      readdirSync(base).some((n) => n.startsWith("mcp-private-")),
      false,
    );
    const out = join(base, folder);
    const files = readdirSync(out).sort();
    assert.deepEqual(files, [
      "receipt.json",
      "results.json",
      "signer.pub",
      "verifier.mjs",
    ]);
    const text = (file) => readFileSync(join(out, file), "utf8");
    const all = files.map(text).join("") + result.stdout + result.stderr;
    assert.doesNotMatch(all, /never-export-this-value|BEGIN PRIVATE KEY/);
    assert.doesNotMatch(
      text("receipt.json"),
      /checks\.csv|Juniper|release\.txt/,
    );
    assert.ok(!text("results.json").includes(base));
    const evidence = readEvidence([
      join(out, "results.json"),
      "--public",
      join(out, "signer.pub"),
      "--require-success",
    ]);
    assert.deepEqual(evidence.receipt, JSON.parse(text("receipt.json")));
    assert.deepEqual(
      evidence.fields.map((f) => f.path),
      [0, 1, 2].map((i) => "/" + i + "/output/content/0/text"),
    );
    const ui = new Inspector(evidence);
    const screen = () => ui.render(80, 24, false).join("\n");
    assert.match(screen(), /› 01 list_directory/);
    assert.doesNotMatch(screen(), /checks\.csv/);
    ui.key("d");
    assert.match(screen(), /checks\.csv/);
    ui.key("down");
    assert.match(screen(), /› 02 read_text_file/);
  },
);
