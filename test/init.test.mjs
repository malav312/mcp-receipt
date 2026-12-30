import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

test("init pins project commands, preserves config, keeps keys local", (t) => {
  const project = mkdtempSync(join(tmpdir(), "sample project "));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const config = join(project, ".mcp.json");
  const server = {
    command: process.execPath,
    args: ["-e", "process.stdin.resume()"],
  };
  const write = (s) =>
    writeFileSync(config, JSON.stringify({ mcpServers: { reports: s } }));
  const env = { HOME: project, PATH: project };
  const invoke = (...args) =>
    spawnSync(process.execPath, args, { cwd: project, env, encoding: "utf8" });
  const setup = () =>
    invoke(resolve("dist/cli.js"), "init", "--server", "reports");
  writeFileSync(
    join(project, "claude"),
    '#!/bin/sh\nprintf "%s\\n" "$@" > registration\n',
    { mode: 0o700 },
  );
  for (const settings of [
    { env: { TOKEN: "synthetic-sentinel" } },
    { type: "http" },
    { args: ["${TOKEN}"] },
  ]) {
    write({ ...server, ...settings });
    const bad = setup();
    assert.equal(bad.status, 1);
    assert.ok(!(bad.stdout + bad.stderr).includes("synthetic-sentinel"));
  }
  write(server);
  const before = readFileSync(config, "utf8");
  const result = setup();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(config, "utf8"), before);
  const registration = readFileSync(join(project, "registration"), "utf8")
    .trim()
    .split("\n");
  assert.deepEqual(registration.slice(0, 7), [
    "mcp",
    "add",
    "--scope",
    "local",
    "reports",
    "--",
    process.execPath,
  ]);
  const dir = result.stdout.match(/signer.pub: (.+)/)[1];
  assert.equal(statSync(join(dir, "signer.pem")).mode & 0o777, 0o600);
  const launch = () => invoke(...registration.slice(7));
  // Changing the selected executable must invalidate the registration.
  write({ ...server, args: ["--version"] });
  assert.match(launch().stderr, /Server changed/);
});
