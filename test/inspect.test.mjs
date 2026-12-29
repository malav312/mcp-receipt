import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Inspector } from "../dist/inspect.js";
import { Recorder } from "../dist/receipt.js";
import { fixtures, terminalDemo } from "../demo/fixtures.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
function record(count) {
  const recorder = new Recorder({
    actor: "actor\x1b]52;clipboard\x07",
    scope: "test",
    raw: true,
  });
  for (let id = 0; id < count; id++) {
    recorder.observe("client", {
      jsonrpc: "2.0",
      method: "tools/call",
      id,
      params: { name: "test\n\x1b[2J", arguments: { token: "secret-marker" } },
    });
    recorder.observe("server", {
      jsonrpc: "2.0",
      id,
      result: { value: "secret-marker" },
    });
  }
  return recorder.finish(privateKey, 0);
}
const screen = (ui, w = 96, h = 22) => ui.render(w, h, false).join("\n");

test("terminal navigation keeps payloads hidden, escapes control characters and handles resizing", () => {
  const ui = new Inspector({
    receipt: record(105),
    fields: [],
    anchored: false,
  });
  ui.key("end");
  assert.match(screen(ui), /› 105/);
  ui.key("up");
  assert.match(screen(ui), /Call 104/);
  ui.key("home");
  ui.key("down");
  assert.match(screen(ui), /Call 02/);
  ui.key("d");
  assert.match(screen(ui), /Raw payload hidden/);
  assert.match(screen(ui), /actor\\u001b/);
  ui.key("j");
  assert.match(screen(ui), /"tool"/);
  for (const [w, h] of [
    [46, 14],
    [70, 20],
    [80, 24],
    [160, 40],
  ]) {
    for (let i = 0; i < 25; i++) {
      const lines = ui.render(w, h, false);
      assert.ok(lines.length < h && lines.every((l) => l.length < w));
      assert.doesNotMatch(lines.join(""), /secret-marker|[\x00-\x1f]/);
      ui.key("pagedown");
    }
    ui.key("pageup");
  }
  assert.match(screen(ui, 32, 10), /Resize/);
  assert.match(
    screen(new Inspector({ receipt: record(0), fields: [], anchored: false })),
    /No tool calls/,
  );
});

test("inspect CLI verifies offline before printing, fails closed and never logs payloads", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "inspect-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(
    join(cwd, "key.pub"),
    publicKey.export({ format: "pem", type: "spki" }),
  );
  const r = record(1);
  const run = (...args) => {
    writeFileSync(join(cwd, "doc"), JSON.stringify(r));
    const result = spawnSync(
      process.execPath,
      [
        resolve("dist/cli.js"),
        "inspect",
        "doc",
        "--public",
        "key.pub",
        ...args,
      ],
      { cwd, encoding: "utf8", timeout: 5000 },
    );
    assert.doesNotMatch(result.stdout + result.stderr, /secret-marker|\x1b/);
    return result;
  };
  assert.match(run().stdout, /Signature verified +Label only +No proof/);
  assert.equal(run("--anchor", "doc").status, 1);
  r.events[0].tool = "secret-marker";
  const rejected = run();
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, "");
  assert.match(rejected.stderr, /Chain mismatch at step 1/);
});

test("signed terminal demo reveals only selected fields, restores edits and switches checkpoints without replay", async (t) => {
  const sessions = await fixtures();
  const original = structuredClone(sessions);
  const ui = new Inspector(terminalDemo(sessions));
  assert.match(screen(ui), /Certified +Anchored/);
  assert.match(screen(ui, 80, 24), /› 01 stock +ok/);
  assert.doesNotMatch(screen(ui), /"tea"/);
  ui.key("d");
  assert.match(screen(ui), /item = "tea"/);
  assert.match(screen(ui), /text = "8"/);
  ui.key("down");
  assert.doesNotMatch(screen(ui), /"tea"|"coffee"/);
  ui.key("c");
  assert.match(screen(ui), /Call 04 +incomplete/);
  assert.match(screen(ui), /Outcome unknown/);
  ui.key("d");
  assert.match(screen(ui, 46, 14), /item = "water"/);
  assert.doesNotMatch(screen(ui), /private order|output\/content/);
  ui.key("t");
  assert.match(screen(ui), /REJECTED +Chain mismatch at step 4/);
  ui.key("d");
  assert.doesNotMatch(screen(ui), /Signature verified|water/);
  ui.key("r");
  assert.match(screen(ui), /CHECKPOINT/);
  ui.key("c");
  assert.match(screen(ui), /FINAL/);
  assert.deepEqual(sessions, original);
  const cwd = mkdtempSync(join(tmpdir(), "inspect-proof-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const { receipt, openings, authority, witness, anchor, publicKey } =
    sessions[1];
  for (const [name, data] of Object.entries({
    publicKey,
    witness,
    authority,
    anchor: JSON.stringify(anchor),
  }))
    writeFileSync(join(cwd, name), data);
  function verify() {
    writeFileSync(
      join(cwd, "doc"),
      JSON.stringify({
        format: "mcp-disclosure/v1",
        receipt,
        fields: openings,
      }),
    );
    const r = spawnSync(
      process.execPath,
      [
        resolve("dist/cli.js"),
        "inspect",
        "doc",
        "--public",
        "publicKey",
        "--authority",
        "authority",
        "--anchor",
        "anchor",
        "--witness",
        "witness",
      ],
      { cwd, encoding: "utf8", timeout: 5000 },
    );
    assert.doesNotMatch(r.stdout + r.stderr, /water|private order|marker/);
    return r;
  }
  assert.match(verify().stdout, /CHECKPOINT[\s\S]*Certified +Anchored/);
  openings[0].value = "marker";
  assert.equal(verify().status, 1);
});
