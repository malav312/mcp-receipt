# Record Claude Code calls

Use Node.js 24 on macOS or Linux, run `npm ci --ignore-scripts` here once and sign in to Claude Code. From this checkout, run the following command.

```sh
npm run setup:claude
```

Setup registers a local server for this project using the Claude CLI. With no project servers, you get `receipt-files`, a read-only filesystem server confined to the sample folder. Restart Claude Code here and paste the prompt printed by setup. Approve the read if asked. Exit Claude to finalize the receipt.

## Read the evidence

Copy the directory printed after **Signed receipts and signer.pub** into `DIR`. Pick the receipt for your session. Claude may also open connections that make no tool calls.

```sh
DIR="/replace/with/the/printed/directory"
ls -t "$DIR"/*.json
node dist/cli.js inspect "$DIR/<filename>.json" --public "$DIR/signer.pub"
```

The wrapper hashes arguments and replies. You can see tool names, status and timing. The actor is a label. For certified identities and disclosed results, try the [sales example](sales.md). Keep `signer.pem` private. Share only the selected JSON and the public key, and confirm the public key independently.

## Use an existing project

```sh
npm run setup:claude -- --project /path/to/project --server reports
```

Omit `--server` for an interactive choice from the project's `.mcp.json`. Review the chosen server first. Setup runs trusted local code with your permissions. It preserves the server's capabilities, including writes. It accepts plain stdio definitions with `command`, optional `args` and optional `type`. For HTTP, substitutions or explicit environment settings, [configure the wrapper directly](guide.md).

The local entry takes precedence over the same project name. Setup leaves the shared file unchanged and pins the selected command and arguments. It cannot detect changes to an executable's contents. Re-register after changing the command or moving this checkout. Each connection gets a new receipt under `~/.mcp-receipt`, with a signing key per project and server.

To undo, run this in the target project, substituting the registered server name. Existing keys and receipts remain on disk.

```sh
claude mcp remove --scope local receipt-files
```

To run the live test against a temporary project, use `npm run test:claude-setup`. Add `-- --existing` to exercise a sample project definition. Both use your Claude login and remove the test registration afterward.
