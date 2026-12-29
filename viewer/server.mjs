import { createServer } from "node:http";
import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  verifyReceipt,
  verifyAnchor,
  checkFields,
  CHECKPOINT,
} from "../dist/verifier.mjs";
import { fixtures } from "../demo/fixtures.mjs";

const staticFiles = new Map([
  ["/", "index.html"],
  ["/style.css", "style.css"],
  ["/app.js", "app.js"],
]);
const mime = { html: "text/html", css: "text/css", js: "text/javascript" };
function key(pem) {
  if (typeof pem !== "string" || !pem.startsWith("-----BEGIN PUBLIC KEY-----"))
    throw Error();
  return createPublicKey(pem);
}
function inspect({ receipt: doc, publicKey, authority, witness, anchor }) {
  const presentation = doc?.format === "mcp-disclosure/v1";
  const writer = key(publicKey);
  const receipt = verifyReceipt(presentation ? doc.receipt : doc, writer, {
    authority: authority ? key(authority) : undefined,
  });
  if (presentation) {
    if (Object.keys(doc).length !== 3) throw Error();
    checkFields(receipt, doc.fields);
  }
  if (anchor || witness) verifyAnchor(anchor, receipt, writer, key(witness));
  const disclosed = presentation ? doc.fields : [];
  return {
    receipt,
    verified: true,
    anchored: !!anchor,
    certified: !!receipt.identity,
    crashed: receipt.exitCode === CHECKPOINT,
    fields: disclosed.map(({ path }) => ({
      path,
      label: path.split("/").at(-1),
    })),
    disclosed,
  };
}
function demo(sessions, { crashed = false, tampered = null, paths = [] }) {
  const example = sessions[crashed ? 1 : 0];
  const receipt = structuredClone(example.receipt);
  if (!Array.isArray(paths) || paths.length > example.fields.length)
    throw Error();
  const disclosed = paths.map((path) =>
    example.openings.find((f) => f.path === path),
  );
  if (paths.length) checkFields(receipt, disclosed);
  if (tampered !== null) {
    if (!Number.isInteger(tampered) || !receipt.events[tampered]) throw Error();
    receipt.events[tampered].tool = "stock_edited";
    try {
      inspect({ ...example, receipt });
    } catch {
      return {
        receipt,
        verified: false,
        certified: false,
        anchored: false,
        crashed,
        fields: example.fields,
        disclosed: [],
        error: "Chain mismatch at step " + (tampered + 1),
      };
    }
    throw Error();
  }
  return {
    ...inspect({ ...example, receipt }),
    fields: example.fields,
    disclosed,
  };
}

const sessions = await fixtures();
for (const session of sessions) inspect(session);
const server = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'",
  );
  const host = "127.0.0.1:" + server.address().port;
  if (
    req.headers.host !== host ||
    (req.headers.origin && req.headers.origin !== "http://" + host)
  )
    return res.writeHead(403).end();
  const json = (status, data) =>
    res
      .writeHead(status, { "Content-Type": "application/json" })
      .end(JSON.stringify(data));
  try {
    if (req.method === "GET") {
      if (req.url === "/api/demo") return json(200, demo(sessions, {}));
      const file = staticFiles.get(req.url);
      if (!file) return res.writeHead(404).end();
      const data = readFileSync(join(import.meta.dirname, "public", file));
      return res
        .writeHead(200, {
          "Content-Type": mime[file.split(".").at(-1)] + "; charset=utf-8",
        })
        .end(data);
    }
    if (
      req.method !== "POST" ||
      !["/api/demo", "/api/verify"].includes(req.url)
    )
      return res.writeHead(404).end();
    if (req.headers["content-type"]?.split(";")[0] !== "application/json")
      return res.writeHead(415).end();
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      if ((size += chunk.length) > 2 * 1024 * 1024)
        return json(413, { error: "Maximum upload size is 2 MiB." });
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString());
    return json(
      200,
      req.url === "/api/demo" ? demo(sessions, data) : inspect(data),
    );
  } catch {
    return json(400, {
      error: "Verification failed. Check the receipt, public keys and proof.",
    });
  }
});
server.listen(Number(process.env.PORT ?? 4317), "127.0.0.1", () =>
  console.log("Receipt inspector   http://127.0.0.1:" + server.address().port),
);
