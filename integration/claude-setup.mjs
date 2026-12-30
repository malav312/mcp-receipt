import { execFileSync } from "node:child_process";
import {
  writeFileSync,
  mkdtempSync,
  rmSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { readEvidence } from "../dist/verifier.mjs";
const project = mkdtempSync(resolve("dist/claude-project-"));
const existing = process.argv.includes("--existing");
const name = existing ? "sampledocs" : "receipt-files";
if (existing)
  writeFileSync(
    join(project, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        sampledocs: {
          command: process.execPath,
          args: [
            resolve(
              "node_modules/@modelcontextprotocol/server-filesystem/dist/index.js",
            ),
            "--read-only",
            "--confine-roots",
            resolve("demo/files"),
          ],
        },
      },
    }),
  );
let dir;
try {
  const message = execFileSync(
    process.execPath,
    ["dist/cli.js", "init", "--project", project, "--server", name],
    { encoding: "utf8" },
  );
  dir = message.match(/signer.pub: (.+)/)[1];
  const prompt =
    "Use only " +
    name +
    ". Call read_text_file exactly once for " +
    resolve("demo/files/checks.csv") +
    ". No retries. Report the failed check.";
  execFileSync(
    "claude",
    [
      "-p",
      prompt,
      "--tools",
      "",
      "--allowedTools",
      "mcp__" + name + "__read_text_file",
      "--no-session-persistence",
      "--output-format",
      "json",
      "--disable-slash-commands",
    ],
    { cwd: project, stdio: "ignore", timeout: 120000 },
  );
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  const events = files.flatMap((f) => {
    const file = join(dir, f);
    assert.doesNotMatch(readFileSync(file, "utf8"), /checks\.csv|parser/);
    return readEvidence([
      file,
      "--public",
      join(dir, "signer.pub"),
      "--require-success",
      "--scope",
      "stdio:" + name,
    ]).receipt.events;
  });
  assert.deepEqual(
    events.map((e) => e.tool),
    ["read_text_file"],
  );
  console.log("Claude Code read the sample once. Redacted receipt verified.");
} finally {
  if (dir)
    execFileSync("claude", ["mcp", "remove", "--scope", "local", name], {
      cwd: project,
      stdio: "ignore",
    });
  const expected = join(
    homedir(),
    ".mcp-receipt",
    createHash("sha256").update(project).digest("hex").slice(0, 20),
    name,
  );
  if (dir === expected) rmSync(dir, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
}
