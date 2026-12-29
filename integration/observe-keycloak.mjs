import childProcess from "node:child_process";
import fs from "node:fs";
import { resolve } from "node:path";
import { syncBuiltinESMExports } from "node:module";

// Forward test observations over private IPC without exposing them to the
// normal grant handler or enabling preloads in production workers.
const fork = childProcess.fork;
childProcess.fork = function (module, args, options) {
  if (!String(module).endsWith("/login-worker.js"))
    return fork(module, args, options);
  const worker = fork(module, args, {
    ...options,
    execArgv: ["--import", import.meta.url],
    env: { TEST_PAUSE_EXCHANGE: process.env.TEST_PAUSE_EXCHANGE || "" },
  });
  const emit = worker.emit;
  worker.emit = function (event, ...values) {
    if (event === "message" && values[0]?.route) {
      process.send(values[0]);
      return true;
    }
    return emit.call(this, event, ...values);
  };
  return worker;
};
// Fault only the orphaned helper, at the record unlink or the lock release.
// The empty marker identifies the crash point after IPC has disconnected.
const acknowledged = new Set();
const fault = process.env.TEST_PAUSE_EXCHANGE;
if (fault === "before-delete" || fault === "after-delete") {
  const record = resolve("grant.enc.cleanup");
  const unlink = fs.unlinkSync;
  const rename = fs.renameSync;
  let deleted = false;
  function stopHelper() {
    if (
      !process.connected &&
      acknowledged.has("access_token") &&
      acknowledged.has("refresh_token")
    ) {
      fs.writeFileSync(fault, "", { flag: "wx", mode: 0o600 });
      process.kill(process.pid, "SIGKILL");
    }
  }
  fs.unlinkSync = function (path) {
    if (path === record && fault === "before-delete") stopHelper();
    unlink(path);
    if (path === record) deleted = true;
  };
  fs.renameSync = function (from, to) {
    // RefreshStore releases its lock by renaming the directory after fsync.
    if (fault === "after-delete" && deleted && from === record + ".lock")
      stopHelper();
    return rename(from, to);
  };
}
// The first refresh authorizes the POST. The second follows the resume
// GET's 401. Only interrupt that second rotation.
let rotations = 0;
const rotationFault = process.env.TEST_ROTATION;
if (rotationFault === "staged") {
  const rename = fs.renameSync;
  fs.renameSync = function (from, to) {
    if (
      rotations === 2 &&
      from === resolve("grant.enc.next") &&
      to === resolve("grant.enc") &&
      fs.existsSync(to + ".pending")
    )
      process.kill(process.pid, "SIGKILL");
    return rename(from, to);
  };
}
syncBuiltinESMExports();
import { Server } from "node:http";
// Redirect chains bypass Playwright route handlers. Hold the real browser
// callback at the loopback listener, before the CLI sees the code.
if (process.env.TEST_HOLD_CALLBACK) {
  const emit = Server.prototype.emit;
  Server.prototype.emit = function (event, ...args) {
    if (event === "request" && args[0].url.startsWith("/callback?")) {
      const [req, res] = args;
      const url = "http://" + req.headers.host + req.url;
      res.end("Callback held by test", () =>
        process.send({ route: "callback", url }),
      );
      return true;
    }
    return emit.call(this, event, ...args);
  };
}
// Test-only in-memory observation for the parent leak scanner. Never print
// request or response bodies. The CLI still connects directly to Keycloak.
const original = globalThis.fetch;

globalThis.fetch = async (url, options) => {
  const path = new URL(url).pathname;
  const params = options?.body instanceof URLSearchParams ? options.body : null;
  const revoking = path.endsWith("/protocol/openid-connect/revoke");
  // The CLI is gone. The helper has synced its record and still owns the lock.
  if (
    revoking &&
    !process.connected &&
    (process.env.TEST_PAUSE_EXCHANGE === "helper" ||
      (process.env.TEST_PAUSE_EXCHANGE === "between" &&
        acknowledged.has("access_token") &&
        params.get("token_type_hint") === "refresh_token"))
  )
    process.kill(process.pid, "SIGKILL");
  const response = await original(url, options).catch((error) => {
    if (revoking && process.connected)
      process.send({
        route: "unavailable",
        hint: params.get("token_type_hint"),
      });
    throw error;
  });
  if (revoking && !process.connected && response.status === 200)
    acknowledged.add(params.get("token_type_hint"));
  if (revoking && process.connected) {
    process.send({
      route: "revoke",
      status: response.status,
      hint: params.get("token_type_hint"),
      token: params.get("token"),
      clientId: params.get("client_id"),
    });
  }
  const route = path.includes(".well-known/")
    ? "discovery"
    : path.endsWith("/clients-registrations/openid-connect")
      ? "registration"
      : path.endsWith("/protocol/openid-connect/token")
        ? "token"
        : null;
  if (route) {
    const body = await response
      .clone()
      .json()
      .catch(() => ({}));
    process.send({
      route,
      hasAuth: !!options?.headers?.Authorization,
      status: response.status,
      grant: params?.get("grant_type"),
      clientId: params?.get("client_id"),
      code: params?.get("code"),
      code_verifier: params?.get("code_verifier"),
      previous: params?.get("refresh_token"),
      access_token: body.access_token,
      id_token: body.id_token,
      refresh_token: body.refresh_token,
      registration_access_token: body.registration_access_token,
      client_secret: body.client_secret,
      error: [
        "invalid_client_metadata",
        "invalid_redirect_uri",
        "invalid_scope",
        "invalid_grant",
        "invalid_client",
        "invalid_request",
      ].includes(body.error)
        ? body.error
        : undefined,
      method: body.token_endpoint_auth_method === "none",
      redirect: !!body.redirect_uris?.length,
    });
    if (
      rotationFault &&
      params?.get("grant_type") === "refresh_token" &&
      response.status === 200
    ) {
      rotations++;
      if (rotations === 2 && rotationFault === "lost") {
        process.send({ route: "lost-rotation" });
        await new Promise((resolve) => process.once("disconnect", resolve));
      }
    }
    // Pause after the real exchange until the test kills the CLI.
    // Keep the response out of the CLI's storage path at this crash point.
    if (
      process.env.TEST_PAUSE_EXCHANGE &&
      params?.get("grant_type") === "authorization_code"
    ) {
      if (process.connected)
        await new Promise((resolve) => process.once("disconnect", resolve));
    }
  }
  return response;
};
