import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { discover, register } from "./discovery.js";
import {
  clientStore,
  clientProfile,
  grantStore,
  secret,
  secure,
} from "./auth.js";

import {
  exchangeCode,
  guardedExchange,
  recoverLogin,
} from "./login-cleanup.js";
type Login = {
  revocation?: URL;
  resource: URL;
  authorize?: URL;
  endpoint?: URL;
  clientId?: string;
  issuer?: URL;
  register?: boolean;
  registrationTokenEnv?: string;
  registrationScope?: string;
  path: string;
  keyName: string;
  actor: string;
  scope: string;
  oauthScope?: string;
};
class AccessDenied extends Error {}
const random = () => randomBytes(32).toString("base64url");

type Ready = Login & { clientId: string; authorize: URL; endpoint: URL };
async function browserCode(
  options: Ready,
  challenge: string,
  server: ReturnType<typeof createServer>,
  host: string,
) {
  const state = random();
  const launch = "/start/" + random();
  const origin = "http://" + host;
  const redirect = origin + "/callback";
  const url = new URL(options.authorize);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: options.clientId,
    redirect_uri: redirect,
    resource: options.resource.href,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  if (options.oauthScope) url.searchParams.set("scope", options.oauthScope);
  if (options.oauthScope?.split(" ").includes("offline_access"))
    url.searchParams.set("prompt", "consent");
  const code = await new Promise<string>((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error()), 180000);
    server.once("close", () => clearTimeout(timeout));
    let launched = false,
      finished = false;
    server.on("request", (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Connection", "close");
      if (req.method !== "GET" || req.headers.host !== host || finished)
        return res.writeHead(400).end("Invalid request.");
      if (!launched && req.url === launch) {
        launched = true;
        return res.writeHead(302, { Location: url.href }).end();
      }
      if (!launched || !req.url?.startsWith("/callback?"))
        return res.writeHead(404).end();
      const query = new URLSearchParams(req.url.slice("/callback?".length));
      if (query.getAll("state").length !== 1 || query.get("state") !== state)
        return res.writeHead(400).end("Invalid state.");
      finished = true;
      if (query.get("error") === "access_denied" && !query.has("code")) {
        res.end("Authorization declined. You can close this window.");
        reject(
          new AccessDenied(
            "OAuth authorization declined. Run login again to retry.",
          ),
        );
        return;
      }
      const code = query.get("code");
      if (query.has("error") || query.getAll("code").length !== 1 || !code) {
        res.writeHead(400).end("Authorization failed.");
        reject(Error());
        return;
      }
      res.end("Authorization received. Return to the terminal.");
      resolve(code);
    });
    // Only a single-use loopback URL goes to the OS. Do not pass secrets
    // from the CLI environment through to a new browser process.
    const env: NodeJS.ProcessEnv = {};
    for (const name of [
      "PATH",
      "HOME",
      "USER",
      "DISPLAY",
      "WAYLAND_DISPLAY",
      "XDG_RUNTIME_DIR",
      "DBUS_SESSION_BUS_ADDRESS",
      "XDG_CURRENT_DESKTOP",
    ])
      if (name !== options.keyName && name !== options.registrationTokenEnv)
        env[name] = process.env[name];
    const opener = spawn(
      process.platform === "darwin" ? "open" : "xdg-open",
      [origin + launch],
      { env, stdio: "ignore" },
    );
    opener.on("error", reject);
    opener.on("exit", (status) => {
      if (status !== 0) reject(Error());
    });
    opener.unref();
  });
  return { code, redirect };
}

