# mcp-receipt

**Verify what an AI agent saw before you act on its answer.**

An agent says a release is ready. Did it read the right build report? Did it check the latest commit? Put `mcp-receipt` between the agent and its MCP server. It signs the requests and replies so a teammate can verify them offline, even after the branch moves.

## Try it in your terminal

From a fresh checkout, use Node.js 24 and npm on macOS or Linux. No account needed.

```sh
npm ci --ignore-scripts
npm start
```

![Inspecting the directory listing and two file reads in the terminal](docs/terminal.gif)

Press **↓** then **D** to reveal [checks.csv](demo/files/checks.csv). The tool call succeeded, but the report shows **one failed parser check**. Press **↓** then **D** again to identify the build. Press **Q** to quit.

## Run with Claude Code

| Command | Question the receipt helps answer |
| --- | --- |
| `npm run demo:claude` | Which files did Claude read before summarizing the build? |
| `npm run demo:github` | Which commit and files did Claude see on GitHub? |

Both use your Claude Code login. The [read-only GitHub demo](docs/github.md) also needs `gh auth login`, `curl` and `tar`. It defaults to the public `octocat/Hello-World` repository. Private repositories require an explicit choice.

## Check a receipt offline

Set `DIR` to the **Evidence** directory printed by a demo.

```sh
node "$DIR/verifier.mjs" "$DIR/results.json" --public "$DIR/signer.pub" --require-success
```

A signature proves what the wrapper recorded. It cannot establish that the agent's conclusion was correct. For real reviews, get the signer's public key through a separate trusted channel.

[Demo guide](docs/demos.md) · [Wrap your server](docs/guide.md) · [Architecture](docs/architecture.md) · [Trust model](TRUST.md) · [Limitations](docs/threat-model.md) · [Benchmarks](docs/benchmarks.md)
