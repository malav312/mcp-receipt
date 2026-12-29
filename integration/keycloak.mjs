import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";

const image = "quay.io/keycloak/keycloak:26.4.7";
const execute = promisify(execFile);
const podman = (args, env = process.env) =>
  execute("podman", args, { env, timeout: 90000, maxBuffer: 4 * 1024 * 1024 });

export async function keycloak(resource, password, secrets, logs, step) {
  const adminPassword = randomBytes(32).toString("hex");
  secrets.add(adminPassword);
  const { stdout } = await podman(
    [
      "run",
      "-d",
      "--pull=missing",
      "--publish",
      "127.0.0.1::8080",
      "--env",
      "KC_BOOTSTRAP_ADMIN_USERNAME=local-admin",
      "--env",
      "KC_BOOTSTRAP_ADMIN_PASSWORD",
      image,
      "start-dev",
      "--http-access-log-enabled=false",
    ],
    { ...process.env, KC_BOOTSTRAP_ADMIN_PASSWORD: adminPassword },
  );
  const id = stdout.trim();
  let paused = false;
  async function resume() {
    if (paused) await podman(["unpause", id]);
    paused = false;
  }
  async function close() {
    try {
      await resume();
      await podman(["stop", "--time", "10", id]);
      const { stdout, stderr } = await podman(["logs", id]);
      logs.push(stdout, stderr);
      if (!(stdout + stderr).includes("Keycloak 26.4.7")) throw Error();
    } finally {
      await podman(["rm", "--force", id]);
    }
  }
  try {
    const port = (await podman(["port", id, "8080/tcp"])).stdout.trim();
    if (!/^127\.0\.0\.1:\d+$/.test(port)) throw Error();
    const base = "http://" + port;
    const issuer = base + "/realms/receipt";
    const master = base + "/realms/master";
    step("Keycloak readiness");
    for (let i = 0; i < 120; i++) {
      const response = await fetch(
        master + "/.well-known/openid-configuration",
        { signal: AbortSignal.timeout(1500) },
      ).catch(() => null);
      await response?.body?.cancel();
      if (response?.ok) break;
      if (i === 119) throw Error();
      await delay(1000);
    }
    step("admin login");
    const auth = await fetch(master + "/protocol/openid-connect/token", {
      method: "POST",
      body: new URLSearchParams({
        client_id: "admin-cli",
        grant_type: "password",
        username: "local-admin",
        password: adminPassword,
      }),
    });
    if (!auth.ok) throw Error();
    const admin = await auth.json();
    secrets.add(admin.access_token);
    if (admin.refresh_token) secrets.add(admin.refresh_token);
    async function configure(path, body, method = "POST") {
      const res = await fetch(base + "/admin/realms" + path, {
        method,
        headers: {
          Authorization: "Bearer " + admin.access_token,
          "Content-Type": "application/json",
        },
        body: body && JSON.stringify(body),
      });
      if (!res.ok) {
        step("Keycloak configuration " + path + " HTTP " + res.status);
        throw Error();
      }
      const text = await res.text();
      return text ? JSON.parse(text) : undefined;
    }
    step("realm setup");
    await configure("", {
      realm: "receipt",
      enabled: true,
      sslRequired: "none",
      accessTokenLifespan: 6,
      revokeRefreshToken: true,
      refreshTokenMaxReuse: 0,
    });
    const resourceSecret = randomBytes(32).toString("hex");
    secrets.add(resourceSecret);
    await configure("/receipt/clients", {
      clientId: "inventory-resource",
      enabled: true,
      publicClient: false,
      secret: resourceSecret,
      standardFlowEnabled: false,
      protocol: "openid-connect",
    });
    async function tokenOperation(path, fields) {
      const response = await fetch(
        issuer + "/protocol/openid-connect/" + path,
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(4000),
          body: new URLSearchParams(fields),
        },
      );
      if (!response.ok) throw Error();
      return response;
    }
    await configure("/receipt/users", {
      username: "disposable",
      firstName: "Local",
      lastName: "Test",
      email: "test@example.invalid",
      emailVerified: true,
      enabled: true,
      credentials: [{ type: "password", temporary: false, value: password }],
    });
    await configure("/receipt/client-scopes", {
      name: "inventory:read",
      protocol: "openid-connect",
      attributes: {
        "include.in.token.scope": "true",
        "display.on.consent.screen": "true",
        "consent.screen.text": "Read inventory",
      },
      protocolMappers: [
        {
          name: "mcp-audience",
          protocol: "openid-connect",
          protocolMapper: "oidc-audience-mapper",
          config: {
            "included.custom.audience": resource,
            "access.token.claim": "true",
          },
        },
      ],
    });
    const scopes = await configure("/receipt/client-scopes", undefined, "GET");
    const scope = scopes.find((s) => s.name === "inventory:read");
    await configure(
      "/receipt/default-default-client-scopes/" + scope.id,
      undefined,
      "PUT",
    );
    const { token } = await configure("/receipt/clients-initial-access", {
      count: 1,
      expiration: 300,
    });
    if (!token) throw Error();
    secrets.add(token);
    const jwks = createRemoteJWKSet(
      new URL(issuer + "/protocol/openid-connect/certs"),
    );
    return {
      issuer,
      token,
      close,
      async pause() {
        await podman(["pause", id]);
        paused = true;
      },
      resume,
      async requireConsent(clientId) {
        // Keep the new tokens valid through both five-second revocation timeouts.
        await configure("/receipt", { accessTokenLifespan: 60 }, "PUT");
        const [client] = await configure(
          "/receipt/clients?clientId=" + encodeURIComponent(clientId),
          undefined,
          "GET",
        );
        if (client?.clientId !== clientId) throw Error();
        await configure(
          "/receipt/clients/" + client.id,
          { ...client, consentRequired: true },
          "PUT",
        );
      },
      async active(value, hint = "access_token") {
        const response = await tokenOperation("token/introspect", {
          client_id: "inventory-resource",
          client_secret: resourceSecret,
          token_type_hint: hint,
          token: value,
        });
        const { active } = await response.json();
        if (typeof active !== "boolean") throw Error();
        return active;
      },
      async revoke(value, kind, clientId) {
        const response = await tokenOperation("revoke", {
          token: value,
          token_type_hint: kind,
          client_id: clientId,
        });
        await response.body?.cancel();
      },
      async accepts(value) {
        try {
          const { payload } = await jwtVerify(value, jwks, {
            issuer,
            audience: resource,
            algorithms: ["RS256"],
          });
          return payload.scope.split(" ").includes("inventory:read");
        } catch {
          return false;
        }
      },
    };
  } catch (e) {
    await close();
    throw e;
  }
}