export async function login(options: Login) {
  const {
    resource,
    authorize,
    endpoint,
    clientId,
    path,
    actor,
    scope,
    keyName,
    issuer,
  } = options;
  secure(resource);
  const key = secret(keyName);
  if (!key) throw Error("Missing refresh store key");
  if (clientId !== undefined && (!clientId.trim() || options.register))
    throw Error("Choose --client-id or --register");
  if (
    options.registrationTokenEnv !== undefined &&
    (!issuer || !options.register || options.registrationTokenEnv === keyName)
  )
    throw Error(
      "An initial access token requires --register, --issuer and a separate environment variable",
    );
  if (options.registrationScope !== undefined && !options.register)
    throw Error("--registration-scope requires --register");
  const server = createServer();
  async function bind(port = 0) {
    server.listen(port, "127.0.0.1");
    try {
      await once(server, "listening");
    } catch {
      throw Error(
        "Cannot bind OAuth callback. Free the registered loopback port and retry login.",
      );
    }
    const address = server.address();
    if (!address || typeof address === "string")
      throw Error("Missing callback address");
    return address.port;
  }
  const start = (settings: Ready, port: number) =>
    authorizeGrant(settings, key, server, "127.0.0.1:" + port);
  try {
    if (authorize || endpoint || options.revocation) {
      if (!authorize || !endpoint || !clientId || issuer)
        throw Error(
          "Explicit login requires --authorize-url, --token-url and --client-id",
        );
      return await start(
        { ...options, authorize, endpoint, clientId },
        await bind(),
      );
    }
    const provider = await discover(resource, issuer);
    if (provider.authorize.search)
      throw Error("Expected a query-free authorization URL");
    const cache = clientStore(path, key, resource, actor, scope);
    await cache.exclusive(async (saved) => {
      let id = clientId;
      let port: number;
      if (saved) {
        const profile = clientProfile(saved);
        if (
          profile.issuer !== provider.issuer ||
          profile.endpoint !== provider.endpoint.href ||
          (id && id !== profile.clientId)
        )
          throw Error("OAuth client profile changed. Use a separate store.");
        id = profile.clientId;
        // Some providers require the exact redirect URI used during registration.
        port = await bind(profile.callbackPort);
      } else {
        port = await bind();
        const dynamic = !id;
        if (!id) {
          if (!options.register || !provider.registration)
            throw Error(
              "Supply --client-id or use --register with a server supporting dynamic registration",
            );
          let initial: string | undefined;
          if (options.registrationTokenEnv !== undefined) {
            initial = secret(options.registrationTokenEnv);
            if (
              !initial ||
              initial === key ||
              !/^[A-Za-z0-9._~+/-]+=*$/.test(initial)
            )
              throw Error("Missing or invalid registration token");
          }
          id = await register(
            provider.registration,
            "http://127.0.0.1:" + port + "/callback",
            options.registrationScope ?? options.oauthScope,
            initial,
          );
        }
        cache.save(
          JSON.stringify({
            issuer: provider.issuer,
            endpoint: provider.endpoint.href,
            clientId: id,
            callbackPort: dynamic ? port : undefined,
          }),
        );
      }
      await start(
        {
          ...options,
          authorize: provider.authorize,
          revocation: provider.revocation,
          endpoint: provider.endpoint,
          clientId: id,
        },
        port,
      );
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function authorizeGrant(
  options: Ready,
  key: string,
  server: ReturnType<typeof createServer>,
  host: string,
) {
  const { resource, authorize, endpoint, clientId, path, actor, scope } =
    options;
  if (options.revocation) {
    secure(options.revocation);
    if (options.revocation.origin !== endpoint.origin)
      throw Error("Revocation requires the token endpoint origin");
  }
  secure(authorize);
  secure(endpoint);
  if (authorize.origin !== endpoint.origin || authorize.search)
    throw Error(
      "Use a query-free authorization URL on the token endpoint origin",
    );
  const store = grantStore(
    path,
    key,
    resource,
    endpoint,
    clientId,
    actor,
    scope,
  );
  const config = {
    path,
    key,
    identity: [resource.href, endpoint.href, clientId, actor, scope],
    clientId,
    endpoint: endpoint.href,
    revoke: options.revocation?.href ?? "",
  };
  await store.login(async (current, commit) => {
    try {
      await recoverLogin(config, current);
    } catch {
      throw Error(
        "Cannot finish OAuth cleanup. Check the revocation endpoint and retry login.",
      );
    }
    console.error(
      "Complete authorization in your browser within three minutes.",
    );
    try {
      const verifier = random();
      const challenge = createHash("sha256")
        .update(verifier)
        .digest("base64url");
      const { code, redirect } = await browserCode(
        options,
        challenge,
        server,
        host,
      );
      const form = {
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: redirect,
        code_verifier: verifier,
        resource: resource.href,
      };
      if (config.revoke) await guardedExchange({ ...config, form }, commit);
      else {
        const { refresh } = await exchangeCode(endpoint.href, form);
        if (!refresh) throw Error();
        commit(refresh);
      }
    } catch (error) {
      if (error instanceof AccessDenied) throw error;
      throw Error(
        "OAuth login failed. Check browser consent, client settings and refresh token support.",
      );
    }
  });
  console.error("Login complete. Encrypted refresh token saved.");
}
