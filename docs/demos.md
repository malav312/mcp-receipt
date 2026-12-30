# Reproduce the demos

Use **Node.js 24** on macOS or Linux. Run `npm ci --ignore-scripts` in the checkout first. Each demo starts with a fresh signing key.

## PostgreSQL

[Trace the $610 sales total](postgres.md) with `npm run demo:postgres`. Add `-- --claude` to run the same queries with Claude Code.

## Filesystem with Claude Code

With Claude Code installed, authenticated and available as `claude`, run this from the same checkout. This optional command uses your Claude account and sends the synthetic file contents and temporary paths to the model. The default demo stays local.

```sh
npm run demo:claude
```

The [demo script](../demo/filesystem.mjs) creates a fresh, temporary MCP configuration for this invocation. It disables built-in tools and preapproves only `list_directory` and `read_text_file` on the demo server. It asks Claude to list the directory once, read each file once and identify the failing service. Both clients use the same server with `--read-only --confine-roots` and read-only copies of the two files. No changes to your regular Claude configuration are needed.

The script checks the signed calls, paths and returned contents against the fixtures and prints a summary computed from the checked data. It verifies the tool evidence, not the model's prose. Claude may read the files in either order. Missing, extra or repeated calls fail the demo. If the run fails, check `claude auth status`, MCP permissions and Node 24. A fresh run always creates new keys and files.

## Verify filesystem evidence offline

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

The inspector verifies the file before opening it and focuses on unresolved calls first. It hides raw payloads, even in the JSON view. Revealed values are visible to terminal recorders. Use the [disclose command](../TRUST.md) to prepare a presentation from a vault. Redirected output or a dumb terminal gets a plain verification summary. Use `verify --require-success` for automation that must reject incomplete calls.

### Optional web inspector

Run `npm run viewer` and open [127.0.0.1:4317](http://127.0.0.1:4317). To change the port, run `PORT=4321 npm run viewer`. Stop it with Ctrl+C. The browser opens a separate pantry sample. To inspect the filesystem run, choose **Open receipt** and select `results.json` and `signer.pub` from the evidence directory. [See the browser walkthrough](guide.md#check-the-interactive-inspector).

## Test and verify

| Command | What to look for |
| --- | --- |
| `npm test` | Local tests of tampering, SIGKILL recovery, replay protection, disclosure, terminal navigation and the viewer API |
| `npm run demo` | Local filesystem demo with strict verification and an edited disclosure |
| `npm run demo:claude` | The same filesystem task using your Claude Code login |
| `npm run demo:github` | [Read-only GitHub review](github.md) with Claude Code |
| `npm run demo:crash` | Pantry inspector with a real interrupted call. Press **C** for the checkpoint, **T** to tamper, **R** to restore |
| `npm run demo:pantry` | Four pantry calls followed by rejection of an edited copy at step 3 |
| `npm run demo:trust` | A certified disclosure and witness proof, with a portable example directory |
| `npm run bench` | Direct, signed and selectively disclosable stdio timings on your machine |

A reviewer only needs Node.js, the single built file `dist/verifier.mjs`, the evidence and independently trusted public keys. For an ordinary receipt, run

```sh
node dist/verifier.mjs receipt.json --public worker.pub --require-success
```

Omit `--require-success` to inspect a signed checkpoint or failed session. For certified or anchored evidence, follow the [trust guide](../TRUST.md). GitHub Actions also builds a standalone verifier artifact.
