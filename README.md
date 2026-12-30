# mcp-receipt

**“Where did the $610 come from?”**

You're about to send the weekly sales update. Claude says you took in **$610**, but the orders in PostgreSQL add up to **$830**. Your teammate asks which orders Claude counted.

`mcp-receipt` sits between Claude and its tools. It signs a record of each tool call and reply. You can share the SQL and the rows Claude saw, even after the orders change. Your teammate can check them without a database login.

In the [PostgreSQL demo](docs/postgres.md), five paid orders total **$610**. The other $220 is $120 pending and $100 refunded. Try changing the paid total to $910 and the signature check fails.

## Try it in your terminal

The quickest start uses two sample files. All you need is Node.js 24 and npm on macOS or Linux.

```sh
npm ci --ignore-scripts
npm start
```

![Inspecting the directory listing and two file reads in the terminal](docs/terminal.gif)

Press **↓** then **D** to reveal [checks.csv](demo/files/checks.csv). The tool call succeeded, but the report shows **one failed parser check**. Press **↓** then **D** again to identify the build. Press **Q** to quit.

## Check the sales numbers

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

Set `DIR` to the **Evidence** directory printed by a demo.

```sh
node "$DIR/verifier.mjs" "$DIR/results.json" --public "$DIR/signer.pub" --require-success
```

A signature proves what the wrapper recorded. It cannot establish that the agent's conclusion was correct. For real reviews, get the signer's public key through a separate trusted channel.

[Demo guide](docs/demos.md) · [Wrap your server](docs/guide.md) · [Architecture](docs/architecture.md) · [Trust model](TRUST.md) · [Limitations](docs/threat-model.md) · [Benchmarks](docs/benchmarks.md)
