#!/usr/bin/env node
import { spawn } from "node:child_process";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
} from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { configureAuth } from "./auth.js";
import { login } from "./login.js";
import { bridgeHttp } from "./http.js";
import { ReceiptFile } from "./checkpoint.js";
import { CHECKPOINT, Recorder, verifyReceipt } from "./receipt.js";
import { join, resolve } from "node:path";
import {
  verifyCommand,
  publicKey,
  readJSON,
  fingerprint,
  verifyIdentity,
} from "./verifier.mjs";
import { Vault, vaultKey } from "./vault.js";
import { attest, serve, audit, anchor } from "./witness.js";

import { init, launch } from "./init.js";

const usage = `mcp-receipt init [--project DIRECTORY] [--server NAME]
mcp-receipt keygen --key private.pem --public public.pem
mcp-receipt wrap --key private.pem --out receipt.json --actor NAME --scope SCOPE [--raw] [--grace-ms 30000] -- SERVER [ARGS...]
mcp-receipt wrap --key private.pem --out receipt.json --actor NAME --scope SCOPE [--raw] [--grace-ms 30000] --http URL [--bearer-env NAME] [--token-url URL --client-id ID] [--refresh-env NAME] [--refresh-store FILE --store-key-env NAME]
mcp-receipt login --http URL [--issuer URL | --authorize-url URL --token-url URL [--revocation-url URL]] [--client-id ID | --register [--registration-token-env NAME] [--registration-scope SCOPES]] --actor NAME --scope SCOPE --refresh-store FILE --store-key-env NAME [--oauth-scope SCOPES]
wrap options include [--identity CERT --authority PUBLIC] [--vault FILE --vault-key-env NAME]
mcp-receipt certify --key AUTHORITY_KEY --public SIGNER_PUBLIC --actor NAME --scope SCOPE --out CERT
mcp-receipt disclose RECEIPT --public PUBLIC [--authority PUBLIC] --vault FILE --vault-key-env NAME --field /0/arguments/item --out PRESENTATION
mcp-receipt witness --key WITNESS_KEY --public SIGNER_PUBLIC --dir DIRECTORY [--port PORT]
mcp-receipt anchor RECEIPT --key SIGNER_KEY [--authority PUBLIC] --url URL --witness WITNESS_PUBLIC --out PROOF
mcp-receipt audit --dir RECEIPTS --public PUBLIC [--authority PUBLIC] --url URL --witness WITNESS_PUBLIC
mcp-receipt inspect receipt.json --public public.pem [--authority PUBLIC] [--anchor PROOF --witness PUBLIC]
mcp-receipt verify receipt.json --public public.pem [--authority PUBLIC --actor NAME] [--anchor PROOF --witness PUBLIC] [--require-field PATH] [--scope SCOPE] [--allow tool1,tool2] [--require-success]`;
const str = { type: "string" } as const;
function required(value: string | undefined, name: string) {
  if (!value?.trim()) throw Error("Missing --" + name);
  return value;
}

