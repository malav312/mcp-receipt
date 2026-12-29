import { fork } from "node:child_process";
import { secure, validateTokens } from "./auth.js";
import { RefreshStore } from "./refresh-store.js";

export type Exchange = {
  path: string;
  key: string;
  identity: string[];
  endpoint: string;
  revoke: string;
  clientId: string;
  form: Record<string, string>;
};

function journal(config: Pick<Exchange, "path" | "key" | "identity">) {
  return new RefreshStore(
    config.path + ".cleanup",
    config.key,
    ["login-cleanup", ...config.identity],
    new Set(),
  );
}

export async function exchangeCode(
  endpoint: string,
  form: Record<string, string>,
) {
  const response = await fetch(endpoint, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: { Accept: "application/json" },
    body: new URLSearchParams(form),
  });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw Error();
  }
  const tokens = validateTokens(await response.json());
  return { access: tokens.access_token, refresh: tokens.refresh_token };
}

async function revoke(
  endpoint: string,
  clientId: string,
  pair: { access: string; refresh?: string },
) {
  let failed = false;
  for (const [token, token_type_hint] of [
    [pair.access, "access_token"],
    [pair.refresh, "refresh_token"],
  ] as const) {
    if (!token) continue;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        body: new URLSearchParams({
          client_id: clientId,
          token,
          token_type_hint,
        }),
      });
      await response.body?.cancel();
      if (response.status !== 200) failed = true;
    } catch {
      failed = true;
    }
  }
  if (failed) throw Error("OAuth cleanup failed");
}

// A retry must never revoke a grant whose installation already succeeded.
export async function recoverLogin(
  config: Pick<Exchange, "path" | "key" | "identity" | "clientId" | "revoke">,
  current?: string,
) {
  const record = journal(config);
  await record.exclusive(async (saved) => {
    if (!saved) return;
    const pair = JSON.parse(saved);
    if (!pair.refresh || pair.refresh !== current) {
      if (!config.revoke || pair.revoke !== config.revoke)
        throw Error("Revocation endpoint changed");
      await revoke(config.revoke, config.clientId, pair);
    }
    record.clear();
  });
}

// A separate process can finish the HTTP response even when the login CLI
// is killed. It owns the cleanup record until the CLI installs the grant.
export async function receive(config: Exchange) {
  const record = journal(config);
  const grant = new RefreshStore(
    config.path,
    config.key,
    config.identity,
    new Set(),
  );
  await record.exclusive(async (saved) => {
    if (saved || !process.connected) throw Error();
    const pair = await exchangeCode(config.endpoint, config.form);
    try {
      record.save(JSON.stringify({ ...pair, revoke: config.revoke }));
    } catch {
      await revoke(config.revoke, config.clientId, pair);
      throw Error();
    }
    if (pair.refresh && process.connected) {
      await new Promise<void>((resolve) => {
        process.once("disconnect", resolve);
        process.send?.({ refresh: pair.refresh }, (error) => {
          if (error) resolve();
        });
      });
    }
    if (!pair.refresh || !grant.installed(pair.refresh))
      await revoke(config.revoke, config.clientId, pair);
    record.clear();
  });
}

export async function guardedExchange(
  config: Exchange,
  commit: (refresh: string) => void,
) {
  const endpoint = new URL(config.revoke);
  secure(endpoint);
  if (endpoint.origin !== new URL(config.endpoint).origin) throw Error();
  const worker = fork(new URL("./login-worker.js", import.meta.url), [], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    execArgv: [],
    env: {},
    detached: true,
  });
  await new Promise<void>((resolve, reject) => {
    let committed = false;
    worker.once("error", reject);
    worker.once("exit", (code) =>
      code === 0 && committed ? resolve() : reject(Error()),
    );
    worker.once("message", (message) => {
      try {
        const { refresh } = message as { refresh: string };
        if (typeof refresh !== "string" || !refresh) throw Error();
        commit(refresh);
        committed = true;
      } catch {
        /* The helper checks the durable state on disconnect. */
      } finally {
        if (worker.connected) worker.disconnect();
      }
    });
    worker.send(config);
  });
}
