import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { AtomicFile } from "./checkpoint.js";

import {
  CHECKPOINT,
  checkFields,
  commitment,
  digest,
  type Receipt,
  type Opening,
} from "./verifier.mjs";

// A single sealed snapshot retains the original nonce | tag | ciphertext
// layout. A rolling pair adds a magic prefix and the older snapshot's size.
const magic = Buffer.from("MCP-VAULT-PAIR/1\n");
function pair(previous: Buffer, next: Buffer) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(previous.length);
  return Buffer.concat([magic, length, previous, next]);
}

export function vaultKey(name?: string) {
  const value = name && process.env[name];
  if (!value || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name!))
    throw Error("Missing vault key");
  const key = Buffer.from(value, "base64");
  if (key.length !== 32 || key.toString("base64") !== value)
    throw Error("Expected 32 byte base64 vault key");
  return key;
}
export class Vault {
  // Call indices never move and each side is captured once. Reuse openings
  // across snapshots so existing commitments remain stable.
  private fields = new Map<string, Opening>();
  private readonly file: AtomicFile;
  private previous?: Buffer;
  constructor(
    readonly path: string,
    readonly key: Buffer,
  ) {
    this.file = new AtomicFile(path);
  }
  commit(session: string, index: number, side: string, value: unknown) {
    const commitments: string[] = [];
    const walk = (path: string, value: unknown) => {
      if (value && typeof value === "object" && Object.keys(value).length) {
        for (const [k, v] of Object.entries(value))
          walk(path + "/" + k.replaceAll("~", "~0").replaceAll("/", "~1"), v);
      } else {
        const field = this.fields.get(path) ?? {
          path,
          value,
          salt: randomBytes(32).toString("base64"),
        };
        commitments.push(commitment(session, field));
        this.fields.set(path, field);
      }
    };
    walk("/" + index + "/" + side, value);
    return { commitments: commitments.sort() };
  }
  // The receipt rename is the commit point. On either side of that rename,
  // the configured vault path already contains the matching ciphertext.
  stage(r: Receipt) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(Buffer.from(digest(r)));
    const data = Buffer.concat([
      cipher.update(JSON.stringify([...this.fields.values()])),
      cipher.final(),
    ]);
    const sealed = Buffer.concat([nonce, cipher.getAuthTag(), data]);
    this.file.publish(this.previous ? pair(this.previous, sealed) : sealed);
    this.previous = sealed;
  }
  published(r: Receipt) {
    if (!this.previous) return;
    if (!r.selective) {
      // A credential echo downgraded the session. Remove the old vault only
      // after its replacement (a hashed receipt) is durable.
      this.file.remove();
      this.previous = undefined;
      this.fields.clear();
    } else if (r.exitCode !== CHECKPOINT) {
      this.file.publish(this.previous);
    }
  }
  private open(data: Buffer, aad: Buffer): Opening[] {
    const cipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      data.subarray(0, 12),
      { authTagLength: 16 },
    );
    cipher.setAuthTag(data.subarray(12, 28));
    cipher.setAAD(aad);
    return JSON.parse(
      Buffer.concat([
        cipher.update(data.subarray(28)),
        cipher.final(),
      ]).toString(),
    );
  }
  private recover(r: Receipt) {
    const data = readFileSync(this.path);
    const aad = Buffer.from(digest(r));
    if (!data.subarray(0, magic.length).equals(magic))
      return this.open(data, aad);
    const start = magic.length + 4;
    const split = start + data.readUInt32BE(magic.length);
    if (split < start + 28 || split > data.length - 28) throw Error();
    try {
      return this.open(data.subarray(split), aad);
    } catch {
      return this.open(data.subarray(start, split), aad);
    }
  }
  reveal(r: Receipt, paths: string[]) {
    try {
      if (!r.selective) throw Error();
      const all = this.recover(r);
      const fields = paths.map((p) => all.find((f) => f.path === p));
      checkFields(r, fields);
      return { format: "mcp-disclosure/v1", receipt: r, fields };
    } catch {
      throw Error(
        "Cannot disclose. Check receipt, vault, key and field paths.",
      );
    }
  }
}