async function wrap(args: string[]) {
  const split = args.indexOf("--");
  const { values: v } = parseArgs({
    args: split === -1 ? args : args.slice(0, split),
    options: {
      key: str,
      out: str,
      http: str,
      "bearer-env": str,
      "refresh-env": str,
      "refresh-store": str,
      "store-key-env": str,
      "token-url": str,
      "client-id": str,
      scope: str,
      actor: str,
      "grace-ms": str,
      identity: str,
      authority: str,
      vault: str,
      "vault-key-env": str,
      raw: { type: "boolean" },
    },
  });
  let endpoint: URL | undefined;
  if (v.http !== undefined) {
    if (split !== -1) throw Error(usage);
    endpoint = new URL(v.http);
    if (
      !["http:", "https:"].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.hash
    )
      throw Error("Expected HTTP(S) URL without credentials or fragment");
  } else if (split === -1 || !args[split + 1]) throw Error(usage);
  const auth = configureAuth(endpoint, v);
  const grace = Number(v["grace-ms"] ?? 30000);
  if (!Number.isInteger(grace) || grace < 1 || grace > 2147483647)
    throw Error("Invalid --grace-ms");
  const key = createPrivateKey(readFileSync(required(v.key, "key")));
  if (key.asymmetricKeyType !== "ed25519") throw Error("Expected Ed25519 key");
  const actor = required(v.actor, "actor"),
    scope = required(v.scope, "scope");
  const identity =
    v.identity !== undefined || v.authority !== undefined
      ? readJSON(required(v.identity, "identity"))
      : undefined;
  if (v.identity !== undefined)
    verifyIdentity(
      identity,
      createPublicKey(key),
      publicKey(v.authority),
      actor,
      scope,
    );
  const out = required(v.out, "out");
  const secrets = auth?.secrets ?? new Set<string>();
  let vault: Vault | undefined;
  if (v.vault !== undefined || v["vault-key-env"] !== undefined) {
    const path = required(v.vault, "vault");
    if (v.raw || existsSync(path) || resolve(path) === resolve(out))
      throw Error("Use a fresh vault path without --raw");
    const secret = vaultKey(v["vault-key-env"]);
    if (secrets.has(secret.toString("base64")))
      throw Error("Use a separate vault key");
    secrets.add(secret.toString("base64"));
    delete process.env[v["vault-key-env"]!];
    vault = new Vault(path, secret);
  }
  const output = new ReceiptFile(out);
  let failed = false;
  const recorder = new Recorder(
    {
      actor,
      scope,
      ...(identity ? { identity } : {}),
      raw: !!vault || !!v.raw,
    },
    () => publish(CHECKPOINT),
    vault,
  );
  function publish(code: number) {
    // A rejected observation must never be included in a later snapshot.
    if (failed)
      throw Error(
        "Receipt recording stopped. Check the last signed checkpoint.",
      );
    try {
      if (secrets.size && recorder.protectCredentials(secrets))
        console.error(
          "Credential detected in raw data. Receipt payloads were hashed.",
        );
      const snapshot = recorder.finish(key, code);
      if (snapshot.selective) vault!.stage(snapshot);
      output.publish(snapshot);
      vault?.published(snapshot);
    } catch {
      failed = true;
      throw Error(
        "Cannot publish receipt. Check the receipt and vault paths, permissions and visible metadata.",
      );
    }
  }
  publish(CHECKPOINT);
  const code = endpoint
    ? await bridgeHttp(endpoint, recorder, grace, auth)
    : await bridgeStdio(args.slice(split + 1), recorder, grace);
  process.exitCode = code;
  publish(code);
}

async function bridgeStdio(
  command: string[],
  recorder: Recorder,
  grace: number,
) {
  const child = spawn(command[0], command.slice(1), {
    stdio: ["pipe", "pipe", "inherit"],
  });
  let failed = false;
  function stop() {
    if (failed) return;
    failed = true;
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), 1500).unref();
  }

  child.on("error", stop);
  child.stdin.on("error", stop);
  process.stdout.on("error", stop);
  function relay(
    from: NodeJS.ReadableStream,
    to: NodeJS.WritableStream,
    direction: "client" | "server",
  ) {
    const reader = createInterface({ input: from, crlfDelay: Infinity });
    reader.on("error", stop);
    reader.on("line", (line) => {
      if (failed) return;
      try {
        recorder.observe(direction, JSON.parse(line));
        if (!to.write(line + "\n")) {
          reader.pause();
          to.once("drain", () => reader.resume());
        }
      } catch {
        stop();
      }
    });
    return reader;
  }
  const client = relay(process.stdin, child.stdin, "client");
  const server = relay(child.stdout, process.stdout, "server");
  let shutdown: NodeJS.Timeout | undefined;
  client.on("close", () => {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null)
      shutdown = setTimeout(stop, grace).unref();
  });
  // Claude Code may send SIGINT instead of closing stdin after the last
  // response. Give the server the usual EOF grace period, preserving its
  // actual exit status. Never promote an interrupted request to success.
  let interrupted = false;
  function interrupt() {
    if (interrupted || !recorder.allCallsSettled) return stop();
    interrupted = true;
    client.close();
  }
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", stop);
  const code = await new Promise<number>((resolve) =>
    child.on("close", (code) => resolve(failed ? 1 : (code ?? 1))),
  );
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", stop);
  server.close();
  client.close();
  clearTimeout(shutdown);
  process.stdin.pause();
  if (failed)
    console.error(
      "Proxy interrupted or invalid MCP stream. Receipt may be incomplete.",
    );
  return code;
}

function save(path: string, data: unknown) {
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n", {
    mode: 0o600,
    flag: "wx",
    flush: true,
  });
}

