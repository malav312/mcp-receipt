# mcp-receipt

[![CI](https://github.com/malav312/mcp-receipt/actions/workflows/ci.yml/badge.svg)](https://github.com/malav312/mcp-receipt/actions/workflows/ci.yml)

**Signed receipts for AI tool calls.** Put this TypeScript wrapper between an MCP client and a tool server. A reviewer can verify the recorded requests and replies offline, even if the wrapper crashed.

Imagine an agent reserves the last item in stock. The connection breaks before the reply arrives. Did the reservation go through? The wrapper saves a signed request before sending it. It can resume a response stream without repeating the tool POST. If the answer never arrives, the receipt says `incomplete`. That is a reason to check the inventory system before retrying.

![The local inspector showing a signed four-call session and a selected tool call](docs/inspector.png)

## Try it in a minute

Use Node.js 22 or 24 and npm on macOS or Linux. The wrapper and viewer have no runtime package dependencies. The demo needs loopback access and generates disposable keys. It requires no account, model, external MCP server or container.

```sh
git clone https://github.com/malav312/mcp-receipt.git
cd mcp-receipt
npm ci
npm start
```

Open [127.0.0.1:4317](http://127.0.0.1:4317). To use another port, run `PORT=4321 npm start`. Stop the inspector with Ctrl+C.

1. Select the first call. Reveal the item and count to verify **tea** and **8**. The order note stays private.
2. Choose **Tamper with call**. The verifier identifies the broken link. **Reset** restores the original evidence.
3. Choose **Simulate crash**. Inspect the fourth call. Its argument survived, but there is no recorded result to reveal.

At startup the demo runs the CLI twice against [a pantry server](demo/server.mjs). It kills one wrapper during its fourth call, pins both receipts with a separate witness, then removes its temporary keys and vaults. Switching views never reissues a tool call. Edits affect an in-memory copy.

**Inspect your own evidence.** Choose **Open receipt** with a receipt or disclosure JSON and a trusted signer public key. Include the authority public key for a certified workload. A witness proof and its public key are optional. The loopback server handles files in memory with a 2 MiB request limit. Keep private keys, vaults and credentials out of the form. [Try the file picker with a generated example](docs/guide.md#check-the-interactive-inspector).

## How it works

```mermaid
flowchart LR
    A["Agent or MCP client"] <-->|stdio| W["Receipt wrapper"]
    W <-->|"stdio or HTTP + SSE"| S["Tool server"]
    W -->|"Sign and sync"| R["Receipt"]
    W -->|"Optional field data"| V["Encrypted vault"]
    V --> D["Selected fields"]
    R --> D
    R -->|"Submit digest"| X["Local witness"]
    D --> P["Offline verifier"]
    X -->|"Signed proof"| P
    R --> P
```

| Engineering question | Implementation |
| --- | --- |
| How can a reviewer detect an edit? | [SHA-256 event chain and Ed25519 signature](src/receipt.ts) over the session metadata, count and root. Replies match typed JSON-RPC IDs. |
| What survives a crash? | [Atomic signed checkpoints](src/checkpoint.ts) before dispatch and before returning results. The verifier distinguishes an unfinished session from a successful one. |
| Can a reviewer see just one field? | [Salted field commitments](src/vault.ts) and an encrypted vault let the holder reveal selected values, including from a stopped checkpoint. |
| What happens when authorization expires? | [Stream resumption](src/http.ts) and [OAuth rotation](src/auth.ts) refresh authorization without replaying the tool POST. Uncertain credentials block reuse. |
| Who signed it, and can history be rewritten? | A separate authority can certify a workload key. A [witness](src/witness.ts) pins one digest per submitted session and provides an inventory for detecting missing receipts. |

**Trust boundary.** A valid signature authenticates what a trusted wrapper recorded. It cannot prove the server’s side effects. An actor name alone is a label. The optional certificate binds a signing key to a workload and scope. The witness needs independently protected keys and storage to resist an operator who controls the recorder.

## Test and verify

| Command | What to look for |
| --- | --- |
| `npm test` | Local tests of tampering, SIGKILL recovery, replay protection, disclosure and the viewer API |
| `npm run demo` | Four verified calls followed by rejection of an edited copy at step 3 |
| `npm run demo:trust` | A certified disclosure and witness proof, with a portable example directory |
| `npm run bench` | Direct, signed and selectively disclosable stdio timings on your machine |

A reviewer only needs Node.js, the single built file `dist/verifier.mjs`, the evidence and independently trusted public keys. For an ordinary receipt, run

```sh
node dist/verifier.mjs receipt.json --public worker.pub --require-success
```

Omit `--require-success` to inspect a signed checkpoint or failed session. For certified or anchored evidence, follow the [trust guide](TRUST.md). GitHub Actions also builds a standalone verifier artifact.

## Design notes

- [Operator guide](docs/guide.md) covers wrapping a server, OAuth configuration, crash recovery and optional [Keycloak tests with Podman](docs/guide.md#keycloak-with-podman).
- [Threat model](docs/threat-model.md) explains what a compromised signer, tool server or filesystem can change.
- [Benchmark results](docs/benchmarks.md) show the cost of durability. One local 900-call run measured median round trips of 13.6 ms with signed checkpoints and 28.3 ms with field disclosure. Offline verification took about 0.3 ms per 60-call receipt. Full snapshots trade simplicity for quadratic cumulative writes as sessions grow.
- [Trust guide](TRUST.md) walks through identity enrollment, field selection, witness submission and auditing.
