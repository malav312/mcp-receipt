import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  existsSync,
  rmSync,
  renameSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { guardedExchange, recoverLogin } from "../dist/login-cleanup.js";
import { RefreshStore } from "../dist/refresh-store.js";

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "receipt-cleanup-"));
  const token = () => randomBytes(32).toString("base64url");
  const access = token(),
    refresh = token();
  const attempts = [];
  const service = { available: true, attempts, access, refresh, exchanges: 0 };
  const server = createServer(async (req, res) => {
    let data = "";
    for await (const part of req) data += part;
    if (req.url === "/token") {
      service.exchanges++;
      return res.end(
        JSON.stringify({
          access_token: access,
          refresh_token: service.refresh,
          token_type: "Bearer",
        }),
      );
    }
    const form = new URLSearchParams(data);
    const hint = form.get("token_type_hint");
    const valid =
      req.method === "POST" &&
      req.url === "/revoke" &&
      form.get("client_id") === "app" &&
      form.get("token") === (hint === "access_token" ? access : refresh);
    attempts.push(valid ? hint : "unexpected");
    if (!service.available && hint === "refresh_token")
      res.writeHead(307, { Location: "/unexpected" });
    res.end();
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const path = join(dir, "grant"),
    key = randomBytes(32).toString("base64"),
    identity = ["test"];
  const config = {
    path,
    key,
    identity,
    endpoint: origin + "/token",
    revoke: origin + "/revoke",
    clientId: "app",
    form: { grant_type: "authorization_code", code: token() },
  };
  return Object.assign(service, {
    config,
    store: new RefreshStore(path, key, identity, new Set()),
    file: path + ".cleanup",
  });
}

test("failed revocation is encrypted, blocks wrap and retries only at the original endpoint", async (t) => {
  const s = await setup(t);
  s.available = false;
  await assert.rejects(
    guardedExchange(s.config, () => {
      throw Error();
    }),
  );
  const both = ["access_token", "refresh_token"];
  assert.deepEqual(s.attempts, both);
  const bytes = readFileSync(s.file);
  for (const value of [s.access, s.refresh, s.config.key])
    assert.ok(!bytes.includes(value));
  assert.throws(() => s.store.load(), /cleanup/);
  await assert.rejects(
    recoverLogin({ ...s.config, revoke: s.config.revoke + "-changed" }),
  );
  await assert.rejects(recoverLogin({ ...s.config, identity: ["other"] }));
  assert.deepEqual(s.attempts, both);
  renameSync(s.file, s.file + ".next");
  s.available = true;
  await recoverLogin(s.config);
  await recoverLogin(s.config);
  assert.deepEqual(s.attempts, [...both, ...both]);
  assert.equal(s.exchanges, 1);
  assert.equal(s.store.load(), undefined);
  assert.ok(!existsSync(s.file));
});

test("lost acknowledgement preserves a durably installed grant", async (t) => {
  const s = await setup(t);
  await assert.rejects(
    guardedExchange(s.config, (refresh) => {
      s.store.save(refresh);
      throw Error();
    }),
  );
  assert.ok(s.store.load() === s.refresh);
  assert.ok(!existsSync(s.file));
  assert.deepEqual(s.attempts, []);
});

test("an access-only response is revoked when login cannot install a grant", async (t) => {
  const s = await setup(t);
  s.refresh = undefined;
  let committed = false;
  await assert.rejects(
    guardedExchange(s.config, () => {
      committed = true;
    }),
  );
  assert.equal(committed, false);
  assert.deepEqual(s.attempts, ["access_token"]);
  assert.ok(!existsSync(s.file));
});