async function main([command, ...args]: string[]) {
  if (command === "init") return init(args);
  if (command === "claude-server") return wrap(launch(args));
  if (command === "login") {
    const { values: v } = parseArgs({
      args,
      options: {
        http: str,
        "authorize-url": str,
        "revocation-url": str,
        issuer: str,
        register: { type: "boolean" },
        "registration-token-env": str,
        "registration-scope": str,
        "token-url": str,
        "client-id": str,
        actor: str,
        scope: str,
        "refresh-store": str,
        "store-key-env": str,
        "oauth-scope": str,
      },
    });
    return login({
      resource: new URL(required(v.http, "http")),
      revocation:
        v["revocation-url"] === undefined
          ? undefined
          : new URL(v["revocation-url"]),
      authorize:
        v["authorize-url"] === undefined
          ? undefined
          : new URL(v["authorize-url"]),
      endpoint:
        v["token-url"] === undefined ? undefined : new URL(v["token-url"]),
      issuer: v.issuer === undefined ? undefined : new URL(v.issuer),
      register: v.register,
      registrationTokenEnv: v["registration-token-env"],
      registrationScope: v["registration-scope"],
      clientId: v["client-id"],
      path: required(v["refresh-store"], "refresh-store"),
      keyName: required(v["store-key-env"], "store-key-env"),
      actor: required(v.actor, "actor"),
      scope: required(v.scope, "scope"),
      oauthScope: v["oauth-scope"],
    });
  }
  if (command === "wrap") return wrap(args);
  if (command === "keygen") {
    const { values: v } = parseArgs({
      args,
      options: { key: str, public: str },
    });
    const key = required(v.key, "key"),
      pub = required(v.public, "public");
    const pair = generateKeyPairSync("ed25519");
    writeFileSync(
      key,
      pair.privateKey.export({ type: "pkcs8", format: "pem" }),
      { flag: "wx", mode: 0o600 },
    );
    writeFileSync(pub, pair.publicKey.export({ type: "spki", format: "pem" }), {
      flag: "wx",
    });
    return;
  }
  if (command === "inspect") {
    const { inspectFile } = await import("./inspect.js");
    return inspectFile(args);
  }
  if (command === "verify" && args[0]) return verifyCommand(args);
  if (command === "certify" || command === "witness") {
    const { values: v } = parseArgs({
      args,
      options: {
        key: str,
        public: str,
        actor: str,
        scope: str,
        out: str,
        dir: str,
        port: str,
      },
    });
    const key = createPrivateKey(readFileSync(required(v.key, "key")));
    const signer = publicKey(v.public);
    if (command === "witness")
      return serve(required(v.dir, "dir"), Number(v.port ?? 0), key, signer);
    const body = {
      format: "mcp-identity/v1" as const,
      actor: required(v.actor, "actor"),
      scope: required(v.scope, "scope"),
      signer: fingerprint(signer),
    };
    const cert = attest(body, key);
    verifyIdentity(cert, signer, createPublicKey(key), body.actor, body.scope);
    return save(required(v.out, "out"), cert);
  }
  if (command === "disclose" || command === "anchor" || command === "audit") {
    const file = command === "audit" ? undefined : args.shift();
    const { values: v } = parseArgs({
      args,
      options: {
        public: str,
        key: str,
        authority: str,
        out: str,
        dir: str,
        url: str,
        witness: str,
        vault: str,
        "vault-key-env": str,
        field: { type: "string", multiple: true },
      },
    });
    const key =
      command === "anchor"
        ? createPrivateKey(readFileSync(required(v.key, "key")))
        : undefined;
    const writer = key ? createPublicKey(key) : publicKey(v.public);
    const authority =
      v.authority === undefined ? undefined : publicKey(v.authority);
    const read = (path: string) =>
      verifyReceipt(readJSON(path), writer, { authority });
    if (command === "audit") {
      const dir = required(v.dir, "dir");
      return audit(
        required(v.url, "url"),
        readdirSync(dir)
          .filter((n) => n.endsWith(".json"))
          .map((n) => read(join(dir, n))),
        writer,
        publicKey(v.witness),
      );
    }
    const r = read(required(file, "receipt"));
    const out = required(v.out, "out");
    if (command === "anchor")
      return save(
        out,
        await anchor(required(v.url, "url"), r, key!, publicKey(v.witness)),
      );
    const vault = new Vault(
      required(v.vault, "vault"),
      vaultKey(v["vault-key-env"]),
    );
    return save(out, vault.reveal(r, v.field ?? []));
  }
  console.log(usage);
  if (command && command !== "--help") process.exitCode = 1;
}
main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
