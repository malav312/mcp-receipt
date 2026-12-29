import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  statSync,
  rmSync,
  chmodSync,
  symlinkSync,
  readdirSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const key = () => randomBytes(32).toString("base64");

async function fixture(t, rotate = true) {
  const cwd = mkdtempSync(join(tmpdir(), "receipt-store-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const store = join(cwd, "grant.enc");
  const storeKey = key(),
    seed = key();
  let current = seed,
    access,
    exchanges = 0,
    calls = 0;
  const registrationKey = key();
  const secrets = [seed, storeKey, registrationKey];
  function check(value) {
    for (const token of secrets) {
      for (const variant of [token, encodeURIComponent(token)]) {
        assert.ok(!value.includes(variant), "credential leaked");
      }
    }
  }
  const codes = new Map();
  let mode,
    authorizations = 0,
    redemptions = 0;
  const states = new Set();
  let discoveryMode,
    registeredRedirect,
    registrations = 0,
    probes = 0;
  const metadataPaths = [];
  let provider;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = (value, status = 200) =>
      res
        .writeHead(status, { "Content-Type": "application/json" })
        .end(JSON.stringify(value));
    if (req.method === "GET" && req.url === "/mcp") {
      probes++;
      assert.ok(!req.headers.authorization);
      if (discoveryMode === "fallback") return res.writeHead(405).end();
      return res
        .writeHead(401, {
          "WWW-Authenticate": 'Bearer resource_metadata="' + url + '/metadata"',
        })
        .end(seed);
    }
    if (req.url === "/metadata" || req.url.startsWith("/.well-known/")) {
      metadataPaths.push(req.url);
      assert.ok(!req.headers.authorization);
      if (
        req.url === "/metadata" ||
        req.url === "/.well-known/oauth-protected-resource"
      )
        return json({
          resource: url + (discoveryMode === "resource" ? "/wrong" : "/mcp"),
          authorization_servers: [provider + "/tenant"],
        });
      if (
        req.url === "/.well-known/openid-configuration/tenant" ||
        (req.url === "/.well-known/oauth-authorization-server/tenant" &&
          discoveryMode !== "fallback")
      ) {
        return json({
          issuer:
            provider + (discoveryMode === "issuer" ? "/wrong" : "/tenant"),
          authorization_endpoint: provider + "/authorize",
          token_endpoint: provider + "/token",
          registration_endpoint:
            discoveryMode === "untrusted"
              ? "http://127.0.0.1:1/register"
              : provider + "/register",
          code_challenge_methods_supported:
            discoveryMode === "plain" ? ["plain"] : ["S256"],
        });
      }
      return res.writeHead(404).end();
    }
    if (req.url === "/register") {
      registrations++;
      assert.equal(req.method, "POST");
      if (discoveryMode === "authenticated")
        assert.ok(req.headers.authorization === "Bearer " + registrationKey);
      else assert.ok(!req.headers.authorization);
      check(body);
      const fields = JSON.parse(body);
      assert.equal(fields.application_type, "native");
      assert.equal(fields.token_endpoint_auth_method, "none");
      assert.deepEqual(fields.grant_types, [
        "authorization_code",
        "refresh_token",
      ]);
      assert.deepEqual(fields.response_types, ["code"]);
      assert.equal(
        fields.scope,
        discoveryMode === "authenticated" ? "read" : "read offline_access",
      );
      registeredRedirect = fields.redirect_uris[0];
      if (discoveryMode === "rejected")
        return json({ error_description: seed }, 400);
      return json(
        {
          ...fields,
          client_id: "client",
          registration_access_token: seed,
          client_secret: discoveryMode === "confidential" ? seed : undefined,
        },
        201,
      );
    }
    if (req.url.startsWith("/authorize?")) {
      authorizations++;
      const params = new URL(req.url, url).searchParams;
      const state = params.get("state");
      const challenge = params.get("code_challenge");
      assert.ok(state && !states.has(state) && state.length >= 43);
      states.add(state);
      secrets.push(state, challenge);
      assert.equal(params.get("code_challenge_method"), "S256");
      assert.equal(params.get("response_type"), "code");
      assert.equal(params.get("client_id"), "client");
      assert.equal(params.get("prompt"), "consent");
      assert.equal(params.get("scope"), "read offline_access");
      assert.equal(params.get("resource"), url + "/mcp");
      assert.ok(!params.has("code_verifier"));
      const redirect = params.get("redirect_uri");
      assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      if (registeredRedirect) {
        assert.equal(redirect, registeredRedirect);
      }
      const bad = await fetch(redirect + "?state=wrong&code=injected");
      assert.equal(bad.status, 400);
      const dup = await fetch(
        redirect + "?state=" + state + "&state=" + state + "&code=injected",
      );
      assert.equal(dup.status, 400);
      const callback = new URL(redirect);
      callback.searchParams.set("state", state);
      if (mode === "deny") {
        callback.searchParams.set("error", "access_denied");
        callback.searchParams.set("error_description", seed);
      } else {
        const code = key();
        secrets.push(code);
        codes.set(code, { redirect, challenge });
        callback.searchParams.set("code", code);
        if (mode === "duplicate") callback.searchParams.append("code", code);
      }
      return res.writeHead(302, { Location: callback.href }).end();
    }
    if (req.url === "/token") {
      assert.ok(!req.headers.authorization);
      const fields = new URLSearchParams(body);
      if (fields.get("grant_type") === "authorization_code") {
        redemptions++;
        const code = fields.get("code");
        const issued = codes.get(code);
        if (!codes.delete(code)) return res.writeHead(400).end("invalid_grant");
        const verifier = fields.get("code_verifier");
        assert.ok(/^[a-zA-Z0-9_-]{43,128}$/.test(verifier));
        secrets.push(verifier);
        assert.ok(
          createHash("sha256").update(verifier).digest("base64url") ===
            issued.challenge,
        );
        assert.equal(fields.get("redirect_uri"), issued.redirect);
        assert.equal(fields.get("client_id"), "client");
        assert.equal(fields.get("resource"), url + "/mcp");
        assert.ok(!fields.has("refresh_token") && !req.headers.authorization);
        if (mode === "reject")
          return res
            .writeHead(400)
            .end(JSON.stringify({ error_description: code + verifier }));
        const token = key();
        secrets.push(token);
        if (mode !== "missing") {
          current = key();
          secrets.push(current);
        }
        return res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            token_type: "Bearer",
            access_token: token,
            refresh_token: mode === "missing" ? undefined : current,
          }),
        );
      }
      if (discoveryMode) assert.equal(fields.get("client_id"), "client");
      exchanges++;
      if (fields.get("refresh_token") !== current)
        return res.writeHead(400).end(seed);
      if (rotate) current = key();
      access = key();
      secrets.push(current, access);
      return res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          token_type: "bearer",
          refresh_token: rotate ? current : undefined,
          access_token: access,
        }),
      );
    }
    calls++;
    if (req.headers.authorization !== "Bearer " + access)
      return res.writeHead(401).end(access);
    // The store must already have been committed when the tool runs.
    check(readFileSync(store));
    const { id } = JSON.parse(body);
    res
      .writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id, result: { text: "ok" } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = "http://127.0.0.1:" + server.address().port;
  execFileSync(
    process.execPath,
    [cli, "keygen", "--key", "key.pem", "--public", "pub.pem"],
    { cwd },
  );
  async function login(action = "allow", discovery) {
    discoveryMode = discovery;
    provider = url;
    if (discovery === "pinned" || discovery === "unpinned") {
      const other = createServer(server.listeners("request")[0]);
      other.listen(0, "127.0.0.1");
      await once(other, "listening");
      provider = "http://127.0.0.1:" + other.address().port;
      t.after(() => {
        other.close();
        other.closeAllConnections();
      });
    }
    mode = action;
    // Replace only the OS opener. Follow the actual HTTP redirect chain.
    const opener = join(
      cwd,
      process.platform === "darwin" ? "open" : "xdg-open",
    );
    writeFileSync(
      opener,
      `#!${process.execPath}
if(process.env.TEST_STORE_KEY || process.env.INITIAL_TEST_TOKEN)process.exit(2);
fetch(process.argv[2]).then(r=>r.text()).catch(()=>process.exit(3));`,
      { mode: 0o700 },
    );
    const args = [
      cli,
      "login",
      "--http",
      url + "/mcp",
      "--authorize-url",
      url + "/authorize",
      "--token-url",
      url + "/token",
      "--client-id",
      "client",
      "--actor",
      "alice",
      "--scope",
      "read",
      "--oauth-scope",
      "read offline_access",
      "--refresh-store",
      store,
      "--store-key-env",
      "TEST_STORE_KEY",
    ];
    if (discovery)
      args.splice(
        4,
        6,
        ...(discovery === "fallback"
          ? ["--client-id", "client"]
          : ["--register"]),
      );
    if (discovery === "pinned") args.push("--issuer", provider + "/tenant");
    if (discovery === "authenticated" || discovery === "missing-pin") {
      if (discovery === "authenticated")
        args.push("--issuer", provider + "/tenant");
      args.push(
        "--registration-token-env",
        "INITIAL_TEST_TOKEN",
        "--registration-scope",
        "read",
      );
    }
    const result = await new Promise((resolve) =>
      execFile(
        process.execPath,
        args,
        {
          cwd,
          env: {
            ...process.env,
            PATH: cwd,
            TEST_STORE_KEY: storeKey,
            INITIAL_TEST_TOKEN: registrationKey,
          },
          timeout: 8000,
          killSignal: "SIGKILL",
        },
        (err, stdout, stderr) =>
          resolve({ code: err ? (err.signal ?? err.code) : 0, stdout, stderr }),
      ),
    );
    check(result.stderr + result.stdout);
    assert.equal(result.stdout, "");
    if (action === "deny")
      assert.match(result.stderr, /authorization declined.*login again/i);
    assert.equal(result.code, action === "allow" ? 0 : 1, result.stderr);
    if (result.code === 0) check(readFileSync(store));
  }
  let runId = 0;
  async function run({
    bootstrap = false,
    actor = "alice",
    encryptionKey = storeKey,
    status = 0,
    raw = true,
    reuseKey = false,
    includeToken = false,
    crash,
  } = {}) {
    const id = ++runId;
    const output = "r" + id + ".json";
    const env = { ...process.env, TEST_STORE_KEY: encryptionKey };
    delete env.TEST_SEED;
    if (bootstrap) env.TEST_SEED = reuseKey ? encryptionKey : seed;
    const args = [
      cli,
      "wrap",
      "--key",
      "key.pem",
      "--out",
      output,
      "--actor",
      actor,
      "--scope",
      "read",
      "--http",
      url + "/mcp",
      "--token-url",
      url + "/token",
      "--client-id",
      "client",
      "--refresh-store",
      store,
      "--store-key-env",
      "TEST_STORE_KEY",
    ];
    if (discoveryMode) args.splice(args.indexOf("--token-url"), 4);
    if (bootstrap) args.push("--refresh-env", "TEST_SEED");
    if (raw) args.push("--raw");
    if (crash) {
      env.TEST_CRASH = crash;
      env.TEST_STORE = store;
      args.unshift(
        "--import",
        new URL("./crash-store.mjs", import.meta.url).href,
      );
    }
    const { code, stdout, stderr } = await new Promise((resolve) => {
      const child = execFile(
        process.execPath,
        args,
        { cwd, env, timeout: 8000, killSignal: "SIGKILL" },
        (err, stdout, stderr) =>
          resolve({ code: err ? (err.signal ?? err.code) : 0, stdout, stderr }),
      );
      child.stdin.on("error", () => {});
      child.stdin.end(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "tools/call",
          id,
          params: {
            name: "lookup",
            arguments: includeToken ? { value: current } : {},
          },
        }) + "\n",
      );
    });
    check(stdout + stderr);
    assert.ok(!stderr.includes(encryptionKey));
    for (const file of readdirSync(cwd)) {
      if (
        (file.startsWith("grant.enc") &&
          statSync(join(cwd, file), { throwIfNoEntry: false })?.isFile()) ||
        file.endsWith(".json")
      )
        check(readFileSync(join(cwd, file)));
    }
    if (crash) {
      assert.equal(code, "SIGKILL", stderr);
      assert.equal(statSync(store + ".lock").isDirectory(), true);
      return;
    }
    assert.equal(code, status, stderr);
    if (status === 0) {
      const bytes = readFileSync(join(cwd, output));
      check(bytes);
      const receipt = JSON.parse(bytes);
      assert.equal(receipt.raw, raw && !includeToken);
      assert.deepEqual(
        receipt.events.map((e) => [e.id, e.status]),
        [[id, "ok"]],
      );
      const log = execFileSync(
        process.execPath,
        [cli, "verify", output, "--public", "pub.pem", "--require-success"],
        { cwd },
      );
      check(log);
      assert.equal(statSync(store).mode & 0o777, 0o600);
      if (discoveryMode) check(readFileSync(store + ".client"));
      assert.ok(
        !readdirSync(cwd).some(
          (file) =>
            file.startsWith("grant.enc.") && file !== "grant.enc.client",
        ),
      );
    }
    return stderr;
  }
  return {
    cwd,
    store,
    run,
    login,
    discovery: () => ({ registrations, probes, metadataPaths }),
    callbackPort: () => Number(new URL(registeredRedirect).port),
    loginCounts: () => [authorizations, redemptions],
    counts: () => [exchanges, calls],
  };
}

