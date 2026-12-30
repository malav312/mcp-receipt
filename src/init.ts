import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";

const sample = "receipt-files";
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const valid = (name: string) => /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,63}$/.test(name);
function servers(project: string) {
  const file = join(project, ".mcp.json");
  if (!existsSync(file)) return {};
  try {
    const data = JSON.parse(readFileSync(file, "utf8")).mcpServers;
    if (!data || typeof data !== "object" || Array.isArray(data)) throw Error();
    return data;
  } catch {
    throw Error(
      "Check the project's .mcp.json format. No configuration was changed.",
    );
  }
}
function command(project: string, name: string): string[] {
  if (name === sample)
    return [
      process.execPath,
      resolve(
        import.meta.dirname,
        "../node_modules/@modelcontextprotocol/server-filesystem/dist/index.js",
      ),
      "--read-only",
      "--confine-roots",
      resolve(import.meta.dirname, "../demo/files"),
    ];
  const data = servers(project);
  const s = Object.hasOwn(data, name) && data[name];
  if (
    !valid(name) ||
    !s ||
    typeof s.command !== "string" ||
    !s.command ||
    !Array.isArray(s.args ?? []) ||
    !(s.args ?? []).every((a: unknown) => typeof a === "string") ||
    (s.type ?? "stdio") !== "stdio" ||
    Object.keys(s).some((k) => !["type", "command", "args"].includes(k)) ||
    JSON.stringify(s).includes("${")
  )
    throw Error(
      "Select a plain stdio server without env, substitutions or extra settings.",
    );
  return [s.command, ...(s.args ?? [])];
}
function state(project: string, name: string) {
  if (!valid(name)) throw Error("Invalid server name");
  return join(homedir(), ".mcp-receipt", hash(project).slice(0, 20), name);
}
export async function init(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { project: { type: "string" }, server: { type: "string" } },
  });
  const project = realpathSync(values.project ?? process.cwd());
  const available = Object.keys(servers(project)).filter(valid);
  let name = values.server;
  if (!name && available.length) {
    if (!process.stdin.isTTY)
      throw Error("Choose --server NAME or --server receipt-files");
    const reader = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      name =
        (
          await reader.question(
            "Project servers: " +
              available.join(", ") +
              "\nServer to record [receipt-files]: ",
          )
        ).trim() || sample;
    } finally {
      reader.close();
    }
  }
  name ??= sample;
  if (!valid(name)) throw Error("Invalid server name");
  if (name === sample && available.includes(name))
    throw Error("Project already defines receipt-files");
  const original = command(project, name);
  const dir = state(project, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const pem = join(dir, "signer.pem");
  if (!existsSync(pem)) {
    const pair = generateKeyPairSync("ed25519");
    writeFileSync(
      pem,
      pair.privateKey.export({ type: "pkcs8", format: "pem" }),
      { flag: "wx", mode: 0o600 },
    );
    writeFileSync(
      join(dir, "signer.pub"),
      pair.publicKey.export({ type: "spki", format: "pem" }),
      { flag: "wx" },
    );
  }
  if (!existsSync(join(dir, "signer.pub")))
    throw Error("Missing public key in " + dir);
  const result = spawnSync(
    "claude",
    [
      "mcp",
      "add",
      "--scope",
      "local",
      name,
      "--",
      process.execPath,
      process.argv[1],
      "claude-server",
      project,
      name,
      hash(JSON.stringify(original)),
    ],
    { cwd: project, stdio: "ignore", timeout: 20000 },
  );
  if (result.status !== 0)
    throw Error(
      "Could not add server. Check Claude Code installation and existing local registrations. No existing registration was replaced.",
    );
  console.log("Restart Claude Code in", project);
  if (name === sample)
    console.log(
      "Ask Claude to use receipt-files to list " +
        original.at(-1) +
        " and read checks.csv.",
    );
  console.log("Signed receipts and signer.pub:", dir);
  console.log(
    "Remove from this project with: claude mcp remove --scope local " + name,
  );
}
export function launch([project, name, digest]: string[]) {
  const original = command(project, name);
  if (hash(JSON.stringify(original)) !== digest)
    throw Error(
      "Server changed. Remove the local registration and run init again.",
    );
  const dir = state(project, name);
  return [
    "--key",
    join(dir, "signer.pem"),
    "--out",
    join(dir, randomUUID() + ".json"),
    "--actor",
    "claude-code",
    "--scope",
    "stdio:" + name,
    "--",
    ...original,
  ];
}
