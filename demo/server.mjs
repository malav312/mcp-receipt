// A local stdio MCP server with one read-only tool and no external services.
import { createInterface } from "node:readline";
const stock = { tea: 8, coffee: 3, cocoa: 5, water: 12 };
const tool = {
  name: "stock",
  description: "Count available items",
  inputSchema: {
    type: "object",
    properties: { item: { type: "string" } },
    required: ["item"],
  },
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const send = (payload) =>
    console.log(JSON.stringify({ jsonrpc: "2.0", id, ...payload }));
  if (method === "initialize")
    send({
      result: {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "pantry", version: "1.0" },
      },
    });
  else if (method === "tools/list") send({ result: { tools: [tool] } });
  else if (method === "tools/call" && params.name === "stock") {
    // A deterministic interruption point for the local inspector. The wrapper
    // has persisted the fourth request but has not received a result.
    if (process.argv.includes("--hold-fourth") && id === 4) {
      console.log(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: { progressToken: id, progress: 1 },
        }),
      );
      continue;
    }
    const item = params.arguments.item;
    send({
      result: {
        content: [
          {
            type: "text",
            text: String(Object.hasOwn(stock, item) ? stock[item] : 0),
          },
        ],
      },
    });
  } else send({ error: { code: -32601, message: "Unknown method" } });
}
