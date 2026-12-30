# mcp-receipt

[![CI](https://github.com/malav312/mcp-receipt/actions/workflows/ci.yml/badge.svg)](https://github.com/malav312/mcp-receipt/actions/workflows/ci.yml)

**Signed receipts for AI tool calls.** Put this TypeScript wrapper between an MCP client and its tool server. A reviewer can check the recorded calls and selectively disclosed results offline, including after a crash.

## Try it in your terminal

Which files did the agent read before reporting a failed build check? Run the [official MCP filesystem server](https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem) on two synthetic files and inspect the evidence. The default run uses a local client. No model account, container or API key is needed.

Use **Node.js 24** and npm on macOS or Linux. The CLI supports Node 22 too, but the pinned filesystem server requires 24. Clone with an account that has access to the private repository.

```sh
git clone https://github.com/malav312/mcp-receipt.git
cd mcp-receipt
npm ci --ignore-scripts
npm start
```

![Terminal inspector showing the actual directory listing and both disclosed file reads](docs/terminal.gif)

1. Press **D** on call 01 to see the directory listing.
2. Press **↓**, then **D** to read [checks.csv](demo/files/checks.csv). The parser failed one check. The exporter passed all 15.
3. Press **↓**, then **D** again to read [release.txt](demo/files/release.txt). This was Juniper build 418 in staging.
4. Press **J** for event metadata or **Q** to quit. The terminal prints the evidence directory before opening the inspector. Use `npm run demo` for plain output.

Expect three successful MCP calls, **42 checks passed and 1 failed** in the sample data, and rejection of an edited disclosure. The failed check belongs to the CSV. Both reads succeeded.

## Run the same task through Claude Code

With Claude Code installed, authenticated and available as `claude`, run this from the same checkout. This optional command uses your Claude account and sends the synthetic file contents and temporary paths to the model. The default demo stays local.

```sh
npm run demo:claude
```

The [demo script](demo/filesystem.mjs) creates a fresh, temporary MCP configuration for this invocation. It disables built-in tools and preapproves only `list_directory` and `read_text_file` on the demo server. It asks Claude to list the directory once, read each file once and identify the failing service. Both clients use the same server with `--read-only --confine-roots` and read-only copies of the two files. No changes to your regular Claude configuration are needed.

The script checks the signed calls, paths and returned contents against the fixtures and prints a summary computed from the checked data. It verifies the tool evidence, not the model's prose. Claude may read the files in either order. Missing, extra or repeated calls fail the demo. If the run fails, check `claude auth status`, MCP permissions and Node 24. A fresh run always creates new keys and files.

## Verify the demo offline

Copy the path printed after **Evidence** into `DIR`. The directory contains only the signed receipt, a presentation that discloses the three text outputs, a public key and a standalone verifier. The demo removes its private working directory, signing key and encrypted vault during normal cleanup.

```sh
DIR="/replace/with/the/printed/mcp-evidence-directory"

node "$DIR/verifier.mjs" "$DIR/receipt.json" --public "$DIR/signer.pub" \\
  --scope filesystem:read --allow list_directory,read_text_file --require-success

node "$DIR/verifier.mjs" "$DIR/results.json" --public "$DIR/signer.pub" \\
  --scope filesystem:read --allow list_directory,read_text_file --require-success \\
  --require-field /0/output/content/0/text \\
  --require-field /1/output/content/0/text \\
  --require-field /2/output/content/0/text

node dist/cli.js inspect "$DIR/results.json" --public "$DIR/signer.pub"
```

Look for `Verified 3 calls`, `server exit 0` and three `ok` rows. The second verification also checks the disclosed values against their signed commitments. The paths stay private. The demo checks the exact call count and paths before discarding the vault. The verifier's allowlist alone does not enforce either.

**Label only** means the actor is self-reported. **No proof** means no external witness was used. A demo key bundled with its receipt is convenient for testing. For real evidence, obtain the trusted public key independently.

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

Run `npm run viewer` and open [127.0.0.1:4317](http://127.0.0.1:4317). To change the port, run `PORT=4321 npm run viewer`. Stop it with Ctrl+C. The browser opens a separate pantry sample. To inspect the filesystem run, choose **Open receipt** and select `results.json` and `signer.pub` from the evidence directory. [See the browser walkthrough](docs/guide.md#check-the-interactive-inspector).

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
| `npm run demo` | Local filesystem demo with strict verification and an edited disclosure |
| `npm run demo:claude` | The same filesystem task using your Claude Code login |
| `npm run demo:crash` | Pantry inspector with a real interrupted call. Press **C** for the checkpoint, **T** to tamper, **R** to restore |
| `npm run demo:pantry` | Four pantry calls followed by rejection of an edited copy at step 3 |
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
