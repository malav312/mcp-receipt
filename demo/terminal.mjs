import { fixtures, terminalDemo } from "./fixtures.mjs";
import { inspect } from "../dist/inspect.js";

try {
  console.error(
    "Recording two pantry sessions with a disposable local witness…",
  );
  const sessions = await fixtures();
  inspect(terminalDemo(sessions));
} catch {
  console.error("Cannot prepare the signed demo. Check local loopback access.");
  process.exitCode = 1;
}
