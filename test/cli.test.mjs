import { createInterface } from "node:readline";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const call = (id, name = "lookup") => ({
  jsonrpc: "2.0",
  method: "tools/call",
  id,
  params: { name, arguments: { q: "private text" } },
});
const reply = (id, result) => ({ jsonrpc: "2.0", id, result });
function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), "receipt-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  function run(args, input = "", status = 0, env = process.env) {
    const r = spawnSync(process.execPath, [cli, ...args], {
      cwd,
      input,
      env,
      encoding: "utf8",
      timeout: 8000,
    });
    assert.equal(r.status, status, r.stderr || r.error?.message);
    return r;
  }
  run(["keygen", "--key", "key.pem", "--public", "pub.pem"]);
  function record(messages, responses, extra = [], status = 0) {
    const output = responses.map((m) => JSON.stringify(m) + "\n").join("");
    const input = messages.map((m) => JSON.stringify(m) + "\n").join("");
    const server =
      'let text="";process.stdin.on("data",s=>text+=s).on("end",()=>{if(text!==' +
      JSON.stringify(input) +
      ")process.exit(8);process.stdout.write(" +
      JSON.stringify(output) +
      ");process.exitCode=" +
      status +
      "})";
    const result = run(
      [
        "wrap",
        "--key",
        "key.pem",
        "--actor",
        "alice",
        "--scope",
        "docs",
        "--out",
        "receipt.json",
        ...extra,
        "--",
        process.execPath,
        "-e",
        server,
      ],
      input,
      status,
    );
    assert.equal(result.stdout, output);
    return JSON.parse(readFileSync(join(cwd, "receipt.json")));
  }
  function verify(receipt, flags = [], status = 0) {
    writeFileSync(join(cwd, "check.json"), JSON.stringify(receipt));
    return run(
      ["verify", "check.json", "--public", "pub.pem", ...flags],
      "",
      status,
    );
  }
  return { run, cwd, record, verify };
}

test("keygen protects the private key and refuses to replace it", (t) => {
  const { run, cwd } = setup(t);
  const path = join(cwd, "key.pem");
  assert.equal(statSync(path).mode & 0o077, 0);
  const original = readFileSync(path);
  run(["keygen", "--key", "key.pem", "--public", "second.pem"], "", 1);
  assert.deepEqual(readFileSync(path), original);
});

test("stdio forwards traffic and matches out-of-order replies by typed ID, in call order", (t) => {
  const { record, verify } = setup(t);
  const r = record(
    [
      { jsonrpc: "2.0", method: "tools/list", id: 0 },
      call(1),
      call("1", "other"),
    ],
    [
      reply(0, { tools: [] }),
      reply("1", { isError: true }),
      reply(1, { content: [] }),
    ],
    ["--raw"],
  );
  assert.deepEqual(
    r.events.map((e) => [e.tool, e.status, e.output]),
    [
      ["lookup", "ok", { content: [] }],
      ["other", "tool-error", { isError: true }],
    ],
  );
  assert.equal(r.events[0].arguments.q, "private text");
  assert.equal(r.events[1].previous, r.events[0].hash);
  assert.equal(r.actor, "alice");
  verify(r, ["--scope", "docs", "--allow", "lookup,other"]);
  assert.match(verify(r, ["--allow", "lookup"], 1).stderr, /step 2/i);
  assert.match(verify(r, ["--scope", "other"], 1).stderr, /scope/i);
});

test("redacts both directions and preserves cancellation, errors and lost responses on server failure", (t) => {
  const { record, verify } = setup(t);
  const r = record(
    [
      call(1),
      call(2),
      call(3),
      {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 2 },
      },
    ],
    [{ jsonrpc: "2.0", id: 1, error: { code: -1, message: "private reply" } }],
    [],
    3,
  );
  assert.doesNotMatch(JSON.stringify(r), /private/);
  assert.match(r.events[0].arguments.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(
    r.events.map((e) => e.status),
    ["rpc-error", "cancel-requested", "incomplete"],
  );
  assert.equal(r.exitCode, 3);
  verify(r);
});

test("rejects edits, reordering, truncation, changed context, wrong signer and extra fields", (t) => {
  const { record, verify, run } = setup(t);
  const r = record([call(1), call(2)], [reply(1, {}), reply(2, {})], ["--raw"]);
  verify(r);
  const edited = structuredClone(r);
  edited.events[1].arguments.q = "modified";
  assert.match(verify(edited, [], 1).stderr, /step 2/i);
  verify({ ...r, events: r.events.toReversed() }, [], 1);
  verify({ ...r, events: r.events.slice(0, 1) }, [], 1);
  verify({ ...r, actor: "bob" }, [], 1);
  verify({ ...r, unbound: true }, [], 1);
  run(["keygen", "--key", "second.pem", "--public", "second.pub"]);
  run(["verify", "receipt.json", "--public", "second.pub"], "", 1);
});

