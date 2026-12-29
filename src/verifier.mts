#!/usr/bin/env node
// This file compiles to one portable ESM module. Keep imports Node-only.
import {
  createHash,
  createPublicKey,
  verify,
  type KeyObject,
} from "node:crypto";
import { readFileSync, realpathSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(record)
        .sort()
        .map((key) => JSON.stringify(key) + ":" + canonical(record[key]))
        .join(",") +
      "}"
    );
  }
  if (typeof value === "number" && !Number.isFinite(value))
    throw Error("Non-finite number");
  if (value === undefined) throw Error("Missing JSON value");
  return JSON.stringify(value);
}
export function digest(value: unknown) {
  return createHash("sha256").update(canonical(value)).digest("hex");
}
export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function isId(value: unknown): value is string | number {
  return typeof value === "string" || Number.isSafeInteger(value);
}
export type Call = {
  id: string | number;
  tool: string;
  arguments: unknown;
  output: unknown;
  startedAt: string;
  finishedAt: string | null;
  status: "incomplete" | "cancel-requested" | "ok" | "rpc-error" | "tool-error";
  cancelRequested: boolean;
};
export type Identity = {
  format: "mcp-identity/v1";
  actor: string;
  scope: string;
  signer: string;
  signature: string;
};
export type Context = {
  actor: string;
  scope: string;
  raw: boolean;
  identity?: Identity;
};
type Event = Call & { previous: string; hash: string };
export type Receipt = Context & {
  format: "mcp-receipt/v1" | "mcp-receipt/v2";
  selective?: boolean;
  session: string;
  exitCode: number;
  events: Event[];
  root: string;
  signature: string;
};
export function summary(r: Omit<Receipt, "signature">) {
  const { events, ...metadata } = r;
  return Buffer.from(canonical({ ...metadata, count: events.length }));
}
export function checkKey(key: KeyObject, type: "private" | "public") {
  if (key.type !== type || key.asymmetricKeyType !== "ed25519")
    throw Error("Expected Ed25519 " + type + " key");
}

// A wrapper cannot observe a negative child exit status. Reserve -1 for
// signed snapshots that have not reached session finalization.
export const CHECKPOINT = -1;
export function verifyReceipt(
  input: unknown,
  key: KeyObject,
  policy: {
    requireSuccess?: boolean;
    scope?: string;
    allow?: string[];
    authority?: KeyObject;
    actor?: string;
  } = {},
): Receipt {
  checkKey(key, "public");
  if (
    !object(input) ||
    !(input.format === "mcp-receipt/v1"
      ? !("identity" in input || "selective" in input)
      : input.format === "mcp-receipt/v2" &&
        typeof input.selective === "boolean" &&
        !(input.raw && input.selective)) ||
    !Array.isArray(input.events) ||
    typeof input.signature !== "string" ||
    typeof input.session !== "string" ||
    typeof input.actor !== "string" ||
    typeof input.scope !== "string" ||
    typeof input.raw !== "boolean" ||
    !Number.isInteger(input.exitCode) ||
    typeof input.root !== "string" ||
    Object.keys(input).length !==
      9 + Number("identity" in input) + Number("selective" in input)
  )
    throw Error("Invalid receipt format");
  const receipt = input as Receipt;
  const { signature, ...data } = receipt;
  let previous = digest({ session: data.session });
  for (const [i, event] of data.events.entries()) {
    if (!object(event)) throw Error("Invalid event at step " + (i + 1));
    const { hash, ...entry } = event;
    if (entry.previous !== previous || hash !== digest(entry))
      throw Error("Chain mismatch at step " + (i + 1));
    previous = hash;
  }
  if (previous !== data.root) throw Error("Session root mismatch");
  const bytes = Buffer.from(signature, "base64");
  if (
    bytes.toString("base64") !== signature ||
    !verify(null, summary(data), key, bytes)
  )
    throw Error("Invalid signature");
  if ("identity" in receipt || policy.authority || policy.actor !== undefined) {
    if (!policy.authority || !receipt.identity)
      throw Error("Trusted authority and signed identity required");
    verifyIdentity(
      receipt.identity,
      key,
      policy.authority,
      receipt.actor,
      receipt.scope,
    );
    if (policy.actor !== undefined && policy.actor !== receipt.actor)
      throw Error("Actor mismatch");
  }
  if (policy.scope !== undefined && policy.scope !== data.scope)
    throw Error("Scope mismatch");
  for (const [i, event] of data.events.entries()) {
    if (policy.requireSuccess && event.status !== "ok")
      throw Error("Unsuccessful call at step " + (i + 1));
    if (policy.allow && !policy.allow.includes(event.tool))
      throw Error(
        "Disallowed tool at step " +
          (i + 1) +
          ": " +
          JSON.stringify(event.tool),
      );
  }
  if (policy.requireSuccess && data.exitCode === CHECKPOINT)
    throw Error("Session was not finalized");
  if (policy.requireSuccess && data.exitCode !== 0)
    throw Error("Server exited unsuccessfully");
  return receipt;
}

