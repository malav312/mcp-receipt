import { createServer } from "node:http";
import { fork } from "node:child_process";
import { createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { attest } from "../../dist/witness.js";
import { join } from "node:path";
import next from "next";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { fromNodeHeaders, toNodeHandler } from "better-auth/node";
import {
  checkFields,
  verifyReceipt,
  fingerprint,
} from "../../dist/verifier.mjs";

const port = Number(process.env.SALES_PORT || 4391);
const origin = "http://127.0.0.1:" + port;
const claude = process.argv.includes("--claude");
const app = next({
  dev: false,
  dir: import.meta.dirname,
  hostname: "127.0.0.1",
  port,
});
await app.prepare();
const page = app.getRequestHandler();
const auth = betterAuth({
  baseURL: origin,
  secret: randomBytes(32).toString("hex"),
  database: memoryAdapter({
    user: [],
    account: [],
    session: [],
    verification: [],
  }),
  emailAndPassword: { enabled: true },
  advanced: { cookiePrefix: "receipt-sales-" + port },
  logger: { disabled: true },
});
const handleAuth = toNodeHandler(auth);
const authority = generateKeyPairSync("ed25519");
const pub = authority.publicKey.export({ type: "spki", format: "pem" });
let busy = false;
function analyze(actor) {
  const env = { PATH: process.env.PATH };
  if (claude) {
    env.HOME = process.env.HOME;
    env.USER = process.env.USER;
  }
  const worker = fork(
    join(import.meta.dirname, "../postgres/run.mjs"),
    claude ? ["--sales", "--claude"] : ["--sales"],
    {
      cwd: join(import.meta.dirname, "../.."),
      env,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    },
  );
  return new Promise((resolve, reject) => {
    let report;
    // Keep the authority key in this process. Certify only the worker's
    // fresh signer, under the account from the authenticated request.
    worker.once("message", ({ signer }) => {
      try {
        const identity = attest(
          {
            format: "mcp-identity/v1",
            actor,
            scope: "postgres:read",
            signer: fingerprint(createPublicKey(signer)),
          },
          authority.privateKey,
        );
        worker.once("message", (presentation) => {
          report = { signer, presentation, authority: pub };
        });
        worker.send({ identity, authority: pub });
      } catch {
        worker.kill();
        reject(Error("Certification failed"));
      }
    });
    worker.once("error", reject);
    worker.once("close", (code) =>
      code === 0 && report ? resolve(report) : reject(Error("Analysis failed")),
    );
  });
}
function verify(report, actor) {
  if (
    report.authority !== pub ||
    report.presentation.format !== "mcp-disclosure/v1" ||
    typeof report.signer !== "string"
  )
    throw Error("Invalid presentation");
  const { receipt, fields } = report.presentation;
  verifyReceipt(receipt, createPublicKey(report.signer), {
    authority: authority.publicKey,
    actor,
    scope: "postgres:read",
    allow: ["execute_sql"],
    requireSuccess: true,
  });
  checkFields(receipt, fields);
  if (
    fields.length !== 3 ||
    receipt.events.length !== 3 ||
    fields.some((f, i) => f.path !== "/" + i + "/output/content/0/text")
  )
    throw Error("Incomplete");
}
const server = createServer(async (req, res) => {
  function send(status, body = {}) {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(body));
  }
  try {
    if (req.headers.host !== new URL(origin).host) return send(403);
    if (req.method !== "GET" && req.headers.origin !== origin) return send(403);
    if (req.url.startsWith("/api/auth/")) return await handleAuth(req, res);
    if (!req.url.startsWith("/api/")) return await page(req, res);
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });
    if (!session) return send(401);
    const actor = "better-auth:" + session.user.id;
    if (req.url === "/api/me" && req.method === "GET")
      return send(200, { actor, claude });
    if (
      req.method !== "POST" ||
      req.headers["content-type"] !== "application/json"
    )
      return send(400);
    let body = "";
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 32000) return send(413);
    }
    if (req.url === "/api/verify") {
      try {
        verify(JSON.parse(body), actor);
        return send(200, { verified: true });
      } catch {
        return send(422);
      }
    }
    if (req.url !== "/api/analyze" || body !== "{}") return send(400);
    if (busy) return send(409);
    busy = true;
    try {
      const report = await analyze(actor);
      verify(report, actor);
      const current = await auth.api.getSession({
        headers: fromNodeHeaders(req.headers),
      });
      if (current?.user.id !== session.user.id) return send(401);
      return send(200, report);
    } finally {
      busy = false;
    }
  } catch {
    if (!res.headersSent) send(500);
    else res.end();
  }
});
server.listen(port, "127.0.0.1", () =>
  console.log("Sales analyst ready at " + origin),
);