test("a server ignoring EOF cannot keep a receipt open forever", (t) => {
  const { run, cwd, verify } = setup(t);
  const server = "process.stdin.resume(); setInterval(()=>{},1000)";
  run(
    [
      "wrap",
      "--key",
      "key.pem",
      "--out",
      "receipt.json",
      "--scope",
      "docs",
      "--actor",
      "alice",
      "--grace-ms",
      "250",
      "--",
      process.execPath,
      "-e",
      server,
    ],
    JSON.stringify(call(1)) + "\n",
    1,
  );
  const r = JSON.parse(readFileSync(join(cwd, "receipt.json")));
  assert.equal(r.exitCode, 1);
  assert.equal(r.events[0].status, "incomplete");
  verify(r);
});

test("policy checks fail closed for an empty allowlist and distinguish integrity from complete success", (t) => {
  const { record, verify } = setup(t);
  const r = record([call(1), call(2)], [reply(1, { isError: true })]);
  verify(r);
  assert.match(verify(r, ["--require-success"], 1).stderr, /step 1/);
  assert.match(verify(r, ["--allow", ""], 1).stderr, /step 1/);
});

async function httpRun(t, messages, handle, flags = [], onLine) {
  const { cwd, verify } = setup(t);
  const server = createServer(async (req, res) => {
    if (req.url === "/token") {
      assert.equal(req.method, "POST");
      assert.equal(req.headers.authorization, undefined);
      assert.equal(req.headers["mcp-session-id"], undefined);
      assert.equal(req.headers["last-event-id"], undefined);
      assert.match(
        req.headers["content-type"],
        /^application\/x-www-form-urlencoded/,
      );
      let body = "";
      for await (const chunk of req) body += chunk;
      const fields = Object.fromEntries(new URLSearchParams(body));
      assert.equal(fields.resource, "http://" + req.headers.host + "/mcp");
      assert.equal(fields.grant_type, "refresh_token");
      assert.equal(fields.client_id, "test-client");
      return handle({ method: "refresh", fields }, res, req.headers);
    }
    assert.equal(req.url, "/mcp");
    if (req.method !== "POST") {
      assert.ok(["GET", "DELETE"].includes(req.method));
      return handle({ method: req.method }, res, req.headers);
    }
    assert.equal(req.headers["content-type"], "application/json");
    assert.match(req.headers.accept, /application\/json.*text\/event-stream/);
    let body = "";
    for await (const chunk of req.setEncoding("utf8")) body += chunk;
    handle(JSON.parse(body), res, req.headers);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const child = spawn(
    process.execPath,
    [
      cli,
      "wrap",
      "--key",
      "key.pem",
      "--out",
      "receipt.json",
      "--actor",
      "alice",
      "--scope",
      "docs",
      "--http",
      `http://127.0.0.1:${server.address().port}/mcp`,
      ...flags.map((flag) =>
        flag === "TOKEN_URL"
          ? `http://127.0.0.1:${server.address().port}/token`
          : flag,
      ),
    ],
    {
      cwd,
      env: {
        ...process.env,
        TEST_MCP_TOKEN: "secret-abc.123",
        TEST_REFRESH: "refresh+secret/1=",
      },
      timeout: 8000,
      killSignal: "SIGKILL",
    },
  );
  const closed = once(child, "close");
  let output = "",
    stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    output += chunk;
    if (output.includes("\n")) onLine?.(child);
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  for (const message of messages)
    child.stdin.write(JSON.stringify(message) + "\n");
  if (!onLine) child.stdin.end();
  const [code] = await closed;
  assert.notEqual(code, null, stderr);
  server.close();
  server.closeAllConnections();
  const receipt = JSON.parse(readFileSync(join(cwd, "receipt.json")));
  assert.equal(receipt.exitCode, code);
  verify(receipt);
  return { receipt, verify, output, stderr };
}

test("HTTP negotiates a session and forwards JSON and fragmented SSE in reply order", async (t) => {
  const version = "2025-11-25";
  const init = reply(0, { protocolVersion: version });
  const progress = { jsonrpc: "2.0", method: "notifications/progress" };
  const first = reply(1, { text: "private café" });
  const second = reply("1", { text: "private JSON" });
  let initialized = false;
  let stream, json;
  const { receipt, verify, output } = await httpRun(
    t,
    [
      { jsonrpc: "2.0", id: 0, method: "initialize", params: init.result },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      call(1),
      call("1"),
    ],
    (message, res, headers) => {
      if (message.id === 0) {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Mcp-Session-Id": "private-session",
        });
        return res.end(JSON.stringify(init));
      }
      assert.equal(headers["mcp-session-id"], "private-session");
      assert.equal(headers["mcp-protocol-version"], version);
      if (message.method === "DELETE") return res.writeHead(405).end();
      if (message.method === "notifications/initialized") {
        initialized = true;
        return res.writeHead(202).end();
      }
      assert.ok(initialized);
      assert.deepEqual(message, call(message.id));
      if (message.id === 1) stream = res;
      else json = res;
      if (!stream || !json) return;
      json.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
      });
      json.end(JSON.stringify(second));
      stream.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
      });
      const bytes = Buffer.from(
        `: ping\r\nid: 3\r\ndata:\r\n\r\ndata: ${JSON.stringify(progress)}\r\n\r\ndata: {\ndata: ${JSON.stringify(first).slice(1)}\n\n`,
      );
      const split = bytes.indexOf("é") + 1;
      stream.write(bytes.subarray(0, split));
      setTimeout(() => stream.write(bytes.subarray(split)), 30);
      // Deliberately leave the stream open after its terminal reply.
    },
  );
  const replies = output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(replies[0], init);
  assert.ok(
    replies.findIndex((r) => r.id === "1") <
      replies.findIndex((r) => r.id === 1),
  );
  assert.deepEqual(
    replies.filter((r) => r.id !== "1"),
    [init, progress, first],
  );
  assert.deepEqual(
    replies.find((r) => r.id === "1"),
    second,
  );
  assert.deepEqual(
    receipt.events.map((e) => e.id),
    [1, "1"],
  );
  assert.doesNotMatch(JSON.stringify(receipt), /private/);
  verify(receipt, ["--require-success", "--allow", "lookup"]);
});

