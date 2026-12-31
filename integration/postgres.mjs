import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readEvidence } from "../dist/verifier.mjs";
import { queries } from "../demo/postgres/plan.mjs";

const jam = process.env.TEST_MCPJAM === "1";
const command = jam ? "demo:mcpjam" : "demo:postgres";
test(
  command +
    " ignores existing connection settings and exports only verified sample evidence",
  (t) => {
    const base = mkdtempSync(join(tmpdir(), "sales demo "));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const sentinel = "synthetic-never-export-this";
    const result = spawnSync("npm", ["run", command], {
      env: {
        ...process.env,
        TMPDIR: base,
        PGHOST: "/nonexistent",
        PGUSER: sentinel,
        PGPASSWORD: sentinel,
        PGDATABASE: sentinel,
        DATABASE_URL: sentinel,
      },
      timeout: jam ? 360000 : 180000,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, "PostgreSQL demo failed");
    assert.match(result.stdout, /Edited \$910 total rejected/);
    const dir = join(
      base,
      readdirSync(base).find((n) => n.startsWith("mcp-evidence-")),
    );
    const files = readdirSync(dir).sort();
    assert.deepEqual(files, [
      "queries.json",
      "receipt.json",
      "results.json",
      "signer.pub",
      "verifier.mjs",
    ]);
    const text = (name) => readFileSync(join(dir, name), "utf8");
    const all = files.map(text).join("") + result.stdout + result.stderr;
    assert.ok(
      !all.includes(sentinel) &&
        !/BEGIN .*PRIVATE KEY|postgres:\/\/|mcp-sales-/.test(all),
    );
    assert.ok(
      !/public\.orders|total_usd|refund_pct/.test(text("receipt.json")),
    );
    const evidence = (name) =>
      readEvidence([
        join(dir, name),
        "--public",
        join(dir, "signer.pub"),
        "--require-success",
        "--allow",
        "execute_sql",
        "--scope",
        "postgres:read",
      ]);
    const { receipt } = evidence("receipt.json");
    if (jam) {
      assert.equal(receipt.actor, "mcpjam-inspector");
      assert.equal(result.stdout.match(/Inspector · execute_sql/g)?.length, 3);
      assert.ok(!/MCP_SESSION_TOKEN|#token=|DEMO_VAULT|vault\.key/.test(all));
    }
    const inputs = evidence("queries.json");
    const outputs = evidence("results.json");
    assert.deepEqual(inputs.receipt, receipt);
    assert.deepEqual(outputs.receipt, receipt);
    assert.equal(receipt.events.length, 3);
    assert.deepEqual(
      inputs.fields.map((f) => f.value),
      queries,
    );
    const rows = JSON.parse(outputs.fields[0].value).data.statements[0].rows;
    assert.deepEqual(
      rows.map((r) => [r.status, Number(r.orders), Number(r.total_usd)]),
      [
        ["paid", 5, 610],
        ["pending", 2, 120],
        ["refunded", 2, 100],
      ],
    );
  },
);
