import { RefreshStore } from "./refresh-store.js";
type Grant = {
  endpoint: URL;
  clientId: string;
  refresh: string;
  store?: RefreshStore;
  persisted: boolean;
};
const bearer = /^[A-Za-z0-9._~+/-]+=*$/;

export function secure(url: URL) {
  if (
    url.username ||
    url.password ||
    url.hash ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
    )
  )
    throw Error(
      "Authentication requires HTTPS or loopback without URL credentials",
    );
}

export function secret(name: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    throw Error("Invalid environment variable name");
  return process.env[name];
}

export function grantStore(
  path: string,
  key: string,
  resource: URL,
  endpoint: URL,
  clientId: string,
  actor: string,
  scope: string,
  secrets = new Set<string>(),
) {
  return new RefreshStore(
    path,
    key,
    [resource.href, endpoint.href, clientId, actor, scope],
    secrets,
  );
}

export function clientStore(
  path: string,
  key: string,
  resource: URL,
  actor: string,
  scope: string,
) {
  return new RefreshStore(
    path + ".client",
    key,
    ["oauth-client", resource.href, actor, scope],
    new Set(),
  );
}

export function clientProfile(data: string) {
  const { issuer, endpoint, clientId, callbackPort } = JSON.parse(data);
  if (
    typeof issuer !== "string" ||
    typeof endpoint !== "string" ||
    typeof clientId !== "string" ||
    !clientId.trim() ||
    (callbackPort !== undefined &&
      (!Number.isInteger(callbackPort) ||
        callbackPort < 1024 ||
        callbackPort > 65535))
  )
    throw Error("Invalid OAuth client profile");
  return { issuer, endpoint, clientId, callbackPort };
}

export function configureAuth(
  resource: URL | undefined,
  options: {
    "bearer-env"?: string;
    "refresh-env"?: string;
    "refresh-store"?: string;
    "store-key-env"?: string;
    actor?: string;
    scope?: string;
    "token-url"?: string;
    "client-id"?: string;
  },
) {
  const { "bearer-env": name, "refresh-env": refreshName } = options;
  let endpoint = options["token-url"],
    clientId = options["client-id"];
  const path = options["refresh-store"],
    keyName = options["store-key-env"];
  const oauth = [refreshName, endpoint, clientId, path, keyName].some(
    (v) => v !== undefined,
  );
  if (!oauth && name === undefined) return;
  if (!resource) throw Error("Authentication requires --http");
  secure(resource);
  let token: string | undefined;
  if (name !== undefined) {
    token = secret(name);
    if (!token || !bearer.test(token))
      throw Error("Missing or invalid bearer token");
  }
  let grant: Grant | undefined;
  const credentials = new Set<string>();
  if (oauth) {
    if (endpoint === undefined && clientId === undefined && path && keyName) {
      const key = secret(keyName);
      if (!key) throw Error("Missing refresh store key");
      const data = clientStore(
        path,
        key,
        resource,
        options.actor ?? "",
        options.scope ?? "",
      ).load();
      if (!data) throw Error("No discovered OAuth client. Run login first.");
      ({ endpoint, clientId } = clientProfile(data));
    }
    if (!endpoint || !clientId?.trim())
      throw Error("Provide --token-url and --client-id");
    const url = new URL(endpoint);
    secure(url);
    let store: RefreshStore | undefined;
    if (path !== undefined || keyName !== undefined) {
      if (!path || !keyName)
        throw Error("Provide --refresh-store and --store-key-env together");
      const key = secret(keyName);
      if (!key) throw Error("Missing refresh store key");
      if (
        key === token ||
        (refreshName !== undefined && key === secret(refreshName))
      )
        throw Error("Use a separate key for the refresh store");
      credentials.add(key);
      store = grantStore(
        path,
        key,
        resource,
        url,
        clientId,
        options.actor ?? "",
        options.scope ?? "",
        credentials,
      );
    }
    const saved = store?.load();
    const initial = refreshName === undefined ? undefined : secret(refreshName);
    if (initial) credentials.add(initial);
    const refresh = saved ?? initial;
    if (!refresh || !/^[!-~]+$/.test(refresh))
      throw Error(
        "Missing or invalid refresh token. Seed an empty store with --refresh-env.",
      );
    grant = {
      endpoint: url,
      clientId,
      refresh,
      store,
      persisted: saved !== undefined,
    };
  }
  return new Credentials(resource, token, grant, credentials);
}

export class Credentials {
  private generation = 0;
  private expires = Infinity;
  private refreshing?: Promise<void>;

  constructor(
    private resource: URL,
    private token: string | undefined,
    private grant: Grant | undefined,
    readonly secrets: Set<string>,
  ) {
    if (token) this.secrets.add(token);
    if (grant) this.secrets.add(grant.refresh);
  }

  private async exchange(signal: AbortSignal) {
    const grant = this.grant!;
    if (!grant.store) return this.requestToken(grant, signal);
    const store = grant.store;
    try {
      await store.exclusive(async (latest) => {
        if (latest) {
          grant.refresh = latest;
          this.secrets.add(latest);
        } else {
          if (grant.persisted) throw Error();
          store.save(grant.refresh);
        }
        grant.persisted = true;
        signal.throwIfAborted();
        store.begin();
        await this.requestToken(grant, signal);
        store.complete();
      });
    } catch {
      console.error(
        "OAuth exchange or refresh store update failed. Check the store lock and grant before retrying.",
      );
      throw Error("Stored OAuth exchange failed");
    }
  }

  private async requestToken(grant: Grant, signal: AbortSignal) {
    const started = Date.now();
    const response = await fetch(grant.endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      headers: { Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: grant.refresh,
        client_id: grant.clientId,
        resource: this.resource.href,
      }),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw Error("OAuth refresh failed");
    }
    const result = await response.json();
    const { access_token, refresh_token, expires_in } = validateTokens(result);
    this.secrets.add(access_token);
    if (refresh_token) {
      this.secrets.add(refresh_token);
      grant.refresh = refresh_token;
    }
    // A successful response without rotation confirms the original grant.
    grant.store?.save(grant.refresh);
    this.token = access_token;
    this.expires =
      expires_in === undefined ? Infinity : started + expires_in * 1000;
    this.generation++;
  }

  async authorize(headers: Headers, signal: AbortSignal, rejected?: number) {
    if (
      this.grant &&
      (!this.token ||
        this.refreshing ||
        rejected === this.generation ||
        Date.now() >= this.expires)
    ) {
      // Share rotations across streams. A failed exchange stays failed for this run.
      this.refreshing ??= this.exchange(signal);
      await this.refreshing;
      this.refreshing = undefined;
      if (Date.now() >= this.expires) throw Error("Expired OAuth token");
    }
    headers.set("Authorization", "Bearer " + this.token);
    return this.generation;
  }

  get canRefresh() {
    return !!this.grant;
  }
}

export function validateTokens(result: unknown) {
  if (!result || typeof result !== "object")
    throw Error("Invalid OAuth response");
  const { access_token, refresh_token, token_type, expires_in } =
    result as Record<string, unknown>;
  if (
    typeof access_token !== "string" ||
    !bearer.test(access_token) ||
    typeof token_type !== "string" ||
    token_type.toLowerCase() !== "bearer" ||
    (refresh_token !== undefined &&
      (typeof refresh_token !== "string" || !/^[!-~]+$/.test(refresh_token))) ||
    (expires_in !== undefined &&
      (typeof expires_in !== "number" ||
        !Number.isSafeInteger(expires_in) ||
        expires_in <= 0))
  )
    throw Error("Invalid OAuth response");

  return { access_token, refresh_token, expires_in };
}
