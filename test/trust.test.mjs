import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  statSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes, createPrivateKey, sign } from "node:crypto";
import { summary } from "../dist/verifier.mjs";
const cli = resolve("dist/cli.js");
const actor = ["--actor", "pantry", "--scope", "inventory:read"];
const pub = ["--public", "writer.pub"];
const trust = [...pub, "--authority", "authority.pub"];
const identity = ["--identity", "cert.json", "--authority", "authority.pub"];
const vault = ["--vault", "private.bin", "--vault-key-env", "VAULT_KEY"];
const server = resolve("demo/server.mjs");
const receipt = "files/session.json";
const message =
  JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "stock",
      arguments: {
        item: "tea",
        "hidden/key": { note: "sensitive value" },
        list: [3, 4],
      },
    },
  }) + "\n";
function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), "trust-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = (n) => join(cwd, n);
  mkdirSync(path("files"));
  const env = { ...process.env, VAULT_KEY: randomBytes(32).toString("base64") };
  const read = (n) => JSON.parse(readFileSync(path(n), "utf8"));
  const save = (n, v) => writeFileSync(path(n), JSON.stringify(v));
  const logs = [];
  function run(args, expected = 0, input = "", program = cli) {
    const result = spawnSync(process.execPath, [program, ...args], {
      cwd,
      env,
      input,
      encoding: "utf8",
      timeout: 6000,
    });
    assert.equal(result.status, expected, args[0] + " " + result.stderr);
    logs.push(result.stderr);
    if (args[0] !== "wrap") logs.push(result.stdout);
    return result.stdout;
  }
  for (const name of ["writer", "authority", "witness"])
    run(["keygen", "--key", name + ".key", "--public", name + ".pub"]);
  run([
    "certify",
    "--key",
    "authority.key",
    ...pub,
    ...actor,
    "--out",
    "cert.json",
  ]);
  const wrap = [
    "wrap",
    "--key",
    "writer.key",
    "--out",
    receipt,
    ...actor,
    ...identity,
  ];
  return { cwd, env, path, read, save, run, wrap, logs };
}

test("a copied verifier checks a certified disclosure without project files, secrets or network", (t) => {
  const { run, path, read, save, wrap, env, logs } = setup(t);
  run([...wrap, ...vault, "--", process.execPath, server], 0, message);
  const r = read(receipt);
  assert.equal(r.selective, true);
  assert.equal(r.raw, false);
  assert.equal(statSync(path("private.bin")).mode & 0o077, 0);
  const present = ["disclose", receipt, ...trust, ...vault];
  run([
    ...present,
    "--field",
    "/0/arguments/item",
    "--field",
    "/0/output/content/0/text",
    "--out",
    "show.json",
  ]);
  run([
    "verify",
    "show.json",
    ...trust,
    "--require-field",
    "/0/output/content/0/text",
  ]);
  run(
    ["verify", "show.json", ...trust, "--require-field", "/0/arguments/list/0"],
    1,
  );
  run(["verify", receipt, ...trust, "--require-field", "/0/arguments/item"], 1);
  const doc = read("show.json");
  assert.deepEqual(
    doc.fields.map((f) => f.value),
    ["tea", "8"],
  );
  assert.ok(!JSON.stringify(r).includes("tea"));
  assert.ok(!JSON.stringify(doc).includes("hidden/key"));
  for (const data of [
    readFileSync(path("private.bin")),
    JSON.stringify(doc),
    ...logs,
  ])
    for (const secret of ["sensitive value", env.VAULT_KEY])
      assert.ok(!data.includes(secret));
  const clean = path("independent");
  mkdirSync(clean);
  copyFileSync(resolve("dist/verifier.mjs"), join(clean, "verify.mjs"));
  for (const n of ["authority.pub", "writer.pub", "show.json"])
    copyFileSync(path(n), join(clean, n));
  const standalone = spawnSync(
    process.execPath,
    ["verify.mjs", "show.json", ...trust, ...actor, "--require-success"],
    { cwd: clean, env: {}, encoding: "utf8", timeout: 5000 },
  );
  assert.equal(standalone.status, 0, standalone.stderr);
  assert.match(standalone.stdout, /2 disclosures/);
  for (const alter of [
    (f) => (f.value = "coffee"),
    (f) => (f.path = "/0/arguments/other"),
    (f) => (f.salt = "wrong"),
  ]) {
    const bad = structuredClone(doc);
    alter(bad.fields[0]);
    save("bad.json", bad);
    run(["verify", "bad.json", ...trust], 1);
  }
  run([
    ...present,
    "--field",
    "/0/arguments/hidden~1key/note",
    "--out",
    "escaped.json",
  ]);
  run(["verify", "escaped.json", ...trust]);
  for (const field of ["/0/arguments", "/1/arguments/item"])
    run([...present, "--field", field, "--out", "missing"], 1);
  env.VAULT_KEY = randomBytes(32).toString("base64");
  run([...present, "--field", "/0/arguments/item", "--out", "missing"], 1);
  assert.ok(!existsSync(path("missing")));
});

