import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

function check(ok) {
  if (!ok) throw Error();
}

// The resource executes the tool only on POST. GET returns its saved result.
// A second POST (even one rejected before execution) fails the scenario.
export function interruptedCall({
  mode,
  id: crashId,
  output,
  privateNote,
  kc,
  clientId,
  dir,
  flags,
  run,
  tokens,
  refreshes,
  grantErrors,
  executedIds,
  step,
}) {
  const expired = mode === "expiry",
    denied = mode === "grant revocation";
  const id = crashId ?? (expired ? 3 : denied ? 5 : 4);
  const rotating = mode === "lost" || mode === "staged";
  const partial = mode === "resuming";
  const completed = mode === "received";
  const interrupted = denied || rotating || partial;
  const issued = tokens.length;
  const progress = {
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: { progressToken: id, progress: 1 },
  };
  const resumed = { ...progress, params: { ...progress.params, progress: 2 } };
  const frame =
    "id: cursor-" + id + "\ndata: " + JSON.stringify(progress) + "\n\n";
  let posts = 0,
    executions = 0,
    gets = 0,
    rejections = 0,
    original;
  const result = {
    jsonrpc: "2.0",
    id,
    result: { content: [{ type: "text", text: "saved-" + id }] },
  };
  const before = refreshes.length;
  const errorsBefore = grantErrors.length;
  const vaultFile = "stream-" + id + ".vault";
  const vault = ["--vault", vaultFile, "--vault-key-env", "VAULT_KEY"];
  const file = "stream-" + id + ".json";
  const fault = rotating
    ? { rotation: mode }
    : crashId
      ? { stopAfter: JSON.stringify(partial ? resumed : result) }
      : undefined;
  async function discloseCheckpoint(receipt) {
    step("offline checkpoint disclosure");
    const originalFile = readFileSync(join(dir, file));
    const encrypted = readFileSync(join(dir, vaultFile));
    const presentation = "show-" + id + ".json";
    const argument = "/0/arguments/item",
      answer = "/0/output/content/0/text";
    const disclose = [
      "disclose",
      file,
      "--public",
      "pub.pem",
      ...vault,
      "--field",
      argument,
    ];
    check(
      await run([
        ...disclose,
        ...(completed ? ["--field", answer] : []),
        "--out",
        presentation,
      ]),
    );
    const doc = JSON.parse(readFileSync(join(dir, presentation)));
    check(
      JSON.stringify(doc.receipt) === JSON.stringify(receipt) &&
        doc.fields.length === (completed ? 2 : 1) &&
        doc.fields[0].value === "tea",
    );
    if (completed) check(doc.fields[1].value === "saved-" + id);
    else {
      const unavailable = "missing-" + id + ".json";
      check(
        await run(
          [...disclose, "--field", answer, "--out", unavailable],
          "",
          1,
        ),
      );
      check(!existsSync(join(dir, unavailable)));
    }
    const inspect = [
      "verify",
      presentation,
      "--public",
      "pub.pem",
      "--require-field",
      argument,
    ];
    check(await run(inspect));
    check(
      await run([...inspect, "--require-field", answer], "", completed ? 0 : 1),
    );
    check(await run([...inspect, "--require-success"], "", 1));
    return { originalFile, encrypted };
  }
  return {
    failed: false,
    async handle(req, res) {
      check(req.url === "/mcp");
      const bearer = req.headers.authorization?.slice(7);
      if (req.method === "POST") {
        posts++;
        step("initial authorization");
        check(
          posts === 1 &&
            (await kc.accepts(bearer)) &&
            (await kc.active(bearer)),
        );
        original = bearer;
        let body = "";
        for await (const chunk of req) body += chunk;
        const call = JSON.parse(body);
        check(call.id === id && call.method === "tools/call");
        if (crashId)
          check(privateNote && call.params.arguments.note === privateNote);
        executions++;
        executedIds.push(call.id);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        // Disconnect mid-frame. The partial event must never advance the cursor.
        res.write(
          "retry: " +
            (expired ? 7000 : 150) +
            "\n" +
            frame +
            'id: partial\ndata: {"id":',
        );
        await delay(75);
        res.destroy();
        return;
      }
      gets++;
      step("resume cursor");
      check(
        req.method === "GET" && req.headers["last-event-id"] === "cursor-" + id,
      );
      if (expired) {
        step("expired token");
        check(!(await kc.accepts(original)) && !(await kc.active(original)));
      } else if (gets === 1) {
        step("revocation");
        check(bearer === original && (await kc.active(original)));
        // Revoke during the first reconnect, before authorizing delivery.
        await kc.revoke(original, "access_token", clientId);
        step("revocation introspection");
        check(!(await kc.active(original)) && (await kc.accepts(original)));
        if (denied) {
          step("revoke refresh grant");
          await kc.revoke(tokens.at(-1), "refresh_token", clientId);
        }
        rejections++;
        step("refresh after 401");
        res
          .writeHead(401, {
            "WWW-Authenticate": 'Bearer error="invalid_token"',
          })
          .end();
        return;
      }
      step("authorize saved result");
      check(
        !denied &&
          !rotating &&
          bearer !== original &&
          (await kc.accepts(bearer)) &&
          (await kc.active(bearer)),
      );
      // Replay progress at the boundary to check downstream deduplication.
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (partial) {
        // One new progress message, followed by a result with no terminating
        // blank line. The client must never checkpoint the unfinished frame.
        res.write(
          frame +
            "id: continued\ndata: " +
            JSON.stringify(resumed) +
            "\n\nid: done\ndata: " +
            JSON.stringify(result) +
            "\n",
        );
        return;
      }
      res.end(frame + "id: done\ndata: " + JSON.stringify(result) + "\n\n");
    },
    async exercise() {
      step("wrap");
      const stdout = [];
      const request = {
        jsonrpc: "2.0",
        method: "tools/call",
        id,
        params: {
          name: "stock",
          arguments: { item: "tea", note: privateNote },
          _meta: { progressToken: id },
        },
      };
      const wrap = [
        "wrap",
        ...flags,
        "--key",
        "sign.pem",
        ...(crashId ? vault : expired ? [] : ["--raw"]),
      ];
      const input = JSON.stringify(request) + "\n";
      const success = await run(
        [...wrap, "--out", file],
        input,
        crashId ? "SIGKILL" : denied ? 1 : 0,
        stdout,
        fault,
      );
      check(!this.failed && success);
      step("request counts");
      check(
        posts === 1 &&
          executions === 1 &&
          gets === (expired || denied || rotating ? 1 : 2) &&
          rejections === (expired ? 0 : 1),
      );
      check(
        refreshes.length === before + 2 &&
          grantErrors.length === errorsBefore + Number(denied),
      );
      if (denied) check(grantErrors.at(-1) === "invalid_grant");
      step("client messages");
      const lines = Buffer.concat(stdout).toString().trim().split("\n");
      check(
        lines.length === (denied || rotating ? 1 : 2) &&
          lines[0] === JSON.stringify(progress),
      );
      if (partial) check(lines[1] === JSON.stringify(resumed));
      else if (!interrupted) check(lines[1] === JSON.stringify(result));
      step("receipt integrity and policy");
      const receipt = JSON.parse(readFileSync(join(dir, file)));
      const [event] = receipt.events;
      check(
        receipt.events.length === 1 &&
          event.id === id &&
          event.status === (interrupted ? "incomplete" : "ok"),
      );
      if (crashId) {
        check(receipt.selective && !receipt.raw && receipt.exitCode === -1);
        check(
          completed
            ? event.finishedAt && event.output.commitments.length === 2
            : event.output === null && event.finishedAt === null,
        );
      } else if (denied)
        check(
          event.output === null &&
            event.finishedAt === null &&
            receipt.exitCode === 1,
        );
      else if (expired) {
        // Sort the fixture keys independently of the wire order.
        check(
          !receipt.raw &&
            event.output.sha256 ===
              createHash("sha256")
                .update(
                  JSON.stringify(result.result, ["content", "text", "type"]),
                )
                .digest("hex"),
        );
      } else
        check(
          receipt.raw &&
            JSON.stringify(event.output) === JSON.stringify(result.result),
        );
      const verify = [
        "verify",
        file,
        "--public",
        "pub.pem",
        "--allow",
        "stock",
      ];
      check(await run(verify));
      check(
        await run(
          [...verify, "--require-success"],
          "",
          denied || crashId ? 1 : 0,
        ),
      );
      if (crashId) {
        step("rotation state after SIGKILL");
        const grant = join(dir, "grant.enc");
        check(
          existsSync(grant) === !rotating &&
            existsSync(grant + ".pending") === rotating &&
            existsSync(grant + ".next") === (mode === "staged") &&
            existsSync(grant + ".lock") === rotating,
        );
        check(
          tokens.length === issued + 2 &&
            refreshes[before] === tokens[issued - 1] &&
            refreshes[before + 1] === tokens[issued],
        );
        for (const suffix of ["", ".pending", ".next"])
          if (existsSync(grant + suffix))
            output.push(readFileSync(grant + suffix));
        const { originalFile, encrypted } = await discloseCheckpoint(receipt);
        step("restart and preserve evidence");
        // Exercise grant recovery with the original request but an occupied
        // receipt path. No new request may reach either server.
        const restart = ["wrap", ...flags, "--key", "sign.pem", "--out"];
        check(await run([...restart, file], input, 1));
        if (mode === "lost") {
          check(await run([...restart, "uncertain.json"], input, 1));
          check(
            existsSync(grant + ".pending") &&
              !existsSync(grant) &&
              !existsSync(join(dir, "uncertain.json")),
          );
        } else check(existsSync(grant) && !existsSync(grant + ".pending"));
        check(!existsSync(grant + ".next") && !existsSync(grant + ".lock"));
        check(
          originalFile.equals(readFileSync(join(dir, file))) &&
            encrypted.equals(readFileSync(join(dir, vaultFile))),
        );
        check(
          !this.failed &&
            posts === 1 &&
            executions === 1 &&
            gets === (rotating ? 1 : 2) &&
            refreshes.length === before + 2,
        );
      }
      if (denied) {
        step("restart after revocation");
        check(existsSync(join(dir, "grant.enc.pending")));
        check(await run([...wrap, "--out", "blocked.json"], input, 1));
        check(
          !existsSync(join(dir, "blocked.json")) &&
            posts === 1 &&
            gets === 1 &&
            executions === 1 &&
            refreshes.length === before + 2,
        );
      }
    },
  };
}
