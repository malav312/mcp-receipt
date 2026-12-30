import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const cwd = import.meta.dirname;
const cache = mkdtempSync(join(tmpdir(), "receipt-install-"));
try {
  for (const [base, entry] of [
    [cwd, "next/dist/bin/next"],
    [join(cwd, "../postgres"), "@bytebase/dbhub/dist/index.js"],
  ]) {
    if (!existsSync(join(base, "node_modules", entry)))
      execFileSync(
        "npm",
        [
          "ci",
          "--prefix",
          base,
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "--cache",
          cache,
        ],
        { stdio: "inherit" },
      );
  }
} finally {
  rmSync(cache, { recursive: true, force: true });
}
process.env.NEXT_TELEMETRY_DISABLED = "1";
execFileSync(
  process.execPath,
  ["node_modules/next/dist/bin/next", "build", "--webpack"],
  {
    cwd,
    stdio: "inherit",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NEXT_TELEMETRY_DISABLED: "1",
    },
  },
);
await import("./server.mjs");
