# mcp-receipt

[![CI](https://github.com/malav312/mcp-receipt/actions/workflows/ci.yml/badge.svg)](https://github.com/malav312/mcp-receipt/actions/workflows/ci.yml)

**Signed receipts for AI tool calls.** Put this TypeScript wrapper between an MCP client and a tool server. A reviewer can verify the recorded requests and replies offline, even if the wrapper crashed.

Imagine an agent reserves the last item in stock. The connection breaks before the reply arrives. Did the reservation go through? The wrapper saves a signed request before sending it. It can resume a response stream without repeating the tool POST. If the answer never arrives, the receipt says `incomplete`. That is a reason to check the inventory system before retrying.

![Terminal recording showing a verified receipt, disclosed stock, an interrupted call and a rejected edit](docs/terminal.gif)

## Try it in your terminal

Use Node.js 22 or 24 and npm on macOS or Linux. The CLI has no runtime package dependencies. Run these commands in an interactive terminal.

```sh
git clone https://github.com/malav312/mcp-receipt.git
cd mcp-receipt
npm ci
npm start
```

1. Press **D** on call 01. The signed disclosure reveals `tea` and a stock count of `8`. The order note stays private.
2. Press **C** to switch to a real crash checkpoint. The inspector selects call 04. Its signature verifies, but the tool's outcome is unknown. Press **D** to see the surviving argument.
3. Press **T** to edit a copy of the selected call. Verification stops at the broken link. Press **R** to restore the original, then **Q** to exit.

Use **↑/↓** to select a call, **Home/End** to jump, **J** to toggle metadata JSON and **PgUp/PgDn** to scroll details. **D** toggles fields already included in a verified disclosure. Changing calls hides them again. Set `NO_COLOR=1` for plain text. Use at least 46 columns by 14 rows, ideally 92×20.

At startup the demo records two sessions against a [local pantry server](demo/server.mjs). It kills one wrapper during its fourth call, anchors both receipts with a temporary loopback witness, then removes the keys and vaults. Switching views never reissues a tool call. **C**, **T** and **R** are demo-only.

## Inspect your own receipt offline

```sh
npm run build
node dist/cli.js inspect receipt.json --public worker.pub
```

Use a separately trusted signer key. For a certified receipt, add `--authority authority.pub`. To check a witness proof, add both `--anchor proof.json --witness witness.pub`. For a ready-made example, run `npm run demo:trust` and use the printed directory as `DIR` below.

```sh
node dist/cli.js inspect "$DIR/show.json" --public "$DIR/worker.pub" \
  --authority "$DIR/authority.pub" --anchor "$DIR/proof.json" --witness "$DIR/witness.pub"
```

The inspector verifies the file before opening it and focuses on unresolved calls first. It hides raw payloads, even in the JSON view. Revealed values are visible to terminal recorders. Use the [disclose command](TRUST.md) to prepare a presentation from a vault. Redirected output or a dumb terminal gets a plain verification summary. Use `verify --require-success` for automation that must reject incomplete calls.

### Optional web inspector

Run `npm run viewer` and open [127.0.0.1:4317](http://127.0.0.1:4317). To change the port, run `PORT=4321 npm run viewer`. Stop it with Ctrl+C. [See the browser walkthrough](docs/guide.md#check-the-interactive-inspector).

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
| `npm test` | Local tests of tampering, SIGKILL recovery, replay protection, disclosure, terminal navigation and the viewer API |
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