test("restarts use the latest rotation without bootstrap and ignore stale seeds", async (t) => {
  const { run, counts, store } = await fixture(t);
  await run({ bootstrap: true });
  const first = readFileSync(store);
  await run({ raw: false });
  assert.ok(!first.equals(readFileSync(store)));
  await run({ bootstrap: true });
  assert.deepEqual(counts(), [3, 3]);
});

test("wrong keys, different grants, insecure files and tampering fail before exchange", async (t) => {
  const { run, counts, store, cwd } = await fixture(t);
  await run({ bootstrap: true });
  const bytes = readFileSync(store);
  const reject = (options) => run({ bootstrap: true, status: 1, ...options });
  await reject({ encryptionKey: key() });
  await reject({ actor: "bob" });
  chmodSync(store, 0o644);
  await reject();
  chmodSync(store, 0o600);
  chmodSync(cwd, 0o755);
  await reject();
  chmodSync(cwd, 0o700);
  assert.ok(bytes.equals(readFileSync(store)));
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(store, bytes);
  await reject();
  assert.deepEqual(counts(), [1, 1]);
});

test("missing seed, symlink and competing lock never send a grant", async (t) => {
  const { run, counts, store, cwd } = await fixture(t);
  await run({ status: 1 });
  await run({ bootstrap: true, reuseKey: true, status: 1 });
  symlinkSync(join(cwd, "missing"), store);
  await run({ bootstrap: true, status: 1 });
  rmSync(store);
  mkdirSync(store + ".lock");
  await run({ bootstrap: true, status: 1 });
  assert.deepEqual(counts(), [0, 0]);
});