test("HTTP relays cancellation before a socket drops mid-event", async (t) => {
  let stream;
  const cancel = {
    jsonrpc: "2.0",
    method: "notifications/cancelled",
    params: { requestId: 1 },
  };
  const { receipt, verify } = await httpRun(
    t,
    [call(1)],
    (message, res) => {
      if (message.method === "tools/call") {
        stream = res;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          'data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\ndata: {"id":1',
        );
      } else {
        assert.deepEqual(message, cancel);
        res.writeHead(202).end();
        stream.destroy();
      }
    },
    [],
    (child) => child.stdin.end(JSON.stringify(cancel) + "\n"),
  );
  assert.equal(receipt.exitCode, 1);
  assert.equal(receipt.events[0].status, "cancel-requested");
  verify(receipt, ["--require-success"], 1);
});

for (const mode of ["truncated", "timeout", "wrong ID", "HTTP error"]) {
  test("HTTP signs an incomplete call on " + mode, async (t) => {
    const { receipt, verify, output, stderr } = await httpRun(
      t,
      [call(1)],
      (_, res) => {
        if (mode === "HTTP error") return res.writeHead(503).end("private");
        if (mode === "wrong ID")
          return res
            .writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify(reply("1", {})));
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("data: " + JSON.stringify(reply(1, {})) + "\n");
        if (mode === "truncated") res.end();
      },
      ["--grace-ms", "500"],
    );
    assert.equal(output, "");
    assert.doesNotMatch(stderr, /private/);
    assert.equal(receipt.exitCode, 1);
    assert.equal(receipt.events[0].status, "incomplete");
    verify(receipt, ["--require-success"], 1);
  });
}

test("HTTP raw mode retains a JSON-RPC error and distinguishes it from transport failure", async (t) => {
  const error = { code: -32602, message: "private reply" };
  const { receipt, verify } = await httpRun(
    t,
    [call(1)],
    (_, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, error }));
    },
    ["--raw"],
  );
  assert.equal(receipt.exitCode, 0);
  assert.equal(receipt.events[0].status, "rpc-error");
  assert.deepEqual(receipt.events[0].output, error);
  assert.equal(receipt.events[0].arguments.q, "private text");
  verify(receipt, ["--require-success"], 1);
});

const initialize = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: { protocolVersion: "2025-11-25" },
};
function startSession(res) {
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Mcp-Session-Id": "test-session",
  });
  res.end(JSON.stringify(reply(0, initialize.params)));
}

test("authenticated recovery discards a partial frame, skips replay and deletes once", async (t) => {
  const steps = [];
  const progress = {
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: { progress: 1 },
  };
  const result = reply(1, { text: "recovered" });
  const frame = (id, msg) =>
    `id: ${id}\ndata: ${msg ? JSON.stringify(msg) : ""}\n\n`;
  const { receipt, output, stderr, verify } = await httpRun(
    t,
    [initialize, call(1)],
    (msg, res, h) => {
      steps.push(msg.method);
      assert.equal(h.authorization, "Bearer secret-abc.123");
      if (msg.method === "initialize") return startSession(res);
      assert.equal(h["mcp-session-id"], "test-session");
      assert.equal(
        h["mcp-protocol-version"],
        initialize.params.protocolVersion,
      );
      if (msg.method === "DELETE") return res.writeHead(204).end();
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (msg.method === "tools/call") {
        res.write(
          "retry: 1\n" + frame("A", progress) + 'id: B\ndata: {"partial":',
        );
        return setTimeout(() => res.destroy(), 50);
      }
      assert.equal(h.accept, "text/event-stream");
      const cursor = h["last-event-id"];
      if (cursor === "A") return res.end(frame("A", progress) + frame("B"));
      assert.equal(cursor, "B");
      res.end(frame("A", progress) + frame("C", result) + frame("C", result));
    },
    ["--bearer-env", "TEST_MCP_TOKEN", "--raw"],
  );
  assert.deepEqual(steps, ["initialize", "tools/call", "GET", "GET", "DELETE"]);
  assert.deepEqual(
    output
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x)),
    [reply(0, initialize.params), progress, result],
  );
  assert.doesNotMatch(
    JSON.stringify(receipt) + stderr + output,
    /secret-abc|test-session/,
  );
  assert.equal(receipt.events.length, 1);
  assert.deepEqual(receipt.events[0].output, result.result);
  verify(receipt, ["--require-success"]);
});

