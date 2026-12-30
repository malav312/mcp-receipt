import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID, createPublicKey } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { verifyReceipt, checkFields } from "../dist/verifier.mjs";

test(
  "Sales evidence is bound to the signed-in account",
  { timeout: 200000 },
  async (t) => {
    const port = "49391";
    const origin = "http://127.0.0.1:" + port;
    const server = spawn(process.execPath, ["demo/sales/start.mjs"], {
      env: { ...process.env, SALES_PORT: port },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const closed = once(server, "close");
    t.after(async () => {
      server.kill();
      await closed;
    });
    let logs = "";
    server.stderr.on("data", (c) => (logs += c));
    await new Promise((resolve, reject) => {
      server.stdout.on("data", (c) => {
        logs += c;
        if (logs.includes("Sales analyst ready")) resolve();
      });
      server.once("close", () => reject(Error("Sales server failed to start")));
    });
    const post = (path, body = {}, cookie = "", source = origin) =>
      fetch(origin + "/api/" + path, {
        method: "POST",
        headers: { origin: source, cookie, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const email = randomUUID() + "@example.test",
      password = randomUUID();
    async function login(path, address = email) {
      const response = await post("auth/" + path + "/email", {
        name: "Analyst",
        email: address,
        password,
      });
      assert.equal(response.status, 200);
      const cookie = response.headers
        .getSetCookie()
        .map((v) => v.split(";")[0])
        .join("; ");
      assert.ok(cookie);
      return cookie;
    }
    assert.equal((await fetch(origin)).status, 200);
    assert.equal((await post("analyze")).status, 401);
    const first = await login("sign-up");
    assert.equal(
      (await post("analyze", {}, first, "https://example.test")).status,
      403,
    );
    assert.equal(
      (await post("analyze", { actor: "other" }, first)).status,
      400,
    );
    const response = await post("analyze", {}, first);
    assert.equal(response.status, 200);
    const report = await response.json();
    const { receipt, fields } = report.presentation;
    const account = await (
      await fetch(origin + "/api/me", { headers: { cookie: first } })
    ).json();
    assert.match(account.actor, /^better-auth:.+/);
    verifyReceipt(receipt, createPublicKey(report.signer), {
      actor: account.actor,
      authority: createPublicKey(report.authority),
      scope: "postgres:read",
      allow: ["execute_sql"],
      requireSuccess: true,
    });
    checkFields(receipt, fields);
    assert.equal(fields.length, 3);
    const publicData = JSON.stringify(report) + logs;
    for (const secret of [
      email,
      password,
      first.split("=")[1],
      "PRIVATE KEY",
      "postgres://",
    ])
      assert.ok(!publicData.includes(secret));
    assert.equal((await post("verify", report, first)).status, 200);
    const changed = structuredClone(report);
    changed.presentation.fields[0].value =
      changed.presentation.fields[0].value.replace("610", "910");
    assert.equal((await post("verify", changed, first)).status, 422);
    const other = await login("sign-up", randomUUID() + "@example.test");
    assert.equal((await post("verify", report, other)).status, 422);
    assert.equal((await post("auth/sign-out", {}, first)).status, 200);
    assert.equal((await post("verify", report, first)).status, 401);
    const again = await login("sign-in");
    assert.equal((await post("verify", report, again)).status, 200);
  },
);