test("a credential loaded on restart forces hashing even when raw mode is requested", async (t) => {
  const { run, counts } = await fixture(t);
  await run({ bootstrap: true });
  await run({ includeToken: true });
  assert.deepEqual(counts(), [2, 2]);
});

for (const crash of ["before-request", "staged", "installed"]) {
  test("restart reclaims a dead owner and recovers " + crash, async (t) => {
    const { run, counts, store } = await fixture(t);
    await run({ bootstrap: true, crash });
    const sent = crash === "before-request" ? 0 : 1;
    assert.deepEqual(counts(), [sent, 0]);
    if (sent) assert.ok(statSync(store + ".pending").isFile());
    if (crash === "staged") assert.ok(statSync(store + ".next").isFile());
    await run({ includeToken: true });
    assert.deepEqual(counts(), [sent + 1, 1]);
    await run({ raw: false });
    assert.deepEqual(counts(), [sent + 2, 2]);
  });
}

test("lost response blocks stale seed replay, even after a second restart", async (t) => {
  const { run, counts } = await fixture(t);
  await run({ bootstrap: true, crash: "lost-response" });
  for (const bootstrap of [false, true]) {
    const stderr = await run({ bootstrap, status: 1 });
    assert.match(stderr, /Reauthorize/);
  }
  assert.deepEqual(counts(), [1, 0]);
});