test("concurrent streams resume independently with typed IDs and one event per call", async (t) => {
  const cursors = [];
  const { receipt, verify } = await httpRun(
    t,
    [call(1), call("1")],
    (msg, res, h) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (msg.method === "tools/call")
        return res.end(`retry: 0\nid: ${typeof msg.id}\ndata:\n\n`);
      const key = h["last-event-id"];
      cursors.push(key);
      res.end(
        `data: ${JSON.stringify(reply(key === "number" ? 1 : "1", { key }))}\n\n`,
      );
    },
    ["--raw"],
  );
  assert.deepEqual(cursors.sort(), ["number", "string"]);
  assert.deepEqual(
    receipt.events.map((e) => [e.id, e.output.key]),
    [
      [1, "number"],
      ["1", "string"],
    ],
  );
  verify(receipt, ["--require-success"]);
});

for (const mode of ["exhausted", "unauthorized", "teardown"]) {
  test("HTTP failure preserves signed call state on " + mode, async (t) => {
    const steps = [];
    const { receipt, verify, stderr } = await httpRun(
      t,
      [initialize, call(1)],
      (msg, res, h) => {
        steps.push(msg.method);
        if (msg.method === "initialize") return startSession(res);
        assert.equal(h["mcp-session-id"], "test-session");
        if (msg.method === "DELETE")
          return res.writeHead(mode === "teardown" ? 500 : 204).end();
        if (mode === "teardown")
          return res
            .writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify(reply(1, {})));
        if (msg.method === "GET" && mode === "unauthorized")
          return res.writeHead(401).end("secret-abc.123");
        res
          .writeHead(200, { "Content-Type": "text/event-stream" })
          .end("id: prime\nretry: 1\ndata:\n\n");
      },
      ["--bearer-env", "TEST_MCP_TOKEN"],
    );
    const count = mode === "exhausted" ? 3 : mode === "unauthorized" ? 1 : 0;
    assert.deepEqual(steps, [
      "initialize",
      "tools/call",
      ...Array(count).fill("GET"),
      "DELETE",
    ]);
    assert.equal(receipt.exitCode, 1);
    assert.deepEqual(
      receipt.events.map((e) => e.status),
      [mode === "teardown" ? "ok" : "incomplete"],
    );
    assert.doesNotMatch(stderr + JSON.stringify(receipt), /secret-abc/);
    verify(receipt, ["--require-success"], 1);
  });
}

test("a reset during GET retries the same cursor without another tool POST", async (t) => {
  const steps = [];
  const { receipt, verify } = await httpRun(t, [call(1)], (msg, res, h) => {
    steps.push(msg.method);
    if (msg.method === "tools/call")
      return res
        .writeHead(200, { "Content-Type": "text/event-stream" })
        .end("retry: 1\nid: start\ndata:\n\n");
    assert.equal(h["last-event-id"], "start");
    if (steps.length === 2) return res.destroy();
    res
      .writeHead(200, { "Content-Type": "text/event-stream" })
      .end("data: " + JSON.stringify(reply(1, {})) + "\n\n");
  });
  assert.deepEqual(steps, ["tools/call", "GET", "GET"]);
  assert.equal(receipt.events.length, 1);
  verify(receipt, ["--require-success"]);
});

test("bearer auth rejects missing secrets and insecure remote URLs before reserving output", (t) => {
  const { run, cwd } = setup(t);
  const args = [
    "wrap",
    "--key",
    "key.pem",
    "--out",
    "receipt.json",
    "--actor",
    "alice",
    "--scope",
    "docs",
    "--bearer-env",
    "MCP_RECEIPT_MISSING_TEST_TOKEN",
    "--http",
  ];
  assert.match(
    run([...args, "http://remote.invalid/mcp"], "", 1).stderr,
    /HTTPS/,
  );
  assert.match(
    run([...args, "https://remote.invalid/mcp"], "", 1).stderr,
    /invalid bearer token/,
  );
  assert.throws(() => statSync(join(cwd, "receipt.json")), { code: "ENOENT" });
});

