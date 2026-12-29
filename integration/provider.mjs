// Real provider and Chromium, disposable development credentials, loopback only.
import { createServer } from "node:http";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  readdirSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fork } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const useKeycloak = process.argv.includes("--keycloak");
let kc, stream, clientId;
const grantErrors = [];
let posts = 0,
  resumes = 0;
const executedIds = [];
const items = [];
const codeClients = [];
const loginSecrets = new Set();
const cli = resolve("dist/cli.js");
const dir = mkdtempSync(resolve("integration/.run-"));
const random = () => randomBytes(32).toString("base64url");
const password = random(),
  storeKey = randomBytes(32).toString("base64");
const vaultKey = randomBytes(32).toString("base64");
const secrets = new Set([password, storeKey, vaultKey]);
const output = [];
const providerLogs = [];
const original = [process.stdout.write, process.stderr.write];
for (const stream of [process.stdout, process.stderr])
  stream.write = (chunk) => {
    providerLogs.push(String(chunk));
    return true;
  };
const steps = [];
let validRegistration = true;
const observed = new Set();
function capture(name, value) {
  if (typeof value === "string" && value.length) {
    observed.add(name);
    secrets.add(value);
  }
}
let stage = "startup",
  browser,
  provider;
const issuerServer = createServer();
const resourceServer = createServer();
const refreshes = [],
  tokens = [];
let calls = 0,
  registrations = 0,
  discoveries = 0,
  redemptions = 0;
function check(value) {
  if (!value) throw Error();
}
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port;
}
let delayedCallback, abandoned;
const helperCrashes = ["helper", "between", "before-delete", "after-delete"];
const crashModes = ["exchange", "outage", ...helperCrashes];
const recovered = [],
  unavailable = [];