test("corrupt staged token never falls back to the old token", async (t) => {
  const { run, counts, store } = await fixture(t);
  await run({ bootstrap: true, crash: "staged" });
  const next = readFileSync(store + ".next");
  next[20] ^= 1;
  writeFileSync(store + ".next", next);
  await run({ bootstrap: true, status: 1 });
  assert.deepEqual(counts(), [1, 0]);
});

test("a live lock owner cannot be displaced", async (t) => {
  const { run, counts, store } = await fixture(t);
  const lock = store + ".lock";
  mkdirSync(lock, { mode: 0o700 });
  const owner = process.pid + "-" + randomBytes(16).toString("hex");
  writeFileSync(join(lock, owner), "");
  await run({ bootstrap: true, status: 1 });
  assert.deepEqual(readdirSync(lock), [owner]);
  assert.deepEqual(counts(), [0, 0]);
});

test("a successful exchange without rotation keeps the existing token recoverable", async (t) => {
  const { run, counts } = await fixture(t, false);
  await run({ bootstrap: true, crash: "staged" });
  await run();
  await run();
  assert.deepEqual(counts(), [3, 2]);
});

test("browser PKCE login seeds an encrypted grant and a fresh CLI verifies a tool call", async (t) => {
  const { login, loginCounts, run, counts } = await fixture(t);
  await login();
  assert.deepEqual(loginCounts(), [1, 1]);
  await run();
  await run({ raw: false });
  assert.deepEqual(counts(), [2, 2]);
});