const grantFlags = [
  "--refresh-env",
  "TEST_REFRESH",
  "--token-url",
  "TOKEN_URL",
  "--client-id",
  "test-client",
];
const oauthFlags = [...grantFlags, "--bearer-env", "TEST_MCP_TOKEN"];
const secrets = /secret-abc|refresh\+secret|rotated-secret|access-secret/;
function issue(res, n, ttl = 3600) {
  res.writeHead(200, { "Content-Type": "application/json" }).end(
    JSON.stringify({
      access_token: "access-secret-" + n,
      refresh_token: "rotated-secret-" + n,
      token_type: "Bearer",
      expires_in: ttl,
    }),
  );
}
function expire(res) {
  res
    .writeHead(401, { "WWW-Authenticate": 'Bearer error="invalid_token"' })
    .end("secret-abc.123");
}
function sse(res, text) {
  res.writeHead(200, { "Content-Type": "text/event-stream" }).end(text);
}

test("OAuth rotates twice across interrupted streams without replaying the tool POST", async (t) => {
  const steps = [];
  let rotations = 0;
  const { receipt, verify, output, stderr } = await httpRun(
    t,
    [initialize, call(1)],
    (msg, res, h) => {
      steps.push(msg.method);
      if (msg.method === "refresh") {
        assert.equal(
          msg.fields.refresh_token,
          rotations ? "rotated-secret-1" : "refresh+secret/1=",
        );
        return issue(res, ++rotations);
      }
      assert.equal(
        h.authorization,
        rotations
          ? "Bearer access-secret-" + rotations
          : "Bearer secret-abc.123",
      );
      if (msg.method === "initialize") return startSession(res);
      assert.equal(h["mcp-session-id"], "test-session");
      if (msg.method === "DELETE") return res.writeHead(204).end();
      if (msg.method === "tools/call")
        return sse(res, "retry: 0\nid: first\ndata:\n\nid: partial\ndata: {");
      const cursor = h["last-event-id"];
      if (cursor === "first") {
        if (!rotations) return expire(res);
        return sse(
          res,
          'id: second\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n',
        );
      }
      assert.equal(cursor, "second");
      if (rotations === 1) return expire(res);
      return sse(
        res,
        'id: second\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\nid: done\ndata: ' +
          JSON.stringify(reply(1, { text: "done" })) +
          "\n\n",
      );
    },
    [...oauthFlags, "--raw"],
  );
  assert.deepEqual(steps, [
    "initialize",
    "tools/call",
    "GET",
    "refresh",
    "GET",
    "GET",
    "refresh",
    "GET",
    "DELETE",
  ]);
  assert.equal(output.trim().split("\n").length, 3);
  assert.equal(receipt.events.length, 1);
  assert.deepEqual(receipt.events[0].output, { text: "done" });
  assert.doesNotMatch(JSON.stringify(receipt) + stderr + output, secrets);
  verify(receipt, ["--require-success"]);
});

test("simultaneous expired resumes share one OAuth refresh", async (t) => {
  let posts = 0,
    exchanges = 0;
  const rejected = [];
  const { receipt, verify, stderr } = await httpRun(
    t,
    [call(1), call(2)],
    (msg, res, h) => {
      if (msg.method === "tools/call") {
        posts++;
        return sse(res, `retry: 0\nid: ${msg.id}\ndata:\n\n`);
      }
      if (msg.method === "refresh") return issue(res, ++exchanges);
      if (h.authorization === "Bearer secret-abc.123") {
        rejected.push(res);
        if (rejected.length === 2) rejected.forEach(expire);
        return;
      }
      assert.equal(h.authorization, "Bearer access-secret-1");
      const id = Number(h["last-event-id"]);
      sse(res, "data: " + JSON.stringify(reply(id, { id })) + "\n\n");
    },
    oauthFlags,
  );
  assert.equal(posts, 2);
  assert.equal(exchanges, 1);
  assert.deepEqual(
    receipt.events.map((e) => e.id),
    [1, 2],
  );
  assert.doesNotMatch(JSON.stringify(receipt) + stderr, secrets);
  verify(receipt, ["--require-success"]);
});

test("expires_in triggers refresh before resuming and raw token echoes force hashing", async (t) => {
  const steps = [];
  let exchanges = 0;
  const { receipt, verify, stderr } = await httpRun(
    t,
    [call(1)],
    (msg, res, h) => {
      steps.push(msg.method);
      if (msg.method === "refresh") return issue(res, ++exchanges, 1);
      if (msg.method === "tools/call") {
        assert.equal(h.authorization, "Bearer access-secret-1");
        return sse(res, "id: start\nretry: 1100\ndata:\n\n");
      }
      assert.equal(h.authorization, "Bearer access-secret-2");
      sse(
        res,
        "data: " +
          JSON.stringify(
            reply(1, { echo: "access-secret-1 rotated-secret-2" }),
          ) +
          "\n\n",
      );
    },
    [...grantFlags, "--raw"],
  );
  assert.deepEqual(steps, ["refresh", "tools/call", "refresh", "GET"]);
  assert.equal(receipt.raw, false);
  assert.ok(receipt.events[0].output.sha256);
  assert.doesNotMatch(JSON.stringify(receipt) + stderr, secrets);
  verify(receipt, ["--require-success"]);
});

