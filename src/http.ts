import type { Credentials } from "./auth.js";
import { setTimeout as delay } from "node:timers/promises";
import { createInterface } from "node:readline";
import type { Recorder } from "./receipt.js";

// Only a blank line dispatches an event. Never commit a partial frame at EOF.
async function* events(body: NonNullable<Response["body"]>) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let line = "";
  let afterCR = false;
  let data: string[] = [];
  let id: string | undefined;
  let retry: number | undefined;
  try {
    while (true) {
      // A socket reset is resumable. Decode and protocol errors are fatal.
      const { value, done } = await reader
        .read()
        .catch(() => ({ done: true, value: undefined }));
      if (done) return;
      for (const char of decoder.decode(value, { stream: true })) {
        const skip = afterCR && char === "\n";
        afterCR = char === "\r";
        if (skip) continue;
        if (!afterCR && char !== "\n") {
          line += char;
          continue;
        }
        if (!line) {
          yield { id, retry, payload: data.join("\n") };
          data = [];
          id = retry = undefined;
        } else {
          const colon = line.indexOf(":");
          const field = colon < 0 ? line : line.slice(0, colon);
          const value =
            colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
          if (field === "data") data.push(value);
          if (field === "id" && !value.includes("\0")) id = value;
          if (field === "retry" && /^\d+$/.test(value)) retry = Number(value);
        }
        line = "";
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function bridgeHttp(
  url: URL,
  recorder: Recorder,
  grace: number,
  auth?: Credentials,
) {
  const controller = new AbortController();
  const { signal } = controller;
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();
  const ids = new Set<string | number>();
  let session: string | null = null;
  let version: string | undefined;
  let ready = Promise.resolve();

  function stop() {
    controller.abort();
    input.close();
    process.stdin.pause();
  }

  function headers() {
    const result = new Headers({
      Accept: "application/json, text/event-stream",
    });
    if (session) result.set("Mcp-Session-Id", session);
    if (version) result.set("MCP-Protocol-Version", version);
    return result;
  }

  async function send(
    method: "GET" | "POST" | "DELETE",
    headers: Headers,
    signal: AbortSignal,
    body?: string,
    initialize = false,
  ) {
    const generation = await auth?.authorize(headers, signal);
    const request = () =>
      fetch(url, { method, headers, signal, body, redirect: "manual" }).catch(
        (error) => {
          if (method === "GET" && !signal.aborted) return undefined;
          throw error;
        },
      );
    const response = await request();
    // An unauthorized tool POST may already have side effects. Never replay it.
    if (
      response?.status !== 401 ||
      !auth?.canRefresh ||
      (method === "POST" && !initialize)
    )
      return response;
    await response.body?.cancel();
    await auth.authorize(headers, signal, generation);
    return request();
  }

  async function post(message: Record<string, unknown>) {
    const { id, method } = message;
    const request = method !== undefined && id !== undefined;
    const postHeaders = headers();
    postHeaders.set("Content-Type", "application/json");
    const response = await send(
      "POST",
      postHeaders,
      signal,
      JSON.stringify(message),
      method === "initialize",
    );
    if (!response) throw Error("Missing HTTP response");
    if (!request && response.status === 202) {
      await response.body?.cancel();
      return;
    }
    if (!request || !response.ok || !response.body)
      throw Error("Unexpected HTTP response");

    if (method === "initialize")
      session = response.headers.get("Mcp-Session-Id");

    function forward(reply: Record<string, unknown>) {
      signal.throwIfAborted();
      const terminal = reply.method === undefined;
      if (terminal) {
        if (reply.id !== id || "result" in reply === "error" in reply)
          throw Error("Invalid response");
        if (method === "initialize" && "result" in reply) {
          const result = reply.result as { protocolVersion: string };
          if (typeof result.protocolVersion !== "string")
            throw Error("Missing version");
          version = result.protocolVersion;
        }
      }
      recorder.observe("server", reply);
      process.stdout.write(JSON.stringify(reply) + "\n");
      return terminal;
    }

    const mime = response.headers
      .get("content-type")
      ?.split(";")[0]
      .trim()
      .toLowerCase();
    if (mime === "application/json") {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(
        await response.arrayBuffer(),
      );
      if (forward(JSON.parse(text))) return;
    } else if (mime === "text/event-stream") {
      // Each POST owns its cursor. Never repeat a potentially mutating POST.
      const seen = new Set<string>();
      let cursor = "";
      let retry = 250;
      let stream = response.body;
      let attempts = 0;
      while (true) {
        for await (const event of events(stream)) {
          signal.throwIfAborted();
          if (event.retry !== undefined) retry = event.retry;
          if (event.id !== undefined) {
            if (event.id && seen.has(event.id)) continue;
            cursor = event.id;
            if (cursor) seen.add(cursor);
          }
          if (event.payload && forward(JSON.parse(event.payload))) return;
        }
        if (!cursor || retry > 2147483647) break;
        const resume = headers();
        resume.set("Accept", "text/event-stream");
        resume.set("Last-Event-ID", cursor);
        let next: Response | undefined;
        while (!next && attempts < 3) {
          attempts++;
          await delay(retry, undefined, { signal });
          next = await send("GET", resume, signal);
        }
        if (
          !next?.ok ||
          !next.body ||
          next.headers
            .get("content-type")
            ?.split(";")[0]
            .trim()
            .toLowerCase() !== "text/event-stream"
        )
          throw Error("Cannot resume stream");
        stream = next.body;
      }
    }
    throw Error("Missing response");
  }

  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  process.stdout.on("error", stop);
  input.on("error", stop);
  await new Promise<void>((resolve) => {
    input.once("close", resolve);
    input.on("line", (line) => {
      if (signal.aborted) return;
      try {
        const message = JSON.parse(line);
        recorder.observe("client", message);
        const { id, method } = message;
        const request = method !== undefined && id !== undefined;
        if (request) {
          if (ids.has(id)) throw Error("Duplicate request");
          ids.add(id);
        }
        // Serialize the handshake, then let cancellations and client replies
        // travel while other POST streams are still open.
        const task = ready
          .then(() => {
            signal.throwIfAborted();
            return post(message);
          })
          .catch(stop)
          .finally(() => {
            pending.delete(task);
            if (request) ids.delete(id);
          });
        pending.add(task);
        if (method === "initialize" || method === "notifications/initialized")
          ready = task;
      } catch {
        stop();
      }
    });
  });
  const timer = setTimeout(stop, grace);
  await Promise.all(pending);
  clearTimeout(timer);
  // Cleanup has its own deadline even if the original requests were aborted.
  if (session) {
    try {
      const result = await send(
        "DELETE",
        headers(),
        AbortSignal.timeout(Math.min(grace, 3000)),
      );
      if (!result) throw Error();
      await result.body?.cancel();
      if (!result.ok && ![404, 405].includes(result.status)) throw Error();
    } catch {
      console.error("HTTP session teardown failed.");
      return 1;
    }
  }
  if (signal.aborted) {
    console.error(
      "HTTP bridge interrupted or invalid MCP response. Receipt may be incomplete.",
    );
    return 1;
  }
  return 0;
}