test("identity is pinned to authority, signer, actor and exact scope including checkpoints", async (t) => {
  const { cwd, run, wrap, path, read, save, env } = setup(t);
  for (const [name, bad] of [
    ["pantry", "other"],
    ["inventory:read", "write"],
    ["writer.key", "witness.key"],
    ["authority.pub", "witness.pub"],
  ]) {
    run(
      [
        ...wrap.map((a) => (a === name ? bad : a)),
        "--",
        process.execPath,
        server,
      ],
      1,
      message,
    );
    assert.ok(!existsSync(path(receipt)));
  }
  const child = spawn(
    process.execPath,
    [cli, ...wrap, ...vault, "--", process.execPath, server],
    {
      cwd,
      env,
      timeout: 8000,
    },
  );
  const closed = once(child, "close");
  const first = once(child.stdout, "data");
  child.stdin.write(message);
  await first;
  child.kill("SIGKILL");
  assert.deepEqual(await closed, [null, "SIGKILL"]);
  assert.equal(read(receipt).exitCode, -1);
  assert.ok(read(receipt).selective);
  run([
    "disclose",
    receipt,
    ...trust,
    ...vault,
    "--field",
    "/0/output/content/0/text",
    "--out",
    "result.json",
  ]);
  assert.equal(read("result.json").fields[0].value, "8");
  run([
    "verify",
    "result.json",
    ...trust,
    ...actor,
    "--require-field",
    "/0/output/content/0/text",
  ]);
  run(["verify", "result.json", ...trust, "--require-success"], 1);
  assert.match(run(["verify", receipt, ...trust, ...actor]), /certified actor/);
  for (const opts of [
    pub,
    [...trust, "--actor", "other"],
    [...pub, "--authority", "witness.pub"],
    [...trust, "--require-success"],
  ])
    run(["verify", receipt, ...opts], 1);
  const r = read(receipt);
  delete r.identity;
  save("stripped.json", r);
  run(["verify", "stripped.json", ...trust], 1);
  run(
    [
      "wrap",
      "--key",
      "writer.key",
      "--out",
      "plain.json",
      ...actor,
      "--",
      process.execPath,
      server,
    ],
    0,
    message,
  );
  run(["verify", "plain.json", ...trust], 1);
  copyFileSync(resolve("dist/verifier.mjs"), path("standalone.mjs"));
  run(["plain.json", ...pub], 0, "", "standalone.mjs");
});

test("witness remembers a session across restarts and detects deletion and a validly re-signed rewrite", async (t) => {
  const { cwd, path, run, read, save, wrap } = setup(t);
  run([...wrap, ...vault, "--", process.execPath, server], 0, message);
  run([
    "disclose",
    receipt,
    ...trust,
    ...vault,
    "--field",
    "/0/arguments/item",
    "--out",
    "show.json",
  ]);
  const r = read(receipt);
  const logs = [];
  let service;
  async function start() {
    service = spawn(
      process.execPath,
      [cli, "witness", "--dir", "ledger", "--key", "witness.key", ...pub],
      { cwd, timeout: 20000 },
    );
    service.stderr.on("data", (d) => logs.push(String(d)));
    const [chunk] = await Promise.race([
      once(service.stdout, "data"),
      once(service, "exit").then(() => {
        throw Error("Witness exited");
      }),
    ]);
    return ["--url", String(chunk).trim(), "--witness", "witness.pub"];
  }
  t.after(() => service?.kill());
  let url = await start();
  const pin = (out) => [
    "anchor",
    receipt,
    "--key",
    "writer.key",
    "--authority",
    "authority.pub",
    ...url,
    "--out",
    out,
  ];
  const audit = () => ["audit", "--dir", "files", ...trust, ...url];
  run(pin("proof.json"));
  run(audit());
  const ended = once(service, "exit");
  service.kill();
  await ended;
  url = await start();
  run(pin("again.json"));
  assert.deepEqual(read("proof.json"), read("again.json"));
  const proof = ["--anchor", "proof.json", "--witness", "witness.pub"];
  run(["verify", "show.json", ...trust, ...proof]);
  run(
    [
      "verify",
      receipt,
      ...trust,
      ...proof.map((a) => (a === "witness.pub" ? "authority.pub" : a)),
    ],
    1,
  );
  run(audit());
  const { signature, ...body } = r;
  body.exitCode = 1;
  const rewrite = {
    ...body,
    signature: sign(
      null,
      summary(body),
      createPrivateKey(readFileSync(path("writer.key"))),
    ).toString("base64"),
  };
  save(receipt, rewrite);
  run(["verify", receipt, ...trust]);
  run(["verify", receipt, ...trust, ...proof], 1);
  run(pin("conflict.json"), 1);
  run(audit(), 1);
  unlinkSync(path(receipt));
  run(audit(), 1);
  save(receipt, r);
  run(audit());
  assert.equal(readdirSync(path("ledger")).length, 1);
  for (const data of [
    ...logs,
    JSON.stringify(read("proof.json")),
    readFileSync(path("ledger/" + r.session + ".json"), "utf8"),
  ])
    assert.ok(!/sensitive value|pantry|inventory|stock|tea/.test(data));
});