const cleanup = join(dir, "grant.enc.cleanup");
const children = new Set();
function run(args, input = "", expected = 0, stdout = [], interruption) {
  return new Promise((resolve) => {
    const env = { PATH: dir, STORE_KEY: storeKey };
    if (args.includes("--vault-key-env")) env.VAULT_KEY = vaultKey;
    if (interruption?.rotation) env.TEST_ROTATION = interruption.rotation;
    if (kc && args.includes("--registration-token-env"))
      env.REGISTRATION_TOKEN = kc.token;
    if (crashModes.includes(interruption))
      env.TEST_PAUSE_EXCHANGE = interruption;
    if (interruption === "callback") env.TEST_HOLD_CALLBACK = "1";
    const child = fork(cli, args, {
      cwd: dir,
      env,
      silent: true,
      timeout: 30000,
      killSignal: "SIGKILL",
      execArgv: kc
        ? ["--import", new URL("./observe-keycloak.mjs", import.meta.url).href]
        : [],
    });
    let interrupted = false;
    if (kc)
      child.on("message", (msg) => {
        if (
          msg.route === "lost-rotation" &&
          interruption?.rotation === "lost"
        ) {
          interrupted = child.kill("SIGKILL");
          return;
        }
        if (msg.route === "callback") {
          delayedCallback = new URL(msg.url);
          interrupted = child.kill("SIGKILL");
          return;
        }
        steps.push(
          msg.route + "=" + msg.status + (msg.error ? " " + msg.error : ""),
        );

        if (msg.route === "unavailable") unavailable.push(msg.hint);
        if (msg.route === "revoke") recovered.push(msg);
        if (msg.route === "registration") {
          steps.push(msg.hasAuth ? "authenticated" : "anonymous");
          registrations++;
          validRegistration =
            msg.hasAuth && msg.method && msg.redirect && msg.status === 201;
        }
        if (msg.route === "discovery" && msg.status === 200) discoveries++;
        if (msg.grant === "authorization_code") {
          redemptions++;
          if (crashModes.includes(interruption) && msg.status === 200) {
            abandoned = msg;
            kc.active(msg.access_token)
              .then(async (active) => {
                if (interruption === "outage") await kc.pause();
                abandoned.wasActive = active;
                interrupted = child.kill("SIGKILL");
              })
              .catch(() => child.kill("SIGKILL"));
          }
          codeClients.push(msg.clientId);
          for (const field of [
            "code_verifier",
            "access_token",
            "refresh_token",
            "id_token",
          ])
            if (msg[field] && !secrets.has(msg[field])) loginSecrets.add(field);
        }
        if (msg.grant === "refresh_token") {
          clientId = msg.clientId;
          refreshes.push(msg.previous);
          if (msg.error) grantErrors.push(msg.error);
        }
        if (msg.refresh_token) tokens.push(msg.refresh_token);
        for (const name of [
          "access_token",
          "refresh_token",
          "id_token",
          "code",
          "code_verifier",
          "registration_access_token",
          "client_secret",
        ])
          capture(name, msg[name]);
      });
    const stderr = [];
    child.stdout.on("data", (data) => {
      stdout.push(data);
      // Leave stdin open to prevent normal finalization before the kill.
      if (
        interruption?.stopAfter &&
        !interrupted &&
        Buffer.concat(stdout)
          .toString()
          .endsWith(interruption.stopAfter + "\n")
      )
        interrupted = child.kill("SIGKILL");
    });
    child.stderr.on("data", (data) => stderr.push(data));
    child.on("close", (code, signal) => {
      children.delete(child);
      const log = Buffer.concat(stderr);
      if (interruption?.rotation === "staged")
        interrupted =
          !child.killed &&
          existsSync(join(dir, "grant.enc.next")) &&
          existsSync(join(dir, "grant.enc.pending"));
      output.push(Buffer.concat(stdout), log);
      if (
        interruption === "offline" &&
        !log.includes("Cannot finish OAuth cleanup")
      )
        return resolve(false);
      if (interruption === "cancel" && !log.includes("authorization declined"))
        return resolve(false);
      resolve(
        expected === "SIGKILL"
          ? interrupted && signal === "SIGKILL"
          : (signal ?? code) === expected,
      );
    });
    children.add(child);
    child.stdin.on("error", () => {});
    if (interruption?.stopAfter) child.stdin.write(input);
    else child.stdin.end(input);
  });
}
function scan() {
  for (const f of readdirSync(dir)) {
    if (f.endsWith(".json") || f.endsWith(".vault") || f.startsWith("grant"))
      output.push(readFileSync(join(dir, f)));
  }
  for (const field of [
    "code",
    "code_verifier",
    "state",
    "code_challenge",
    "access_token",
    "refresh_token",
    "registration_access_token",
    "session_cookie",
    ...(useKeycloak ? ["id_token"] : []),
  ]) {
    if (!observed.has(field)) {
      stage = "missing credential coverage for " + field;
      throw Error();
    }
  }
  output.push(providerLogs.join(""));
  for (const secret of secrets) {
    for (const value of [
      secret,
      encodeURIComponent(secret),
      new URLSearchParams({ v: secret }).toString().slice(2),
    ]) {
      for (const text of [...output, ...providerLogs])
        check(!text.includes(value));
    }
  }
}
try {
  let issuer;
  const resource = (await listen(resourceServer)) + "/mcp";
  if (useKeycloak) {
    stage = "Podman startup";
    const { keycloak } = await import("./keycloak.mjs");
    kc = await keycloak(
      resource,
      password,
      secrets,
      providerLogs,
      (name) => (stage = name),
    );
    issuer = kc.issuer;
  } else {
    const { Provider } = await import("oidc-provider");
    issuer = await listen(issuerServer);
    provider = new Provider(issuer, {
      scopes: ["openid", "offline_access", "inventory:read"],
      cookies: {
        keys: [random()],
        short: { secure: false },
        long: { secure: false },
      },
      features: {
        registration: { enabled: true },
        resourceIndicators: {
          enabled: true,
          getResourceServerInfo: async (_ctx, indicator) => {
            check(indicator === resource);
            return {
              scope: "inventory:read",
              audience: resource,
              accessTokenFormat: "opaque",
            };
          },
        },
      },
      rotateRefreshToken: () => true,
      pkce: { required: () => true },
    });
    provider.use(async (ctx, next) => {
      await next();
      const body = ctx.body ?? {};
      for (const cookie of ctx.res.getHeader("set-cookie") ?? []) {
        const pair = cookie.split(";")[0];
        if (pair.startsWith("_session="))
          capture("session_cookie", pair.slice(9));
      }
      const route = ctx.oidc?.route;
      if (route === "discovery") discoveries++;
      if (ctx.path === "/reg" && ctx.method === "POST") registrations++;
      if (ctx.path === "/token") {
        const params = ctx.oidc.params;
        if (params.grant_type === "authorization_code") redemptions++;
        if (params.grant_type === "refresh_token")
          refreshes.push(params.refresh_token);
        for (const name of ["code", "code_verifier", "refresh_token"])
          capture(name, params[name]);
        if (body.refresh_token) tokens.push(body.refresh_token);
      }
      for (const name of [
        "access_token",
        "id_token",
        "refresh_token",
        "registration_access_token",
        "client_secret",
      ])
        capture(name, body[name]);
      if (ctx.path === "/auth")
        for (const name of ["state", "code_challenge"])
          capture(name, ctx.query[name]);
      const type = [
        "/token",
        "/reg",
        "/auth",
        "/.well-known/oauth-authorization-server",
      ].includes(ctx.path)
        ? ctx.path
        : "interaction";
      steps.push(type + "=" + ctx.status);
    });
    issuerServer.on("request", provider.callback());
  }
  resourceServer.on("request", async (req, res) => {
    if (req.url === "/mcp" && req.method === "POST") posts++;
    if (req.headers["last-event-id"]) resumes++;
    if (stream) {
      try {
        await stream.handle(req, res);
      } catch {
        stream.failed = true;
        res.destroy();
      }
      return;
    }
    if (req.url === "/mcp" && req.method === "GET") {
      res
        .writeHead(401, {
          "WWW-Authenticate":
            'Bearer resource_metadata="' + resource + '/metadata"',
        })
        .end();
      return;
    }
    if (req.url === "/mcp/metadata") {
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ resource, authorization_servers: [issuer] }));
      return;
    }
    if (req.url !== "/mcp" || req.method !== "POST")
      return res.writeHead(404).end();
    const value = req.headers.authorization?.slice(7);
    const token = !kc && value && (await provider.AccessToken.find(value));
    const accepted = kc
      ? await kc.accepts(value)
      : token && token.aud === resource && token.scopes.has("inventory:read");
    if (!accepted) return res.writeHead(401).end();
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, params } = JSON.parse(body);
    items.push(params.arguments.item);
    executedIds.push(id);
    calls++;
    res.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: "8" }] },
      }),
    );
  });
  stage = "Chromium startup";
  browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    args: ["--disable-background-networking", "--disable-component-update"],
  });
  const opener = join(dir, process.platform === "darwin" ? "open" : "xdg-open");
  writeFileSync(
    opener,
    '#!/bin/sh\nprintf "%s" "$1" > launch.tmp && /bin/mv launch.tmp launch\n',
    {
      mode: 0o700,
    },
  );
  const flags = [
    "--http",
    resource,
    "--actor",
    "local",
    "--scope",
    "read",
    "--refresh-store",
    "grant.enc",
    "--store-key-env",
    "STORE_KEY",
  ];
  async function verifyRevoked() {
    check(
      !readdirSync(dir).some((name) => name.startsWith("grant.enc.cleanup")),
    );
    stage = "abandoned access revoked before expiry";
    check(
      !(await kc.active(abandoned.access_token)) &&
        (await kc.accepts(abandoned.access_token)),
    );
    stage = "abandoned refresh rejected by Keycloak";
    const probe = await fetch(kc.issuer + "/protocol/openid-connect/token", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      body: new URLSearchParams({
        client_id: abandoned.clientId,
        grant_type: "refresh_token",
        refresh_token: abandoned.refresh_token,
      }),
    });
    check(
      probe.status === 400 && (await probe.json()).error === "invalid_grant",
    );
  }

  async function browserLogin(mode = "initial") {
    const recovering = existsSync(cleanup);
    const staleLockOnly = !recovering && existsSync(cleanup + ".lock");
    const failedRevocations = unavailable.length;
    const again = mode !== "initial";
    const cancelled = mode === "cancel";
    const killed = mode === "callback" || crashModes.includes(mode);
    let denied = false;
    // Fresh context forces another interactive sign-in without SSO cookies.
    loginSecrets.clear();
    const previous = new Set(secrets);
    const loginFields = new Set();
    function observe(field, value) {
      if (value && !previous.has(value)) loginFields.add(field);
      capture(field, value);
    }
    const page = await browser.newPage();
    await page.route("**/*", (route) =>
      new URL(route.request().url()).hostname === "127.0.0.1"
        ? route.continue()
        : route.abort(),
    );
    page.on("console", (message) => output.push(message.text()));
    if (kc)
      page.on("request", (req) => {
        const url = new URL(req.url());
        const query = url.searchParams;
        if (
          url.pathname === "/callback" &&
          query.get("error") === "access_denied"
        )
          denied = true;
        for (const field of ["state", "code_challenge", "code"])
          observe(field, query.get(field));
      });
    page.setDefaultTimeout(8000);
    stage = again ? "reauthorization discovery" : "discovery and registration";
    const login = run(
      [
        "login",
        ...flags,
        "--issuer",
        issuer,
        ...(again ? [] : ["--register"]),
        ...(kc && !again
          ? [
              "--registration-token-env",
              "REGISTRATION_TOKEN",
              "--registration-scope",
              "inventory:read offline_access",
            ]
          : []),
        "--oauth-scope",
        "openid offline_access inventory:read",
      ],
      "",
      cancelled ? 1 : killed ? "SIGKILL" : 0,
      [],
      mode,
    );
    for (
      let i = 0;
      i < 200 && !existsSync(join(dir, "launch")) && children.size;
      i++
    )
      await delay(30);
    const launch = readFileSync(join(dir, "launch"), "utf8");
    if (recovering) {
      stage = mode + " / retry both revocations before browser authorization";
      check(recovered.length === 2);
      for (const [i, hint] of ["access_token", "refresh_token"].entries()) {
        const msg = recovered[i];
        check(
          msg.status === 200 &&
            msg.clientId === abandoned.clientId &&
            msg.hint === hint &&
            msg.token === abandoned[hint],
        );
      }
      recovered.length = 0;
      await verifyRevoked();
    } else if (staleLockOnly) {
      stage = "reclaim stale cleanup lock without repeating revocation";
      check(recovered.length === 0 && unavailable.length === failedRevocations);
      await verifyRevoked();
    }
    secrets.add(launch);
    rmSync(join(dir, "launch"));
    stage = mode + " / browser launch";
    check(launch.startsWith("http://127.0.0.1:"));
    const landing = await page.goto(launch, { waitUntil: "domcontentloaded" });
    stage = mode + " / sign in HTTP " + landing?.status();
    if (kc && !landing?.ok()) {
      if (await page.getByText(/invalid parameter.*redirect_uri/i).count())
        stage = "Keycloak rejected callback URI";
      throw Error();
    }
    await page
      .locator(kc ? "#username" : "input[name=login]")
      .waitFor({ state: "visible" });
    if (delayedCallback) {
      stage = "reject delayed callback";
      check(delayedCallback.origin === new URL(launch).origin);
      const stale = await fetch(delayedCallback, { redirect: "error" });
      check(stale.status === 400 && (await stale.text()) === "Invalid state.");
      delayedCallback = undefined;
    }
    if (kc)
      for (const cookie of await page.context().cookies()) {
        if (cookie.name === "AUTH_SESSION_ID")
          observe("session_cookie", cookie.value);
      }
    stage = mode + " / submit credentials";
    await page
      .locator(kc ? "#username" : "input[name=login]")
      .fill("disposable");
    await page.locator("input[name=password]").fill(password);
    if (kc) {
      await page.locator("#kc-login").click();
      stage = "Keycloak consent";
      for (const cookie of await page.context().cookies()) {
        if (
          ["KEYCLOAK_SESSION", "KEYCLOAK_IDENTITY", "AUTH_SESSION_ID"].includes(
            cookie.name,
          )
        )
          observe("session_cookie", cookie.value);
      }
      const consent = page
        .locator("#kc-accept, input[name=accept], button[name=accept]")
        .first();
      await Promise.race([
        page.waitForURL((u) => u.pathname === "/callback"),
        consent.waitFor({ state: "visible" }),
      ]);
      if (again) {
        stage = mode + " / consent";
        check(await consent.isVisible());
        if (cancelled)
          await page
            .locator("input[name=cancel],button[name=cancel],#kc-cancel")
            .first()
            .click();
        else await consent.click();
      } else if (await consent.isVisible()) await consent.click();
    } else {
      await page.locator("button[type=submit]").click();
      stage = "consent";
      await page.locator("input[value=consent]").waitFor({ state: "attached" });
      await page.locator("button[type=submit]").click();
    }
    stage = mode + " / authorization code exchange";
    check(await login);
    stage = mode + " / callback";
    await page.close();
    if (cancelled || mode === "callback") {
      check(
        cancelled
          ? denied && !loginFields.has("code")
          : !!delayedCallback && loginFields.has("code"),
      );
      for (const name of ["state", "code_challenge", "session_cookie"]) {
        stage = mode + " / capture " + name;
        check(loginFields.has(name));
      }
      return;
    }
    if (kc)
      for (const field of [
        "code_verifier",
        "access_token",
        "refresh_token",
        "id_token",
      ]) {
        check(loginSecrets.has(field));
      }
    if (kc)
      for (const field of ["session_cookie", "state", "code_challenge", "code"])
        check(loginFields.has(field));
  }
  await browserLogin();
  check(
    validRegistration &&
      registrations === 1 &&
      discoveries === 1 &&
      redemptions === 1 &&
      tokens.length === 1,
  );
  check(await run(["keygen", "--key", "sign.pem", "--public", "pub.pem"]));
  async function freshCall(id) {
    stage = "refresh and authenticated call " + id;
    const file = "receipt" + id + ".json";
    const item = id === 6 ? "coffee" : "tea";
    check(
      await run(
        [
          "wrap",
          ...flags,
          "--key",
          "sign.pem",
          "--out",
          file,
          ...(id === 2 ? ["--raw"] : []),
        ],
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "stock", arguments: { item } },
        }) + "\n",
      ),
    );
    check(
      await run([
        "verify",
        file,
        "--public",
        "pub.pem",
        "--require-success",
        "--allow",
        "stock",
      ]),
    );
    const receipt = JSON.parse(readFileSync(join(dir, file)));
    check(
      receipt.raw === (id === 2) &&
        receipt.events.length === 1 &&
        receipt.events[0].id === id &&
        items.at(-1) === item,
    );
  }
  for (const id of [1, 2]) await freshCall(id);
  stage = "rotation checks";
  check(
    calls === 2 &&
      refreshes.length === 2 &&
      registrations === 1 &&
      discoveries === 1 &&
      tokens.length === 3 &&
      new Set(tokens).size === 3,
  );
  check(refreshes.every((v, i) => v === tokens[i]));
  if (kc) {
    const { interruptedCall } = await import("./keycloak-sse.mjs");
    for (const mode of ["expiry", "access revocation", "grant revocation"]) {
      stream = interruptedCall({
        mode,
        kc,
        clientId,
        dir,
        flags,
        run,
        tokens,
        refreshes,
        grantErrors,
        executedIds,
        step: (name) => (stage = mode + " / " + name),
      });
      await stream.exercise();
      stream = undefined;
    }
    check(
      tokens.length === 8 &&
        new Set(tokens).size === 8 &&
        refreshes.every((v, i) => v === tokens[i]),
    );
    stage = "reauthorization after revocation";
    const interrupted = join(dir, "stream-5.json");
    const originalReceipt = readFileSync(interrupted);
    const profile = readFileSync(join(dir, "grant.enc.client"));
    const cursors = resumes;
    const previousClient = clientId;
    const pending = readFileSync(join(dir, "grant.enc.pending"));
    await kc.requireConsent(clientId);
    const initialTokens = tokens.length;
    let exchanged = 1;
    for (const mode of ["cancel", "callback", ...crashModes]) {
      await browserLogin(mode);
      if (crashModes.includes(mode)) {
        exchanged++;
        stage = mode + " / abandoned access token initially active";
        check(abandoned.wasActive);
        stage = mode + " / wait for orphan cleanup";
        const lock = cleanup + ".lock";
        if (helperCrashes.includes(mode)) {
          // A killed worker leaves its PID marker behind. Wait until it is dead.
          const [owner] = readdirSync(lock);
          const pid = Number(owner.split("-")[0]);
          check(Number.isSafeInteger(pid) && pid > 0);
          let dead = false;
          for (let i = 0; i < 100; i++) {
            try {
              process.kill(pid, 0);
            } catch (error) {
              dead = error.code === "ESRCH";
              break;
            }
            await delay(50);
          }
          check(dead);
          if (mode !== "helper") {
            stage = mode + " / access inactive before expiry";
            check(
              !(await kc.active(abandoned.access_token)) &&
                (await kc.accepts(abandoned.access_token)),
            );
            stage = mode + " / refresh state before recovery";
            const active = await kc.active(
              abandoned.refresh_token,
              "refresh_token",
            );
            if (mode === "between") check(active);
            else {
              check(!active && existsSync(join(dir, mode)));
              check(existsSync(cleanup) === (mode === "before-delete"));
              check(
                existsSync(join(lock, owner)) && !existsSync(cleanup + ".next"),
              );
            }
          } else check(await kc.active(abandoned.access_token));
        } else {
          for (let i = 0; i < 320 && existsSync(lock); i++) await delay(50);
          check(!existsSync(lock));
        }
        if (mode === "exchange") await verifyRevoked();
        else if (mode !== "after-delete") {
          stage = mode + " / retain encrypted cleanup";
          const saved = readFileSync(cleanup);
          output.push(saved);
        }
      }
      stage = mode + " / preserve pending grant";
      check(pending.equals(readFileSync(join(dir, "grant.enc.pending"))));
      check(profile.equals(readFileSync(join(dir, "grant.enc.client"))));
      check(
        !existsSync(join(dir, "grant.enc")) &&
          !existsSync(join(dir, "grant.enc.next")),
      );
      check(originalReceipt.equals(readFileSync(interrupted)));
      check(
        posts === 5 &&
          resumes === cursors &&
          refreshes.length === 8 &&
          registrations === 1,
      );
      check(redemptions === exchanged);
      check(existsSync(join(dir, "grant.enc.lock")) === (mode !== "cancel"));
      check(
        existsSync(join(dir, "grant.enc.client.lock")) === (mode !== "cancel"),
      );
      const retained = existsSync(cleanup) ? readFileSync(cleanup) : undefined;
      // A fresh process must fail closed even when it receives the old input.
      const file = "blocked-" + mode + ".json";
      const input =
        JSON.stringify({
          jsonrpc: "2.0",
          method: "tools/call",
          id: 5,
          params: { name: "stock", arguments: { item: "tea" } },
        }) + "\n";
      check(
        await run(
          ["wrap", ...flags, "--key", "sign.pem", "--out", file],
          input,
          1,
        ),
      );
      check(
        !existsSync(join(dir, file)) &&
          posts === 5 &&
          resumes === cursors &&
          refreshes.length === 8,
      );
      check(
        !existsSync(join(dir, "grant.enc.lock")) &&
          !existsSync(join(dir, "grant.enc.client.lock")),
      );
      check(pending.equals(readFileSync(join(dir, "grant.enc.pending"))));
      if (retained) check(retained.equals(readFileSync(cleanup)));
      if (mode === "after-delete") {
        stage = "blocked wrap preserves only the stale cleanup lock";
        check(
          existsSync(cleanup + ".lock") &&
            !existsSync(cleanup) &&
            !existsSync(cleanup + ".next"),
        );
      }
      if (mode === "outage") {
        stage = "retry while Keycloak is paused";
        // Explicit endpoints let the retry reach revocation even though
        // discovery is also offline. wrap has reclaimed the dead CLI lock.
        const base = kc.issuer + "/protocol/openid-connect/";
        const saved = readFileSync(cleanup);
        check(
          await run(
            [
              "login",
              ...flags,
              "--client-id",
              previousClient,
              "--authorize-url",
              base + "auth",
              "--token-url",
              base + "token",
              "--revocation-url",
              base + "revoke",
            ],
            "",
            1,
            [],
            "offline",
          ),
        );
        check(unavailable.join(",") === "access_token,refresh_token");
        check(
          !existsSync(join(dir, "launch")) &&
            saved.equals(readFileSync(cleanup)) &&
            !existsSync(cleanup + ".lock"),
        );
        check(
          pending.equals(readFileSync(join(dir, "grant.enc.pending"))) &&
            originalReceipt.equals(readFileSync(interrupted)),
        );
        check(
          posts === 5 &&
            resumes === cursors &&
            refreshes.length === 8 &&
            redemptions === exchanged,
        );
        await kc.resume();
      }
    }
    const expectedTokens = initialTokens + crashModes.length + 1;
    await browserLogin("retry");
    check(recovered.length === 0);
    stage = "check replacement grant";
    check(!delayedCallback);
    check(
      registrations === 1 &&
        discoveries === 4 + crashModes.length &&
        redemptions === exchanged + 1 &&
        codeClients.every((id) => id === previousClient) &&
        tokens.length === expectedTokens &&
        refreshes.length === 8,
    );
    check(
      profile.equals(readFileSync(join(dir, "grant.enc.client"))) &&
        !existsSync(join(dir, "grant.enc.pending")),
    );
    check(posts === 5 && resumes === cursors);
    await freshCall(6);
    stage = "check no replay";
    check(
      posts === 6 &&
        executedIds.join(",") === "1,2,3,4,5,6" &&
        resumes === cursors,
    );
    check(
      clientId === previousClient &&
        refreshes.length === 9 &&
        refreshes.at(-1) === tokens[expectedTokens - 1] &&
        tokens.length === expectedTokens + 1 &&
        new Set(tokens).size === tokens.length &&
        grantErrors.length === 1,
    );
    check(readFileSync(interrupted).equals(originalReceipt));
    check(await run(["verify", "stream-5.json", "--public", "pub.pem"]));
    check(
      await run(
        ["verify", "stream-5.json", "--public", "pub.pem", "--require-success"],
        "",
        1,
      ),
    );
    // Use the freshly reauthorized client. An uncertain rotation must go
    // last because further tool traffic would require another browser login.
    const privateNote = random();
    secrets.add(privateNote);
    const crashTokens = tokens.length;
    const crashRefreshes = refreshes.length;
    for (const [id, mode] of [
      [7, "staged"],
      [8, "resuming"],
      [9, "received"],
      [10, "lost"],
    ]) {
      stream = interruptedCall({
        mode,
        id,
        kc,
        clientId,
        dir,
        flags,
        run,
        tokens,
        refreshes,
        grantErrors,
        executedIds,
        privateNote,
        output,
        step: (name) => (stage = mode + " / " + name),
      });
      await stream.exercise();
      stream = undefined;
    }
    stage = "no replay after disclosure recovery";
    check(
      posts === 10 &&
        resumes === cursors + 6 &&
        executedIds.join(",") === "1,2,3,4,5,6,7,8,9,10",
    );
    check(
      tokens.length === crashTokens + 8 &&
        refreshes.length === crashRefreshes + 8 &&
        new Set(tokens).size === tokens.length &&
        grantErrors.length === 1 &&
        refreshes
          .slice(crashRefreshes)
          .every((v, i) => v === tokens[crashTokens - 1 + i]),
    );
    stage = "container log capture";
    const close = kc.close;
    kc = undefined;
    await close();
  }
  await browser.close();
  browser = undefined;
  stage = "credential scan";
  scan();
  stage = "passed";
} catch {
  process.exitCode = 1;
} finally {
  for (const child of children) child.kill("SIGKILL");
  await browser?.close();
  if (kc) await kc.close();
  for (const server of [issuerServer, resourceServer]) {
    server.close();
    server.closeAllConnections();
  }
  rmSync(dir, { force: true, recursive: true });
  [process.stdout.write, process.stderr.write] = original;
  if (stage === "passed" && useKeycloak)
    console.log(
      "PASS: checkpoint disclosure after staged and lost Keycloak rotations, partial and completed SSE resumes, no duplicate calls or receipt events",
    );
  if (stage === "passed" && useKeycloak)
    console.log(
      "PASS: Keycloak SSE expiry, access revocation and grant revocation, one POST and one event each, consent denied, helper SIGKILL before and between revocations and on both sides of cleanup deletion, Podman pause recovery, abandoned access and refresh tokens revoked, stale callback rejected, reauthorized without replay",
    );
  if (stage === "passed")
    console.log(
      "PASS: discovery, registration, Chromium login, PKCE, two rotated refreshes, two verified calls, credential scan",
    );
  else console.error("Failed at", stage, steps.join(" "));
}
