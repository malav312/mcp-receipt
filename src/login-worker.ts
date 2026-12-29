import { receive, type Exchange } from "./login-cleanup.js";

process.once("message", async (config: Exchange) => {
  try {
    await receive(config);
  } catch {
    process.exitCode = 1;
  } finally {
    if (process.connected) process.disconnect();
  }
});
