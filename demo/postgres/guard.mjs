import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { calls } from "./plan.mjs";

const home = process.argv[2];
const db = spawn(
  process.execPath,
  [
    join(import.meta.dirname, "node_modules/@bytebase/dbhub/dist/index.js"),
    "--transport",
    "stdio",
    "--config",
    join(home, "dbhub.toml"),
  ],
  {
    cwd: home,
    env: { HOME: home, PGHOST: home, PGPORT: "57432" },
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 120000,
  },
);
const input = createInterface({ input: process.stdin });
let next = 0;
const methods = new Set([
  "initialize",
  "notifications/initialized",
  "notifications/cancelled",
  "ping",
  "tools/list",
]);
input.on("line", (line) => {
  const msg = JSON.parse(line);
  if (methods.has(msg.method)) return db.stdin.write(line + "\n");
  // Forward each planned query at most once, even if a response gets lost.
  if (
    msg.method === "tools/call" &&
    msg.id != null &&
    next < calls.length &&
    isDeepStrictEqual(
      { name: msg.params?.name, arguments: msg.params?.arguments },
      calls[next],
    )
  ) {
    db.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        method: msg.method,
        params: calls[next++],
      }) + "\n",
    );
  } else if (msg.id != null) {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "Outside the demo plan" },
      }) + "\n",
    );
  }
});
input.on("close", () => db.stdin.end());
db.stdout.pipe(process.stdout);
db.on("close", (code) => {
  process.exitCode = code ?? 1;
  input.close();
  process.stdin.pause();
});
process.on("SIGTERM", () => db.kill());
