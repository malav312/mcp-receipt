import assert from "node:assert/strict";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Vault } from "../../dist/vault.js";
import { readEvidence } from "../../dist/verifier.mjs";
import { claudeClient, localClient } from "../clients.mjs";
import { calls, queries } from "./plan.mjs";

const jam = process.argv.includes("--mcpjam");
const claude = process.argv.includes("--claude");
const sales = Boolean(process.send && process.argv.includes("--sales"));
let actor = jam
  ? "mcpjam-inspector"
  : claude
    ? "claude-code-demo"
    : "local-demo";
const cli = resolve("dist/cli.js");
const verifier = resolve("dist/verifier.mjs");
const base = import.meta.dirname;
// Keep the Unix socket path short even when TMPDIR is deeply nested.
const work = mkdtempSync("/tmp/mcp-sales-");
const file = (name) => join(work, name);
const authority = file("authority.pub");
const data = file("data");
const key = randomBytes(32);
const scope = "postgres:read";
let stage = "checking the command (only --claude is supported)";

function run(command, args, { env = {}, input } = {}) {
  return execFileSync(command, args, {
    cwd: work,
    env,
    input,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 65000,
  }).trim();
}
// Never inherit a connection string, service name, password or psql startup file.
const admin = {
  PATH: process.env.PATH,
  HOME: work,
  LC_ALL: "C",
  PGHOST: work,
  PGPORT: "57432",
  PGUSER: "demo_admin",
  PGDATABASE: "postgres",
};
const reader = {
  ...admin,
  PGUSER: "reports_reader",
  PGDATABASE: "sample_sales",
};
function sql(input, env = reader) {
  return run("psql", ["-XqAt", "-v", "ON_ERROR_STOP=1"], { input, env });
}
function start() {
  run(
    "initdb",
    [
      "-D",
      data,
      "--auth-local=trust",
      "--auth-host=reject",
      "--no-locale",
      "--encoding=UTF8",
      "--username=demo_admin",
    ],
    { env: admin },
  );
  appendFileSync(
    join(data, "postgresql.conf"),
    `
listen_addresses = ''
unix_socket_directories = '${work}'
unix_socket_permissions = 0700
port = 57432
log_statement = 'none'
log_min_error_statement = 'panic'
`,
  );
  run("pg_ctl", ["-D", data, "-l", file("pg.log"), "-w", "start"], {
    env: admin,
  });
  stage = "creating the sample orders and checking reader permissions";
  sql(readFileSync(join(base, "seed.sql")), admin);
  assert.equal(
    sql(`SELECT current_setting('transaction_read_only'),inet_server_addr() IS NULL,
 has_table_privilege('orders','SELECT'),has_table_privilege('orders','INSERT,UPDATE,DELETE,TRUNCATE'),
 has_database_privilege(current_database(),'TEMP'),has_schema_privilege('public','CREATE')`),
    "on|t|t|f|f|f",
  );
  writeFileSync(
    file("dbhub.toml"),
    `[[sources]]
id = "default"
dsn = "postgres://reports_reader@:57432/sample_sales?sslmode=disable"
[[tools]]
name = "execute_sql"
source = "default"
readonly = true
max_rows = 25
`,
  );
}
function stop() {
  if (existsSync(join(data, "postmaster.pid")))
    run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"], { env: admin });
}
let inspectorReplies;
async function record() {
  const cwd = file("client");
  mkdirSync(cwd);
  run(process.execPath, [
    cli,
    "keygen",
    "--key",
    file("signer.pem"),
    "--public",
    file("signer.pub"),
  ]);
  const cert = file("identity.json");
  if (sales) {
    const reply = once(process, "message", {
      signal: AbortSignal.timeout(10000),
    });
    process.send({ signer: readFileSync(file("signer.pub"), "utf8") });
    const [certificate] = await reply;
    actor = certificate.identity.actor;
    writeFileSync(cert, JSON.stringify(certificate.identity));
    writeFileSync(authority, certificate.authority);
  }
  const args = [
    cli,
    "wrap",
    "--key",
    file("signer.pem"),
    "--out",
    file("receipt.json"),
    "--actor",
    actor,
    ...(sales ? ["--identity", cert, "--authority", authority] : []),
    "--scope",
    scope,
    "--vault",
    file("fields.bin"),
    "--vault-key-env",
    "DEMO_VAULT",
    "--",
    process.execPath,
    join(base, "guard.mjs"),
    work,
  ];
  const env = { DEMO_VAULT: key.toString("base64") };
  if (jam) {
    const { inspector } = await import("../mcpjam/inspector.mjs");
    inspectorReplies = await inspector(work, args, env.DEMO_VAULT, queries);
  } else if (claude) {
    const prompt =
      "Use only pgdemo execute_sql to analyze the synthetic orders. Make exactly three separate calls in the given order using the exact SQL strings below, once each, no retries or other queries. Report order counts and USD totals by status, paid USD by region and percentage of orders refunded. Stop on any error. " +
      JSON.stringify(queries);
    claudeClient(cwd, args, work, env, "pgdemo", ["execute_sql"], prompt);
  } else await localClient(cwd, args, env, calls);
}
function verify(expected) {
  const policy = [
    ...(sales ? ["--actor", actor, "--authority", authority] : []),
    "--public",
    file("signer.pub"),
    "--allow",
    "execute_sql",
    "--scope",
    scope,
    "--require-success",
  ];
  const { receipt } = readEvidence([file("receipt.json"), ...policy]);
  assert.deepEqual(
    receipt.events.map((e) => e.tool),
    calls.map((c) => c.name),
  );
  const vault = new Vault(file("fields.bin"), key);
  function disclose(name, path) {
    const paths = queries.map((_, i) => "/" + i + path);
    const doc = vault.reveal(receipt, paths);
    writeFileSync(file(name), JSON.stringify(doc, null, 2));
    const flags = [...policy, ...paths.flatMap((p) => ["--require-field", p])];
    run(process.execPath, [verifier, name, ...flags]);
    return { doc, flags };
  }
  const inputs = disclose("queries.json", "/arguments/sql");
  assert.deepEqual(
    inputs.doc.fields.map((f) => f.value),
    queries,
  );
  const { doc, flags } = disclose("results.json", "/output/content/0/text");
  stage = "comparing signed results with direct PostgreSQL queries";
  if (jam)
    assert.deepEqual(
      doc.fields.map((f) => f.value),
      inspectorReplies,
    );
  const results = doc.fields.map(({ value }, i) => {
    const { success, data } = JSON.parse(value);
    assert.equal(success, true);
    assert.equal(data.statements.length, 1);
    const [statement] = data.statements;
    assert.equal(statement.sql, queries[i]);
    const rows = statement.rows.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([k, v]) => [
          k,
          typeof expected[i][0][k] === "number" ? Number(v) : v,
        ]),
      ),
    );
    assert.deepEqual(rows, expected[i]);
    return rows;
  });
  const [[paid, pending, refunded], [east, west], [rate]] = results;
  assert.deepEqual(
    [
      paid.total_usd,
      pending.total_usd,
      refunded.total_usd,
      east.paid_usd,
      west.paid_usd,
      rate.refund_pct,
    ],
    [610, 120, 100, 250, 360, 22.22],
  );
  stage = "rejecting a changed sales total";
  const field = doc.fields[0];
  field.value = field.value.replace("610", "910");
  assert.ok(field.value.includes("910"));
  writeFileSync(file("edited.json"), JSON.stringify(doc));
  assert.throws(
    () => run(process.execPath, [verifier, "edited.json", ...flags]),
    { status: 1 },
  );
  if (sales) {
    process.send(JSON.parse(readFileSync(file("results.json"), "utf8")));
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "mcp-evidence-"));
  for (const name of [
    "receipt.json",
    "queries.json",
    "results.json",
    "signer.pub",
  ])
    copyFileSync(file(name), join(dir, name));
  copyFileSync(verifier, join(dir, "verifier.mjs"));
  console.log(
    `${paid.orders} paid orders total $${paid.total_usd} (East $${east.paid_usd}, West $${west.paid_usd}).`,
  );
  console.log(
    `Pending $${pending.total_usd}. Refunded $${refunded.total_usd} (${rate.refund_pct}% of orders).`,
  );
  console.log(
    "Verified 3 signed calls against PostgreSQL. Edited $910 total rejected.",
  );
  console.log("Evidence:", dir);
}
try {
  assert.deepEqual(process.argv.slice(2), [
    ...(jam ? ["--mcpjam"] : []),
    ...(sales ? ["--sales"] : []),
    ...(claude ? ["--claude"] : []),
  ]);
  if (!existsSync(join(base, "node_modules/@bytebase/dbhub/dist/index.js"))) {
    stage = "installing the locked DBHub dependencies";
    execFileSync(
      "npm",
      [
        "ci",
        "--prefix",
        base,
        "--cache",
        file("npm-cache"),
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
      ],
      { stdio: "ignore" },
    );
  }
  console.log(
    "Read-only PostgreSQL demo with " +
      (jam ? "MCPJam Inspector" : claude ? "Claude Code" : "the local client"),
  );
  stage =
    "starting PostgreSQL (put initdb, pg_ctl and psql on PATH and run as a non-root user)";
  start();
  const snapshot = "SELECT json_agg(o ORDER BY id) FROM public.orders o";
  const before = sql(snapshot);
  const expected = queries.map((q) =>
    JSON.parse(sql("SELECT json_agg(r) FROM (" + q + ") r")),
  );
  stage = jam
    ? "running MCPJam Inspector"
    : claude
      ? "running Claude Code (check login and MCP permissions)"
      : "calling DBHub over MCP";
  await record();
  stage = "checking that the orders stayed unchanged";
  assert.equal(sql(snapshot), before);
  stop();
  stage = "verifying three signed SQL calls offline";
  verify(expected);
} catch {
  console.error("PostgreSQL demo failed while " + stage + ".");
  process.exitCode = 1;
} finally {
  try {
    stop();
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    console.error("Could not clean up temporary PostgreSQL directory", work);
    process.exitCode = 1;
  }
}
