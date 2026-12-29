import { secure } from "./auth.js";

type Metadata = Record<string, unknown>;

async function metadata(
  url: URL,
  registration?: object,
  initial?: string,
): Promise<Metadata | undefined> {
  const response = await fetch(url, {
    method: registration ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(10000),
    headers: {
      Accept: "application/json",
      ...(registration && initial
        ? { Authorization: "Bearer " + initial }
        : {}),
      ...(registration ? { "Content-Type": "application/json" } : {}),
    },
    body: registration ? JSON.stringify(registration) : undefined,
  });
  if (!registration && response.status === 404) {
    await response.body?.cancel();
    return;
  }
  if (
    response.status !== (registration ? 201 : 200) ||
    response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
      "application/json"
  ) {
    await response.body?.cancel();
    throw Error();
  }
  const data = await response.json();
  if (!data || typeof data !== "object" || Array.isArray(data)) throw Error();
  return data;
}

async function first(urls: URL[]) {
  for (const url of urls) {
    const result = await metadata(url);
    if (result) return result;
  }
  throw Error();
}

// Keep endpoints on an explicitly trusted origin. Metadata alone cannot
// authorize a network request to an unrelated host.
function trusted(value: unknown, origin: string) {
  if (typeof value !== "string") throw Error();
  const url = new URL(value);
  secure(url);
  if (url.origin !== origin) throw Error();
  return url;
}

export async function discover(resource: URL, pinned?: URL) {
  secure(resource);
  if (pinned) secure(pinned);
  try {
    const probe = await fetch(resource, {
      redirect: "error",
      headers: { Accept: "text/event-stream" },
      signal: AbortSignal.timeout(10000),
    });
    const challenge =
      probe.status === 401 ? probe.headers.get("www-authenticate") : null;
    await probe.body?.cancel();
    const hint = challenge?.match(/\bresource_metadata\s*=\s*"([^"]+)"/i)?.[1];
    const root = resource.origin + "/.well-known/oauth-protected-resource";
    const paths =
      resource.pathname === "/" ? [root] : [root + resource.pathname, root];
    const info = await first(
      hint ? [trusted(hint, resource.origin)] : paths.map((p) => new URL(p)),
    );
    if (
      info.resource !== resource.href ||
      !Array.isArray(info.authorization_servers)
    )
      throw Error();
    const issuers = info.authorization_servers;
    const issuer = pinned
      ? issuers.find(
          (value) =>
            typeof value === "string" && new URL(value).href === pinned.href,
        )
      : issuers[0];
    const base = trusted(issuer, pinned?.origin ?? resource.origin);
    if (base.search) throw Error();
    const path = base.pathname === "/" ? "" : base.pathname;
    const locations = [
      base.origin + "/.well-known/oauth-authorization-server" + path,
      base.origin + "/.well-known/openid-configuration" + path,
    ];
    if (path)
      locations.push(
        base.origin +
          path.replace(/\/$/, "") +
          "/.well-known/openid-configuration",
      );
    const server = await first(locations.map((p) => new URL(p)));
    if (
      server.issuer !== issuer ||
      !Array.isArray(server.code_challenge_methods_supported) ||
      !server.code_challenge_methods_supported.includes("S256")
    )
      throw Error();
    return {
      issuer: base.href,
      authorize: trusted(server.authorization_endpoint, base.origin),
      endpoint: trusted(server.token_endpoint, base.origin),
      revocation:
        server.revocation_endpoint === undefined
          ? undefined
          : trusted(server.revocation_endpoint, base.origin),
      registration:
        server.registration_endpoint === undefined
          ? undefined
          : trusted(server.registration_endpoint, base.origin),
    };
  } catch {
    throw Error(
      "OAuth discovery failed. Check resource metadata, trusted issuer and S256 support.",
    );
  }
}

export async function register(
  url: URL,
  redirect: string,
  scope?: string,
  initial?: string,
) {
  try {
    const result = await metadata(
      url,
      {
        client_name: "mcp-receipt",
        application_type: "native",
        redirect_uris: [redirect],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope,
      },
      initial,
    );
    if (
      !result ||
      typeof result.client_id !== "string" ||
      !result.client_id.trim() ||
      result.client_secret !== undefined ||
      result.token_endpoint_auth_method !== "none" ||
      !Array.isArray(result.redirect_uris) ||
      !result.redirect_uris.includes(redirect)
    )
      throw Error();
    return result.client_id;
  } catch {
    throw Error("Public OAuth client registration failed.");
  }
}
