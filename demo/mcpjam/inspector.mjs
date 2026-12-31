import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { chromium } from "playwright";
import { setTimeout as delay } from "node:timers/promises";

const host = "127.0.0.1";
async function freePort() {
  const probe = createServer();
  probe.listen(0, host);
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
async function waitForServer(child, origin) {
  for (let i = 0; i < 120; i++) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null)
      throw Error("Inspector exited");
    try {
      const r = await fetch(origin, {
        signal: AbortSignal.timeout(500),
        redirect: "error",
      });
      if (r.ok && (await r.text()).includes("MCPJam")) return;
    } catch {}
    await delay(125);
  }
  throw Error("Inspector startup timed out");
}
async function finalized(work) {
  for (let i = 0; i < 100; i++) {
    if (
      JSON.parse(readFileSync(join(work, "receipt.json"), "utf8")).exitCode !==
      -1
    )
      return;
    await delay(50);
  }
  throw Error("Incomplete receipt");
}
export async function inspector(work, args, key, queries) {
  const keyFile = join(work, "vault.key");
  writeFileSync(keyFile, key, { mode: 0o600 });
  // Neither Inspector's configuration nor the browser sees the key.
  const sales = {
    command: "/usr/bin/env",
    args: [
      "-i",
      "/bin/sh",
      "-c",
      'export DEMO_VAULT="$(cat "$1")"; shift; exec "$@"',
      "receipt",
      keyFile,
      process.execPath,
      ...args,
    ],
  };
  const port = await freePort();
  const origin = "http://" + host + ":" + port;
  const root = join(import.meta.dirname, "node_modules/@mcpjam/inspector");
  const home = join(work, "inspector");
  mkdirSync(home);
  // Use the packaged server directly. The interactive launcher opens the
  // user's default browser, which would share their normal browser profile.
  const child = spawn(
    process.env.MCPJAM_NODE || process.execPath,
    [join(root, "dist/server/index.js")],
    {
      cwd: root,
      stdio: "ignore",
      env: {
        HOME: home,
        PATH: process.env.PATH,
        DO_NOT_TRACK: "1",
        HOST: host,
        PORT: String(port),
        SERVER_PORT: String(port),
        BASE_URL: origin,
        NODE_ENV: "production",
        MCP_INITIAL_TAB: "tools",
        MCP_CONFIG_DATA: JSON.stringify({ mcpServers: { sales } }),
      },
    },
  );
  const closed = new Promise((resolve) => child.once("close", resolve));
  child.on("error", () => {});
  let browser;
  let complete = false;
  let phase = "starting the local Inspector";
  try {
    await waitForServer(child, origin);
    phase = "opening Tools in Chromium";
    browser = await chromium.launch({
      env: { HOME: home, PATH: process.env.PATH },
    });
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: "block",
    });
    page.setDefaultTimeout(16000);
    await page.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin
        ? route.continue()
        : route.abort(),
    );
    await page.routeWebSocket("**/*", (ws) => ws.close());
    await page.goto(origin);
    phase = "connecting to the read-only sales server";
    await page.getByText("execute_sql", { exact: true }).first().click();
    const replies = [];
    for (const [i, sql] of queries.entries()) {
      phase = "running query " + (i + 1);
      await page.getByPlaceholder("Enter sql").fill(sql);
      const [response] = await Promise.all([
        page.waitForResponse(origin + "/api/mcp/tools/execute"),
        page.getByRole("button", { name: "Run", exact: true }).click(),
      ]);
      assert.equal(response.status(), 200);
      const { status, result } = await response.json();
      assert.equal(status, "completed");
      assert.equal(
        JSON.parse(result.content[0].text).data.statements[0].sql,
        sql,
      );
      replies.push(result.content[0].text);
      console.log(
        "Inspector · execute_sql · " +
          ["order status", "paid by region", "refund rate"][i] +
          " · OK",
      );
    }
    complete = true;
    return replies;
  } catch {
    console.error("MCPJam failed while " + phase + ".");
    throw Error("Inspector failed");
  } finally {
    await browser?.close().catch(() => {});
    child.kill("SIGTERM");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 4000);
    try {
      await closed;
    } finally {
      clearTimeout(timeout);
    }
    if (complete) await finalized(work);
  }
}
