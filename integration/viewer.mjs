// Run the interactive inspector against real CLI fixtures in headless Chromium.
import { chromium } from "playwright-core";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { generateKeyPairSync } from "node:crypto";
import assert from "node:assert/strict";
import { Recorder } from "../dist/receipt.js";
const child = spawn(process.execPath, ["viewer/server.mjs"], {
  env: { PORT: "0" },
  timeout: 45000,
});
const closed = once(child, "close");
let browser;
try {
  const [line] = await Promise.race([once(child.stdout, "data"), closed]);
  const url = String(line).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  assert.ok(url);
  browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    args: ["--disable-background-networking"],
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(4500);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.name));
  page.on("request", (req) => {
    if (new URL(req.url()).origin !== url)
      errors.push("unexpected network request");
  });
  const wait = async (selector, text) =>
    page.locator(selector).filter({ hasText: text }).first().waitFor();
  for (const width of [1330, 390]) {
    await page.setViewportSize({ width, height: 880 });
    await page.goto(url);
    await wait("#heading", "Receipt verified");
    assert.equal(await page.locator("svg,canvas").count(), 0);
    assert.ok(await page.locator("#prev").isDisabled());
    await page.selectOption("#calls", { index: 2 });
    await page.click("#prev");
    assert.equal(
      await page.locator("#calls").evaluate((s) => s.selectedIndex),
      1,
    );
    await page.keyboard.press("ArrowDown");
    assert.equal(
      await page.locator("#calls").evaluate((s) => s.selectedIndex),
      2,
    );
    await page.keyboard.press("j");
    await wait("#json", "arguments");
    await page
      .locator("#json summary")
      .filter({ hasText: "arguments" })
      .click();
    await wait("#json summary", "commitments");
    await page.keyboard.press("j");
    await page.selectOption("#calls", { index: 0 });
    await page.locator("#details summary").click();
    await wait("#details", "Event hash");
    await page.getByRole("button", { name: "Reveal Item" }).click();
    await wait(".field code", "tea");
    await page.getByRole("button", { name: "Reveal Stock count" }).click();
    await wait(".field code", '"8"');
    await page.selectOption("#calls", { index: 1 });
    await page.click("#tamper");
    await wait("#summary-text", "mismatch at call 02");
    assert.ok(await page.locator(".reveal").first().isDisabled());
    await page.keyboard.press("r");
    await wait("#heading", "Receipt verified");
    await page.click("#interrupt");
    await wait("#heading", "Checkpoint verified");
    await wait("#details", "No final reply");
    await page.click("#show-json");
    await wait("#json", "incomplete");
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    await page.click("#checks");
    await page.locator("#explanation").waitFor();
    await page.keyboard.press("Escape");
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const recorder = new Recorder({
    actor: "browser test",
    scope: "read",
    raw: false,
  });
  recorder.observe("client", {
    jsonrpc: "2.0",
    method: "tools/call",
    id: 1,
    params: { name: "<em>untrusted</em>" },
  });
  const receipt = recorder.finish(privateKey, 1);
  await page.click("#open");
  await page.locator('[name="publicKey"]').setInputFiles({
    name: "key.pub",
    mimeType: "text/plain",
    buffer: Buffer.from(publicKey.export({ type: "spki", format: "pem" })),
  });
  for (const altered of [true, false]) {
    const file = altered ? { ...receipt, actor: "wrong" } : receipt;
    await page.locator('[name="receipt"]').setInputFiles({
      name: "test.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(file)),
    });
    await page.click("#import-form button[type=submit]");
    if (altered) await page.locator("#file-error").waitFor();
  }
  await wait("#mode", "Local file");
  await wait("#tool", "<em>untrusted</em>");
  assert.equal(await page.locator("#tool em").count(), 0);
  assert.deepEqual(errors, []);
  console.log(
    "PASS: call selection, hash details, shortcuts, JSON expansion, desktop and mobile inspection, disclosure, tamper, crash, JSON, public key import and rejection of edits",
  );
} finally {
  await browser?.close();
  child.kill();
  await closed;
}
