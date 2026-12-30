import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

// A real MCP client for CI and for reviewers without a model subscription.
export async function localClient(cwd, args, env, calls) {
  const child = spawn(process.execPath, args, {
    cwd,
    env,
    timeout: 20000,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout })[
    Symbol.asyncIterator
  ]();
  let id = 0;
  async function request(method, params) {
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n",
    );
    for (;;) {
      const { value, done } = await lines.next();
      if (done) throw Error("Server closed before responding");
      const msg = JSON.parse(value);
      if (msg.id === undefined) continue;
      assert.equal(msg.id, id);
      assert.ok(msg.result && !msg.result.isError);
      return msg.result;
    }
  }
  try {
    await request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "receipt-demo", version: "1" },
    });
    child.stdin.write(
      '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
    );
    const advertised = (await request("tools/list", {})).tools;
    assert.ok(advertised.every((t) => t.annotations?.readOnlyHint === true));
    for (const call of calls) await request("tools/call", call);
  } finally {
    child.stdin.end();
    assert.deepEqual(await closed, [0, null]);
  }
}

export function claudeClient(cwd, args, work, env, name, tools, prompt) {
  // Pass the secret through a private file, never through argv, the MCP
  // config, or the model prompt. The wrapper drops it before spawning MCP.
  const keyFile = join(work, "vault.key");
  writeFileSync(keyFile, env.DEMO_VAULT, { mode: 0o600 });
  const server = {
    command: "/usr/bin/env",
    args: [
      "-i",
      "/bin/sh",
      "-c",
      'export DEMO_VAULT="$(cat "$1")"; shift; exec "$@"',
      "receipt-demo",
      keyFile,
      process.execPath,
      ...args,
    ],
  };
  const config = join(work, "mcp.json");
  writeFileSync(config, JSON.stringify({ mcpServers: { [name]: server } }), {
    mode: 0o600,
  });
  const result = spawnSync(
    "claude",
    [
      "-p",
      prompt,
      "--no-session-persistence",
      "--strict-mcp-config",
      "--mcp-config",
      config,
      "--tools",
      "",
      "--allowedTools",
      ...tools.map((t) => "mcp__" + name + "__" + t),
      "--setting-sources",
      "",
      "--disable-slash-commands",
      "--output-format",
      "text",
    ],
    { cwd, timeout: 120000, encoding: "utf8" },
  );
  if (result.status !== 0)
    throw Error(
      "Claude Code failed. Check installation, login and MCP permissions.",
    );
}
