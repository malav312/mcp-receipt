import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const base = import.meta.dirname;
const cache = mkdtempSync(join(tmpdir(), "inspector-install-"));
try {
  if (
    !existsSync(
      join(base, "node_modules/@mcpjam/inspector/dist/server/index.js"),
    )
  ) {
    console.log("Installing the locked Inspector and browser driver…");
    execFileSync(
      "npm",
      [
        "ci",
        "--prefix",
        base,
        "--cache",
        cache,
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
      ],
      { stdio: "inherit" },
    );
  }
  execFileSync(
    process.execPath,
    [
      join(base, "node_modules/playwright/cli.js"),
      "install",
      "chromium",
      "--only-shell",
    ],
    { stdio: "inherit" },
  );
} finally {
  rmSync(cache, { force: true, recursive: true });
}
process.argv.push("--mcpjam");
await import("../postgres/run.mjs");