test("PKCE reauthorization replaces an uncertain rotation without replaying it", async (t) => {
  const { login, loginCounts, run, counts, store } = await fixture(t);
  await run({ bootstrap: true, crash: "lost-response" });
  const pending = readFileSync(store + ".pending");
  await login("deny");
  assert.ok(pending.equals(readFileSync(store + ".pending")));
  await run({ status: 1 });
  await login();
  assert.deepEqual(loginCounts(), [2, 1]);
  await run({ includeToken: true });
  assert.deepEqual(counts(), [2, 1]);
});

test("denied or invalid login keeps a working grant intact and suppresses provider errors", async (t) => {
  const { login, loginCounts, run, store } = await fixture(t);
  await run({ bootstrap: true });
  const before = readFileSync(store);
  for (const mode of ["deny", "duplicate", "reject", "missing"]) {
    await login(mode);
    assert.ok(before.equals(readFileSync(store)));
  }
  assert.deepEqual(loginCounts(), [4, 2]);
  await run();
});

test("discovery registers once, then PKCE login and rotated refresh reuse the encrypted profile", async (t) => {
  const { login, run, counts, discovery, store } = await fixture(t);
  await login("allow", "challenge");
  assert.equal(statSync(store + ".client").mode & 0o777, 0o600);
  await run();
  await run({ raw: false });
  assert.deepEqual(discovery(), {
    probes: 1,
    registrations: 1,
    metadataPaths: [
      "/metadata",
      "/.well-known/oauth-authorization-server/tenant",
    ],
  });
  await run({ crash: "lost-response" });
  await login("allow", "challenge");
  await run({ includeToken: true });
  assert.equal(discovery().registrations, 1);
  assert.deepEqual(counts(), [4, 3]);
});

test("well-known resource and OIDC fallbacks support a pre-registered public client", async (t) => {
  const { login, run, discovery } = await fixture(t);
  await login("allow", "fallback");
  await run();
  assert.deepEqual(discovery(), {
    registrations: 0,
    probes: 1,
    metadataPaths: [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-authorization-server/tenant",
      "/.well-known/openid-configuration/tenant",
    ],
  });
});

test("untrusted metadata and failed public registration stop before login and hide responses", async (t) => {
  const { login, loginCounts, discovery, counts } = await fixture(t);
  for (const mode of [
    "resource",
    "issuer",
    "plain",
    "untrusted",
    "rejected",
    "confidential",
  ])
    await login("fail", mode);
  assert.equal(discovery().registrations, 2);
  assert.deepEqual(loginCounts(), [0, 0]);
  assert.deepEqual(counts(), [0, 0]);
});

test("a separate authorization origin requires an issuer pin and refresh uses that origin", async (t) => {
  const { login, run, counts, discovery } = await fixture(t);
  await login("fail", "unpinned");
  assert.equal(discovery().registrations, 0);
  await login("allow", "pinned");
  await run();
  assert.deepEqual(counts(), [1, 1]);
});

test("denied consent reuses registration and a damaged client profile blocks refresh", async (t) => {
  const { login, run, counts, discovery, store } = await fixture(t);
  await login("deny", "challenge");
  await login("allow", "challenge");
  assert.equal(discovery().registrations, 1);
  const profile = readFileSync(store + ".client");
  profile[12] ^= 1;
  writeFileSync(store + ".client", profile);
  await run({ status: 1 });
  assert.deepEqual(counts(), [0, 0]);
});

test("initial access token requires a pinned issuer and goes only to registration", async (t) => {
  const { login, run, discovery } = await fixture(t);
  await login("fail", "missing-pin");
  assert.equal(discovery().probes, 0);
  await login("allow", "authenticated");
  await run();
  assert.equal(discovery().registrations, 1);
});

test("busy registered callback preserves pending grant until the original port is free", async (t) => {
  const { login, run, store, callbackPort, loginCounts, discovery, counts } =
    await fixture(t);
  await login("allow", "challenge");
  await run({ crash: "lost-response" });
  const pending = readFileSync(store + ".pending");
  const profile = readFileSync(store + ".client");
  const occupied = createServer();
  occupied.listen(callbackPort(), "127.0.0.1");
  await once(occupied, "listening");
  try {
    await login("fail", "challenge");
    assert.deepEqual(loginCounts(), [1, 1]);
    assert.ok(pending.equals(readFileSync(store + ".pending")));
    assert.ok(profile.equals(readFileSync(store + ".client")));
  } finally {
    await new Promise((resolve) => occupied.close(resolve));
  }
  await login("allow", "challenge");
  await run();
  assert.equal(discovery().registrations, 1);
  assert.deepEqual(loginCounts(), [2, 2]);
  assert.deepEqual(counts(), [2, 1]);
});
