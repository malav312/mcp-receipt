# mcp-receipt

Sign MCP tool calls and verify them offline.

**“Where did the $610 come from?”**

You're about to send the weekly sales update. Claude says you took in **$610**, but the orders in PostgreSQL add up to **$830**. Your teammate asks which orders Claude counted.

`mcp-receipt` sits between Claude and its tools. It signs a record of each tool call and reply. You can share the SQL and the rows Claude saw, even after the orders change. Your teammate can check them without a database login.

In the [PostgreSQL demo](docs/postgres.md), five paid orders total **$610**. The other $220 is $120 pending and $100 refunded. Try changing the paid total to $910 and the signature check fails.

## Try it in your terminal

The quickest start uses two sample files. All you need is Node.js 24 and npm on macOS or Linux. No account or database required.

```sh
git clone https://github.com/malav312/mcp-receipt.git
cd mcp-receipt
npm ci --ignore-scripts
npm start
```

![Inspecting the directory listing and two file reads in the terminal](docs/terminal.gif)

Press **↓** then **D** to reveal [checks.csv](demo/files/checks.csv). The tool call succeeded, but the report shows **one failed parser check**. Press **↓** then **D** again to identify the build. Press **Q** to quit.

## Optional demo with Better Auth and PostgreSQL

```sh
npm run demo:sales
```

Open [the local app](http://127.0.0.1:4391), create a throwaway account and run the analysis. Open **View receipt** to see the three SQL replies tied to your Better Auth account. Change $610 to $910, then verify the original.

You'll need PostgreSQL tools on your PATH. The default uses a local client. Run `npm run demo:sales -- --claude` to have Claude Code make the calls. [How identity and offline verification work](docs/sales.md)

## Set up Claude Code

```sh
npm run setup:claude
```

Restart Claude Code in this checkout and ask it to read `checks.csv` with `receipt-files`. Setup prints the sample path and where to find the signed receipts. [Record an existing project server or undo setup](docs/claude.md)

## Check the sales numbers in the terminal

With `initdb`, `pg_ctl` and `psql` on your PATH, run either command from the same checkout.

```sh
npm run demo:postgres             # Local client, no account needed
npm run demo:postgres -- --claude # Use your Claude Code login
```

The first run installs DBHub. Each run creates a temporary database with nine fictional orders, checks three read-only queries and tests the $910 edit. It ignores your database settings. [See the queries and verify the results](docs/postgres.md).

## Other Claude Code examples

| Command | Question the receipt helps answer |
| --- | --- |
| `npm run demo:claude` | Which files did Claude read before summarizing the build? |
| `npm run demo:github` | Which commit and files did Claude see on GitHub? |

Both use your Claude Code login. The [read-only GitHub demo](docs/github.md) also needs `gh auth login`, `curl` and `tar`. It defaults to the public `octocat/Hello-World` repository. Private repositories require an explicit choice.

## Check a receipt offline

For the terminal demos, set `DIR` to the **Evidence** directory printed at the end.

```sh
node "$DIR/verifier.mjs" "$DIR/results.json" --public "$DIR/signer.pub" --require-success
```

This project is an experimental developer tool. Review the [trust model](TRUST.md) before using it with sensitive data.

A signature proves what the wrapper recorded. It cannot establish that the agent's conclusion was correct. For real reviews, get the signer's public key through a separate trusted channel.

[Demo guide](docs/demos.md) · [Wrap your server](docs/guide.md) · [Architecture](docs/architecture.md) · [Trust model](TRUST.md) · [Limitations](docs/threat-model.md) · [Benchmarks](docs/benchmarks.md)