export function fingerprint(key: KeyObject) {
  checkKey(key, "public");
  return createHash("sha256")
    .update(key.export({ type: "spki", format: "der" }))
    .digest("hex");
}
export function authenticated(value: unknown, key: KeyObject) {
  checkKey(key, "public");
  if (!object(value) || typeof value.signature !== "string")
    throw Error("Missing attestation");
  const { signature, ...body } = value;
  const bytes = Buffer.from(signature, "base64");
  if (
    bytes.toString("base64") !== signature ||
    !verify(null, Buffer.from(canonical(body)), key, bytes)
  )
    throw Error("Invalid attestation signature");
}
export function verifyIdentity(
  id: Identity,
  key: KeyObject,
  authority: KeyObject,
  actor: string,
  scope: string,
) {
  authenticated(id, authority);
  if (
    Object.keys(id).length !== 5 ||
    id.format !== "mcp-identity/v1" ||
    id.signer !== fingerprint(key) ||
    id.signer === fingerprint(authority) ||
    id.actor !== actor ||
    id.scope !== scope
  )
    throw Error("Identity binding mismatch");
}
export type Opening = { path: string; salt: string; value: unknown };
export function commitment(session: string, field: Opening) {
  return digest(["mcp-field/v1", session, field.path, field.salt, field.value]);
}
export function checkFields(r: Receipt, fields: unknown) {
  if (!r.selective || !Array.isArray(fields) || !fields.length)
    throw Error("Missing disclosures");
  const seen = new Set();
  for (const field of fields) {
    if (
      !object(field) ||
      Object.keys(field).length !== 3 ||
      typeof field.path !== "string" ||
      typeof field.salt !== "string" ||
      !("value" in field) ||
      seen.has(field.path)
    )
      throw Error("Invalid disclosure");
    const match = /^\/(0|[1-9]\d*)\/(arguments|output)(?:\/|$)/.exec(
      field.path,
    );
    if (!match) throw Error("Invalid field path");
    const payload =
      r.events[Number(match[1])]?.[match[2] as "arguments" | "output"];
    if (
      !object(payload) ||
      !Array.isArray(payload.commitments) ||
      !payload.commitments.includes(commitment(r.session, field as Opening))
    )
      throw Error("Disclosure mismatch");
    seen.add(field.path);
  }
}
export type Anchor = {
  format: "mcp-anchor/v1";
  session: string;
  digest: string;
  signer: string;
  signature: string;
};
export function verifyAnchor(
  proof: Anchor,
  r: Receipt,
  key: KeyObject,
  witness: KeyObject,
) {
  authenticated(proof, witness);
  if (
    proof.format !== "mcp-anchor/v1" ||
    Object.keys(proof).length !== 5 ||
    proof.session !== r.session ||
    proof.signer !== fingerprint(key) ||
    proof.signer === fingerprint(witness) ||
    proof.digest !== digest(r)
  )
    throw Error("Anchor mismatch");
}
export function readJSON(file: string): any {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw Error("Cannot read JSON document");
  }
}
export function publicKey(path?: string) {
  if (!path) throw Error("Missing public key");
  const pem = readFileSync(path, "utf8");
  if (!pem.startsWith("-----BEGIN PUBLIC KEY-----"))
    throw Error("Expected public PEM");
  return createPublicKey(pem);
}
export function readEvidence([path, ...args]: string[]) {
  const str = { type: "string" } as const;
  const { values: v } = parseArgs({
    args,
    options: {
      public: str,
      allow: str,
      scope: str,
      actor: str,
      authority: str,
      anchor: str,
      witness: str,
      "require-success": { type: "boolean" },
      "require-field": { type: "string", multiple: true },
    },
  });
  const key = publicKey(v.public);
  const doc = readJSON(path);
  const presentation = doc?.format === "mcp-disclosure/v1";
  const r = verifyReceipt(presentation ? doc.receipt : doc, key, {
    scope: v.scope,
    allow: v.allow?.split(","),
    requireSuccess: v["require-success"],
    authority: v.authority === undefined ? undefined : publicKey(v.authority),
    actor: v.actor,
  });
  if (presentation) {
    if (Object.keys(doc).length !== 3) throw Error("Invalid presentation");
    checkFields(r, doc.fields);
  }
  for (const path of v["require-field"] ?? []) {
    if (
      !presentation ||
      !doc.fields.some((field: Opening) => field.path === path)
    )
      throw Error("Required field was not disclosed");
  }
  if (v.anchor !== undefined || v.witness !== undefined) {
    if (!v.anchor) throw Error("Missing anchor");
    verifyAnchor(readJSON(v.anchor), r, key, publicKey(v.witness));
  }
  return {
    receipt: r,
    fields: (presentation ? doc.fields : []) as Opening[],
    anchored: !!v.anchor,
  };
}
export function verifyCommand(args: string[]) {
  const { receipt: r, fields, anchored } = readEvidence(args);
  console.log(
    "Verified " +
      r.events.length +
      " calls · " +
      (r.exitCode === CHECKPOINT
        ? "checkpoint (session not finalized)"
        : "server exit " + r.exitCode) +
      " · " +
      JSON.stringify(r.actor) +
      " · " +
      JSON.stringify(r.scope) +
      (r.identity ? " · certified actor" : " · actor label") +
      (anchored ? " · anchored" : "") +
      (fields.length ? " · " + fields.length + " disclosures" : ""),
  );
  for (const [i, e] of r.events.entries())
    console.log(
      "  " + (i + 1) + "  " + JSON.stringify(e.tool) + "  " + e.status,
    );
}
if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    verifyCommand(process.argv.slice(2));
  } catch {
    console.error("Receipt verification failed");
    process.exitCode = 1;
  }
}
