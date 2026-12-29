import { createServer } from "node:http";
import { createPublicKey, randomUUID, sign, type KeyObject } from "node:crypto";
import { join } from "node:path";
import {
  openSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  lstatSync,
  existsSync,
  linkSync,
  unlinkSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import {
  authenticated,
  canonical,
  digest,
  fingerprint,
  readJSON,
  verifyAnchor,
  type Receipt,
  type Anchor,
} from "./verifier.mjs";

export function attest<T extends object>(body: T, key: KeyObject) {
  if (key.asymmetricKeyType !== "ed25519" || key.type !== "private")
    throw Error("Expected private Ed25519 key");
  return {
    ...body,
    signature: sign(null, Buffer.from(canonical(body)), key).toString("base64"),
  };
}
const uuid =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export function serve(
  dir: string,
  port: number,
  key: KeyObject,
  writer: KeyObject,
) {
  const signer = fingerprint(writer);
  const witness = createPublicKey(key);
  if (signer === fingerprint(witness))
    throw Error("Use an independent witness key");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid!() ||
    stat.mode & 0o077
  )
    throw Error("Use a private witness directory");
  function load(session: string): Anchor {
    if (!uuid.test(session)) throw Error();
    const entry = readJSON(join(dir, session + ".json"));
    authenticated(entry, witness);
    if (
      entry.format !== "mcp-anchor/v1" ||
      entry.session !== session ||
      entry.signer !== signer
    )
      throw Error();
    return entry;
  }
  const server = createServer(async (req, res) => {
    try {
      if (
        req.method !== "POST" ||
        req.headers["content-type"] !== "application/json"
      )
        throw Error();
      let text = "";
      for await (const chunk of req) {
        text += chunk;
        if (text.length > 2048) throw Error();
      }
      const data = JSON.parse(text);
      if (req.url === "/inventory" && uuid.test(data.nonce)) {
        const entries = readdirSync(dir)
          .filter((n) => n.endsWith(".json"))
          .sort()
          .map((n) => load(n.slice(0, -5)));
        return res.end(
          JSON.stringify(
            attest(
              {
                format: "mcp-inventory/v1",
                nonce: data.nonce,
                signer,
                entries,
              },
              key,
            ),
          ),
        );
      }
      if (req.url !== "/anchor") throw Error();
      authenticated(data, writer);
      const { session, digest } = data;
      if (
        data.format !== "mcp-submit/v1" ||
        typeof session !== "string" ||
        !uuid.test(session) ||
        typeof digest !== "string" ||
        !/^[0-9a-f]{64}$/.test(digest)
      )
        throw Error();
      const path = join(dir, session + ".json");
      if (!existsSync(path)) {
        const proof = attest(
          { format: "mcp-anchor/v1", session, digest, signer },
          key,
        );
        const temp = join(dir, "." + randomUUID());
        writeFileSync(temp, JSON.stringify(proof), {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
        try {
          linkSync(temp, path);
        } finally {
          unlinkSync(temp);
        }
      }
      const fd = openSync(dir, "r");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      const saved = load(session);
      if (saved.digest !== digest) return res.writeHead(409).end();
      res.end(JSON.stringify(saved));
    } catch {
      res.writeHead(400).end();
    }
  });
  server.on("error", () => {
    console.error("Witness failed");
    process.exitCode = 1;
  });
  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    if (address && typeof address !== "string")
      console.log("http://127.0.0.1:" + address.port);
  });
}
async function request(base: string, path: string, data: unknown) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base))
    throw Error("Expected local witness URL");
  const response = await fetch(base + path, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  if (response.status === 409)
    throw Error("Witness already pinned a different receipt for this session");
  if (!response.ok) throw Error("Witness rejected request");
  return (await response.json()) as any;
}
export async function anchor(
  base: string,
  r: Receipt,
  key: KeyObject,
  witness: KeyObject,
) {
  const proof = await request(
    base,
    "/anchor",
    attest(
      { format: "mcp-submit/v1", session: r.session, digest: digest(r) },
      key,
    ),
  );
  verifyAnchor(proof, r, createPublicKey(key), witness);
  return proof;
}
export async function audit(
  base: string,
  receipts: Receipt[],
  writer: KeyObject,
  witness: KeyObject,
) {
  const nonce = randomUUID();
  const inventory = await request(base, "/inventory", { nonce });
  authenticated(inventory, witness);
  if (
    inventory.format !== "mcp-inventory/v1" ||
    inventory.nonce !== nonce ||
    inventory.signer !== fingerprint(writer) ||
    !Array.isArray(inventory.entries)
  )
    throw Error("Invalid inventory");
  const local = new Map(receipts.map((r) => [r.session, r]));
  if (local.size !== receipts.length) throw Error("Duplicate local session");
  for (const entry of inventory.entries) {
    const r = local.get(entry.session);
    if (!r)
      throw Error("Missing anchored receipt for session " + entry.session);
    verifyAnchor(entry, r, writer, witness);
    local.delete(entry.session);
  }
  if (local.size || !receipts.length)
    throw Error("Missing witness records or empty inventory");
  console.log("Verified " + receipts.length + " anchored sessions");
}
