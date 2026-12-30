// This process sits between the stdio wrapper and GitHub's server. Only the
// server gets the GitHub token. Never relay the server's stderr or log RPCs.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { requests, safeText } from "./policy.mjs";

const calls = JSON.parse(readFileSync("calls.json", "utf8"));
const permit = requests(calls);
const auth = spawnSync("gh", ["auth", "token", "--hostname", "github.com"], {
  encoding: "utf8",
  timeout: 15000,
  stdio: ["ignore", "pipe", "ignore"],
});
const token = auth.stdout?.trim();
if (auth.status !== 0 || !token) process.exit(1);
const server = spawn(
  "./github-mcp-server",
  [
    "stdio",
    "--read-only",
    "--tools",
    calls.map((c) => c.name).join(","),
    "--enable-command-logging=false",
    "--log-tool-calls=false",
  ],
  {
    env: { HOME: process.cwd(), GITHUB_PERSONAL_ACCESS_TOKEN: token },
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 90000,
  },
);
const input = createInterface({ input: process.stdin });
function stop() {
  process.exitCode = 1;
  input.close();
  server.kill();
}
server.on("error", stop);
server.stdin.on("error", stop);
process.stdout.on("error", stop);
process.on("SIGTERM", stop);
input.on("line", (line) => {
  try {
    const msg = JSON.parse(line);
    if (!permit(msg)) {
      // Claude also probes optional MCP methods. Deny them locally
      // without breaking the session or asking GitHub for resources.
      if (msg.id !== undefined)
        console.log(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: "Outside demo scope" },
          }),
        );
      return;
    }
    // Drop all optional call metadata before forwarding to GitHub.
    if (msg.method === "tools/call") {
      const { name, arguments: args } = msg.params;
      msg.params = { name, arguments: args };
    }
    server.stdin.write(JSON.stringify(msg) + "\n");
  } catch {
    stop();
  }
});
input.on("close", () => server.stdin.end());
createInterface({ input: server.stdout }).on("line", (line) => {
  if (!safeText(line, token)) return stop();
  process.stdout.write(line + "\n");
});
server.on("close", (code) => {
  process.exitCode ??= code ?? 1;
  input.close();
  process.stdin.pause();
});