for (const mode of [
  "failed exchange",
  "rejected refresh result",
  "unauthorized tool",
]) {
  test("OAuth signs one incomplete call on " + mode, async (t) => {
    const steps = [];
    const { receipt, verify, stderr, output } = await httpRun(
      t,
      [call(1)],
      (msg, res) => {
        steps.push(msg.method);
        if (msg.method === "tools/call") {
          if (mode === "unauthorized tool") return expire(res);
          return sse(res, "retry: 0\nid: start\ndata:\n\n");
        }
        if (msg.method === "refresh") {
          if (mode === "failed exchange")
            return res.writeHead(400).end("refresh+secret/1=");
          return issue(res, 1);
        }
        expire(res);
      },
      [...oauthFlags, "--raw"],
    );
    assert.deepEqual(
      steps,
      mode === "unauthorized tool"
        ? ["tools/call"]
        : mode === "failed exchange"
          ? ["tools/call", "GET", "refresh"]
          : ["tools/call", "GET", "refresh", "GET"],
    );
    assert.equal(receipt.exitCode, 1);
    assert.deepEqual(
      receipt.events.map((e) => e.status),
      ["incomplete"],
    );
    assert.doesNotMatch(JSON.stringify(receipt) + stderr + output, secrets);
    verify(receipt, ["--require-success"], 1);
  });
}

test("OAuth handles expiry at initialize and DELETE without repeating the completed call", async (t) => {
  const steps = [];
  let exchanges = 0;
  const { receipt, verify, stderr } = await httpRun(
    t,
    [initialize, call(1)],
    (msg, res, h) => {
      steps.push(msg.method);
      if (msg.method === "refresh") return issue(res, ++exchanges);
      if (msg.method === "initialize")
        return exchanges === 0 ? expire(res) : startSession(res);
      assert.equal(h.authorization, "Bearer access-secret-" + exchanges);
      assert.equal(h["mcp-session-id"], "test-session");
      if (msg.method === "DELETE")
        return exchanges === 1 ? expire(res) : res.writeHead(204).end();
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(reply(1, {})));
    },
    oauthFlags,
  );
  assert.deepEqual(steps, [
    "initialize",
    "refresh",
    "initialize",
    "tools/call",
    "DELETE",
    "refresh",
    "DELETE",
  ]);
  assert.equal(receipt.events.length, 1);
  assert.doesNotMatch(JSON.stringify(receipt) + stderr, secrets);
  verify(receipt, ["--require-success"]);
});

test("refresh configuration rejects insecure token endpoints before output creation", (t) => {
  const { run, cwd } = setup(t);
  const result = run(
    [
      "wrap",
      "--key",
      "key.pem",
      "--out",
      "receipt.json",
      "--actor",
      "alice",
      "--scope",
      "docs",
      "--http",
      "https://remote.invalid/mcp",
      "--refresh-env",
      "TEST_REFRESH",
      "--token-url",
      "http://remote.invalid/token",
      "--client-id",
      "client",
    ],
    "",
    1,
    { ...process.env, TEST_REFRESH: "sample-token" },
  );
  assert.match(result.stderr, /HTTPS/);
  assert.throws(() => statSync(join(cwd, "receipt.json")), { code: "ENOENT" });
});

const wrapArgs = [
  "wrap",
  "--key",
  "key.pem",
  "--out",
  "receipt.json",
  "--actor",
  "alice",
  "--scope",
  "docs",
  "--raw",
];
const verifyArgs = ["verify", "receipt.json", "--public", "pub.pem"];

