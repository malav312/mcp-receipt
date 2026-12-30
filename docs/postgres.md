# Check the $610 sales total

Run `npm ci --ignore-scripts` in the checkout with Node.js 24. You need a local PostgreSQL installation with the server tools. You can leave your existing database stopped.

```sh
# If the server tools are missing from PATH and pg_config is installed
export PATH="$(pg_config --bindir):$PATH"
command -v initdb pg_ctl psql
npm run demo:postgres
```

Run as a regular user on macOS or Linux. The first run downloads the locked DBHub dependencies from npm with install scripts disabled. The built-in client runs the demo locally.

For a real Claude Code session, sign in to Claude Code and run `npm run demo:postgres -- --claude`. This sends the sample queries and their results to Claude. The demo disables built-in tools and gives Claude a temporary MCP configuration. If Claude skips, repeats or changes a query, the run fails.

## What to look for

The [first query](../demo/postgres/plan.mjs) groups [nine orders](../demo/postgres/seed.sql) by status. This is the result you need to reconcile $830 in orders with $610 in payments.

| Status | Orders | Total |
| --- | ---: | ---: |
| Paid | 5 | $610 |
| Pending | 2 | $120 |
| Refunded | 2 | $100 |

The second query splits paid orders by region, $250 in the East and $360 in the West. The third shows that 2 of 9 orders were refunded (22.22%). The demo compares every reply with a direct PostgreSQL query, checks that the orders stayed unchanged, then stops PostgreSQL and verifies the signatures offline. It also edits a copy of the first reply to say $910 and checks that verification fails.

## Review the evidence

Set `DIR` to the path printed after **Evidence**. Use the verifier from your trusted checkout.

```sh
DIR="/replace/with/the/printed/mcp-evidence-directory"
for file in receipt queries results; do
  node dist/verifier.mjs "$DIR/$file.json" --public "$DIR/signer.pub" \
    --scope postgres:read --allow execute_sql --require-success || break
done
```

Open `queries.json` and `results.json` and look at the three `fields` entries in each. The first pair shows the status query and its answer. **DBHub includes SQL in the result text**, so sharing results also shares the queries. The base `receipt.json` keeps both hidden. For a real review, confirm the public key separately. The signature covers what the wrapper observed. You still decide whether paid orders are the right measure for your report.

## What runs locally

Each run creates a fresh PostgreSQL cluster in a private directory under `/tmp`. It listens only on a Unix socket and trusts local connections inside that directory. Use a trusted user account. No database password is needed. The reader has SELECT access to the sample table, DBHub runs in read-only mode and the [guard](../demo/postgres/guard.mjs) forwards only the three planned queries in order, once each.

Normal cleanup removes the cluster, temporary configuration, private signing key and vault. The separate evidence directory keeps the three JSON files, public key and standalone verifier. A forced process kill may leave temporary files or a server running.