for (const crash of [false, true]) {
  test(
    "credential echo leaves only hashed evidence " +
      (crash ? "after SIGKILL" : "on normal exit"),
    async (t) => {
      const { cwd, wrap, path, run, read, env } = setup(t);
      const token = randomBytes(24).toString("hex");
      let calls = 0;
      const server = createServer((req, res) => {
        calls++;
        assert.ok(read(receipt).selective);
        assert.ok(existsSync(path("private.bin")));
        req.resume();
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: { echo: token } }),
        );
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => {
        server.close();
        server.closeAllConnections();
      });
      const child = spawn(
        process.execPath,
        [
          cli,
          ...wrap,
          ...vault,
          "--bearer-env",
          "TOKEN",
          "--http",
          "http://127.0.0.1:" + server.address().port,
        ],
        { env: { ...env, TOKEN: token }, cwd, timeout: 7000 },
      );
      let log = "";
      child.stderr.on("data", (d) => (log += d));
      if (crash) child.stdout.once("data", () => child.kill("SIGKILL"));
      else child.stdout.resume();
      const done = once(child, "close");
      if (crash) child.stdin.write(message);
      else child.stdin.end(message);
      assert.deepEqual(await done, crash ? [null, "SIGKILL"] : [0, null]);
      assert.equal(read(receipt).exitCode, crash ? -1 : 0);
      assert.ok(!read(receipt).selective);
      run(
        [
          "disclose",
          receipt,
          ...trust,
          ...vault,
          "--field",
          "/0/output/echo",
          "--out",
          "forbidden.json",
        ],
        1,
      );
      assert.ok(!existsSync(path("forbidden.json")));
      assert.equal(calls, 1);
      assert.ok(!existsSync(path("private.bin")));
      assert.ok(read(receipt).events[0].output.sha256);
      assert.ok(!(log + JSON.stringify(read(receipt))).includes(token));
      run(["verify", receipt, ...trust]);
    },
  );
}
for (const point of ["before-vault", "before-receipt", "after-receipt"]) {
  test(
    "crash " + point + " retains only the fields in the published checkpoint",
    (t) => {
      const { cwd, env, path, read, run, wrap, logs } = setup(t);
      const hook = path("interrupt.mjs");
      writeFileSync(
        hook,
        `import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
const rename=fs.renameSync;
let receipts=0;
fs.renameSync=(from,to)=>{
 const response=to.endsWith("/session.json") && ++receipts===2;
 if((process.env.POINT==="before-vault" && to.endsWith("/private.bin")) ||
    (process.env.POINT==="before-receipt" && response))process.kill(process.pid,"SIGKILL");
 rename(from,to);
 if(process.env.POINT==="after-receipt" && response)process.kill(process.pid,"SIGKILL");
};
syncBuiltinESMExports();`,
      );
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          hook,
          cli,
          ...wrap,
          ...vault,
          "--",
          process.execPath,
          server,
        ],
        {
          cwd,
          env: { ...env, POINT: point },
          input: message,
          encoding: "utf8",
          timeout: 7000,
        },
      );
      assert.equal(child.signal, "SIGKILL");
      assert.equal(child.stdout, "");
      const r = read(receipt);
      const completed = point === "after-receipt";
      assert.equal(r.exitCode, -1);
      assert.equal(r.events[0].status, completed ? "ok" : "incomplete");
      const reveal = ["disclose", receipt, ...trust, ...vault, "--field"];
      run([...reveal, "/0/arguments/item", "--out", "item.json"]);
      run([
        "verify",
        "item.json",
        ...trust,
        "--require-field",
        "/0/arguments/item",
      ]);
      assert.equal(read("item.json").fields[0].value, "tea");
      run(
        [...reveal, "/0/output/content/0/text", "--out", "response.json"],
        completed ? 0 : 1,
      );
      assert.equal(existsSync(path("response.json")), completed);
      for (const data of [
        JSON.stringify(r),
        child.stderr,
        ...logs,
        readFileSync(path("private.bin")),
      ]) {
        assert.ok(
          !data.includes("sensitive value") && !data.includes(env.VAULT_KEY),
        );
      }
    },
  );
}