test("SIGKILL during OAuth SSE preserves a signed result and unresolved call without replay", async (t) => {
  const { cwd, run, verify } = setup(t);
  const file = join(cwd, "receipt.json");
  const requests = [];
  const snapshots = [];
  let child;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    if (req.url === "/token") {
      requests.push("refresh");
      return issue(res, 1, 120);
    }
    const { id } = JSON.parse(body);
    requests.push(id);
    snapshots.push(readFileSync(file, "utf8"));
    if (id === 1) {
      res.setHeader("Content-Type", "application/json");
      // This credential was unknown at startup. The client still receives the
      // original tool response, while the checkpoint must contain only hashes.
      return res.end(
        JSON.stringify(reply(1, { echo: "access-secret-1 rotated-secret-1" })),
      );
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write("id: started\ndata:\n\n");
    child.kill("SIGKILL");
  });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = "http://127.0.0.1:" + server.address().port;
  const args = [
    ...wrapArgs,
    "--http",
    base + "/mcp",
    "--refresh-env",
    "TEST_REFRESH",
    "--token-url",
    base + "/token",
    "--client-id",
    "test-client",
  ];
  const env = { ...process.env, TEST_REFRESH: "refresh+secret/1=" };
  child = spawn(process.execPath, [cli, ...args], { cwd, env, timeout: 8000 });
  const closed = once(child, "close");
  let log = "";
  child.stderr.on("data", (chunk) => (log += chunk));
  child.stdin.on("error", () => {});
  child.stdout.once("data", () =>
    child.stdin.write(JSON.stringify(call(2)) + "\n"),
  );
  child.stdin.write(JSON.stringify(call(1)) + "\n");
  assert.deepEqual(await closed, [null, "SIGKILL"]);
  assert.equal(snapshots.length, 2);
  const before = JSON.parse(snapshots[0]);
  verify(before);
  assert.equal(before.events[0].status, "incomplete");
  const saved = readFileSync(file, "utf8");
  const r = JSON.parse(saved);
  assert.equal(saved === snapshots[1], true);
  assert.equal(r.session, before.session);
  assert.equal(r.exitCode, -1);
  assert.equal(r.raw, false);
  assert.deepEqual(
    r.events.map((e) => [e.id, e.status]),
    [
      [1, "ok"],
      [2, "incomplete"],
    ],
  );
  assert.ok(r.events[0].output.sha256 && r.events[1].arguments.sha256);
  assert.equal(statSync(file).mode & 0o077, 0);
  const recovered = run(verifyArgs);
  assert.match(recovered.stdout, /checkpoint/);
  const strict = run([...verifyArgs, "--require-success"], "", 1);
  const restart = run(args, JSON.stringify(call(2)) + "\n", 1, env);
  assert.ok(readFileSync(file, "utf8") === saved);
  assert.deepEqual(requests, ["refresh", 1, 2]);
  for (const text of [
    ...snapshots,
    log,
    recovered.stdout,
    recovered.stderr,
    strict.stderr,
    restart.stderr,
  ])
    assert.ok(
      !/private text|access-secret|rotated-secret|refresh\+secret/.test(text),
      "credential or payload leaked",
    );
  r.events[1].status = "ok";
  assert.match(verify(r, [], 1).stderr, /Chain mismatch/);
});

for (const [scenario, signal, expected] of [
  ["completed", "SIGINT", 0],
  ["tool-error", "SIGINT", 0],
  ["pending", "SIGINT", 1],
  ["nonzero", "SIGINT", 7],
  ["timeout", "SIGINT", 1],
  ["second interrupt", "SIGINT", 1],
  ["terminated", "SIGTERM", 1],
]) {
  test("stdio client shutdown: " + scenario, async (t) => {
    const { cwd, run } = setup(t);
    const server = `
      const mode = process.argv[1];
      const {appendFileSync} = require("node:fs");
      require("node:readline").createInterface({input:process.stdin})
        .on("line", line => {
          const {id} = JSON.parse(line);
          appendFileSync("dispatches", id+"\\n");
          if (mode === "pending" && id === 2)
            console.log(JSON.stringify({jsonrpc:"2.0",method:"notifications/progress"}));
          else console.log(JSON.stringify({jsonrpc:"2.0",id,result:{value:"private result",isError:mode==="tool-error" && id===2}}));
        })
        .on("close", () => {
          if (mode === "nonzero") process.exitCode=7;
          if (mode === "timeout" || mode === "second interrupt") {
            console.log(JSON.stringify({jsonrpc:"2.0",method:"notifications/stopping"}));
            setInterval(()=>{},1000);
          }
        });
    `;
    const child = spawn(
      process.execPath,
      [
        cli,
        ...wrapArgs.filter((arg) => arg !== "--raw"),
        "--grace-ms",
        scenario === "timeout" ? "100" : "3000",
        "--",
        process.execPath,
        "-e",
        server,
        scenario,
      ],
      { cwd, timeout: 8000, killSignal: "SIGKILL" },
    );
    const closed = once(child, "close");
    let stderr = "";
    child.stderr.on("data", (data) => (stderr += data));
    const lines = createInterface({ input: child.stdout })[
      Symbol.asyncIterator
    ]();
    for (const id of [1, 2]) {
      child.stdin.write(JSON.stringify(call(id)) + "\n");
      const message = JSON.parse((await lines.next()).value);
      if (scenario === "pending" && id === 2)
        assert.equal(message.method, "notifications/progress");
      else assert.equal(message.id, id);
    }
    child.kill(signal);
    if (scenario === "second interrupt") {
      assert.equal(
        JSON.parse((await lines.next()).value).method,
        "notifications/stopping",
      );
      child.kill(signal);
    }
    assert.deepEqual(await closed, [expected, null]);
    const text = readFileSync(join(cwd, "receipt.json"), "utf8");
    assert.doesNotMatch(text + stderr, /private text|private result/);
    assert.equal(readFileSync(join(cwd, "dispatches"), "utf8"), "1\n2\n");
    const r = JSON.parse(text);
    assert.equal(r.exitCode, expected);
    assert.deepEqual(
      r.events.map((e) => [e.id, e.status]),
      [
        [1, "ok"],
        [
          2,
          scenario === "pending"
            ? "incomplete"
            : scenario === "tool-error"
              ? "tool-error"
              : "ok",
        ],
      ],
    );
    run(verifyArgs);
    run(
      [...verifyArgs, "--require-success"],
      "",
      scenario === "completed" ? 0 : 1,
    );
  });
}

