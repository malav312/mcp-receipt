// Loaded only by the crash tests. Kill the real CLI at precise commit boundaries.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const { TEST_STORE: store, TEST_CRASH: point } = process.env;
const rename = fs.renameSync;
function crash() {
  process.kill(process.pid, "SIGKILL");
}
fs.renameSync = (source, dest) => {
  const rotating =
    source === store + ".next" && fs.existsSync(store + ".pending");
  if (rotating && point === "staged") crash();
  if (source === store && point === "before-request") crash();
  rename(source, dest);
  if (rotating && point === "installed") crash();
};
syncBuiltinESMExports();
const original = globalThis.fetch;
globalThis.fetch = async (...args) => {
  const response = await original(...args);
  if (point === "lost-response" && new URL(args[0]).pathname === "/token")
    crash();
  return response;
};