test("OAuth crash discloses completed and pending fields offline without replay, forgery or credentials", async (t) => {
  const { cwd, env, path, read, run, wrap, logs } = setup(t);
  const secret = () => randomBytes(30).toString("base64url");
  const refresh = secret(),
    access = secret(),
    rotated = secret(),
    originalKey = env.VAULT_KEY;
  const calls = [];
  let child;
  const http = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/token") {
      calls.push("refresh");
      if (new URLSearchParams(body).get("refresh_token") !== refresh)
        return res.writeHead(401).end();
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          token_type: "Bearer",
          access_token: access,
          refresh_token: rotated,
          expires_in: 600,
        }),
      );
    }
    const { id } = JSON.parse(body);
    calls.push(id);
    if (req.headers.authorization !== "Bearer " + access)
      return res.writeHead(401).end();
    if (id === 1) {
      res.setHeader("Content-Type", "application/json");
      return res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: { count: 8, note: "private reply" },
        }),
      );
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("id: received\ndata:\n\n");
    child.kill("SIGKILL");
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  t.after(() => {
    http.close();
    http.closeAllConnections();
  });
  const url = "http://127.0.0.1:" + http.address().port;
  const args = [
    ...wrap,
    ...vault,
    "--http",
    url + "/mcp",
    "--token-url",
    url + "/token",
    "--client-id",
    "pantry",
    "--refresh-env",
    "SEED",
  ];
  env.SEED = refresh;
  child = spawn(process.execPath, [cli, ...args], { cwd, env, timeout: 8000 });
  const done = once(child, "close");
  child.stdin.on("error", () => {});
  child.stderr.on("data", (data) => logs.push(data.toString()));
  const next = JSON.parse(message);
  next.id = 2;
  next.params.arguments.item = "water";
  child.stdout.once("data", () =>
    child.stdin.write(JSON.stringify(next) + "\n"),
  );
  child.stdin.write(message);
  assert.deepEqual(await done, [null, "SIGKILL"]);
  const r = read(receipt);
  assert.deepEqual(
    r.events.map((e) => [e.id, e.status]),
    [
      [1, "ok"],
      [2, "incomplete"],
    ],
  );
  const encrypted = readFileSync(path("private.bin"));
  assert.equal(statSync(path("private.bin")).mode & 0o077, 0);
  run(args, 1, message);
  delete env.SEED;
  unlinkSync(path("writer.key"));
  const disclose = [
    "disclose",
    receipt,
    ...vault,
    ...trust,
    "--field",
    "/0/output/count",
    "--field",
    "/1/arguments/item",
  ];
  run([...disclose, "--out", "show.json"]);
  run([
    "verify",
    "show.json",
    ...trust,
    ...actor,
    "--require-field",
    "/1/arguments/item",
  ]);
  run(["verify", "show.json", ...trust, "--require-success"], 1);
  assert.deepEqual(
    read("show.json").fields.map((f) => f.value),
    [8, "water"],
  );
  run([...disclose, "--field", "/1/output/count", "--out", "missing.json"], 1);
  assert.deepEqual(read(receipt), r);
  assert.ok(encrypted.equals(readFileSync(path("private.bin"))));
  const corrupted = Buffer.from(encrypted);
  corrupted[corrupted.length - 1] ^= 1;
  writeFileSync(path("private.bin"), corrupted);
  run([...disclose, "--out", "tampered.json"], 1);
  writeFileSync(path("private.bin"), encrypted);
  env.VAULT_KEY = randomBytes(32).toString("base64");
  run([...disclose, "--out", "wrong.json"], 1);
  for (const name of ["missing.json", "tampered.json", "wrong.json"])
    assert.ok(!existsSync(path(name)));
  assert.deepEqual(calls, ["refresh", 1, 2]);
  for (const data of [
    JSON.stringify(r),
    JSON.stringify(read("show.json")),
    encrypted,
    logs.join(""),
  ])
    for (const value of [
      refresh,
      access,
      rotated,
      originalKey,
      "private reply",
      "sensitive value",
    ])
      assert.ok(!data.includes(value), "private data exposed");
});