test("stdio SIGKILL after a completed response cannot certify a finalized session", async (t) => {
  const { cwd, run } = setup(t);
  const server =
    'process.stdin.once("data",()=>process.stdout.write(' +
    JSON.stringify(
      JSON.stringify(reply(1, { value: "sensitive result" })) + "\n",
    ) +
    "));process.stdin.resume()";
  const child = spawn(
    process.execPath,
    [cli, ...wrapArgs, "--", process.execPath, "-e", server],
    { cwd, timeout: 8000 },
  );
  const closed = once(child, "close");
  const response = once(child.stdout, "data");
  child.stdin.write(JSON.stringify(call(1)) + "\n");
  await response;
  child.kill("SIGKILL");
  assert.deepEqual(await closed, [null, "SIGKILL"]);
  const saved = readFileSync(join(cwd, "receipt.json"), "utf8");
  assert.ok(!/private text|sensitive result/.test(saved));
  const r = JSON.parse(saved);
  assert.equal(r.events[0].status, "ok");
  assert.equal(r.raw, false);
  assert.match(run(verifyArgs).stdout, /checkpoint/);
  assert.match(
    run([...verifyArgs, "--require-success"], "", 1).stderr,
    /not finalized/,
  );
});

test("interruption during atomic replacement preserves the last signed checkpoint and blocks dispatch", (t) => {
  const { cwd, run } = setup(t);
  const hook = join(cwd, "interrupt.mjs");
  writeFileSync(
    hook,
    `import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
const rename=fs.renameSync;
let count=0;
fs.renameSync=(from,to)=>{
  if(to.endsWith("/receipt.json") && ++count===2)process.kill(process.pid,"SIGKILL");
  return rename(from,to);
};
syncBuiltinESMExports();`,
  );
  const server =
    'const fs=require("node:fs");process.stdin.on("data",chunk=>fs.appendFileSync("forwarded",chunk))';
  const input = [call(1), call(2)].map((x) => JSON.stringify(x) + "\n");
  const result = spawnSync(
    process.execPath,
    ["--import", hook, cli, ...wrapArgs, "--", process.execPath, "-e", server],
    { cwd, input: input.join(""), timeout: 8000 },
  );
  assert.equal(result.signal, "SIGKILL");
  assert.equal(readFileSync(join(cwd, "forwarded"), "utf8"), input[0]);
  const r = JSON.parse(readFileSync(join(cwd, "receipt.json")));
  assert.deepEqual(
    r.events.map((e) => [e.id, e.status]),
    [[1, "incomplete"]],
  );
  assert.match(run(verifyArgs).stdout, /checkpoint/);
});

test("known bearer in a tool name cannot enter a checkpoint or diagnostic", async (t) => {
  const { cwd, run } = setup(t);
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    res.writeHead(500).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const credential = "private-bearer-123";
  const child = spawn(
    process.execPath,
    [
      cli,
      ...wrapArgs,
      "--http",
      "http://127.0.0.1:" + server.address().port,
      "--bearer-env",
      "TOKEN",
    ],
    { cwd, env: { ...process.env, TOKEN: credential }, timeout: 8000 },
  );
  let log = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => (log += chunk));
  const closed = once(child, "close");
  child.stdin.end(JSON.stringify(call(1, credential)) + "\n");
  assert.equal((await closed)[0], 1);
  assert.equal(requests, 0);
  const saved = readFileSync(join(cwd, "receipt.json"), "utf8");
  assert.ok(!(log + saved).includes(credential));
  assert.equal(JSON.parse(saved).events.length, 0);
  assert.match(run(verifyArgs).stdout, /checkpoint/);
});

test("failed checkpoint write prevents dispatch and leaves the last signature intact", (t) => {
  const { cwd, run } = setup(t);
  const hook = join(cwd, "disk-full.mjs");
  writeFileSync(
    hook,
    `import fs from "node:fs";
import {syncBuiltinESMExports} from "node:module";
const write=fs.writeFileSync;
fs.writeFileSync=(fd,data,...args)=>{
  if(typeof fd==="number" && String(data).includes('"lookup"')){
    write(fd,data.slice(0,10));
    throw Error("simulated failure with sensitive details");
  }
  return write(fd,data,...args);
};
syncBuiltinESMExports();`,
  );
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      hook,
      cli,
      ...wrapArgs,
      "--",
      process.execPath,
      "-e",
      "process.stdin.pipe(process.stdout)",
    ],
    {
      cwd,
      encoding: "utf8",
      input: JSON.stringify(call(1)) + "\n",
      timeout: 8000,
    },
  );
  assert.equal(child.status, 1);
  assert.equal(child.stdout, "");
  assert.ok(!child.stderr.includes("sensitive details"));
  assert.equal(
    JSON.parse(readFileSync(join(cwd, "receipt.json"))).events.length,
    0,
  );
  assert.match(run(verifyArgs).stdout, /checkpoint/);
});
