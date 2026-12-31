# Follow a PostgreSQL query through MCPJam

[Watch the one-minute walkthrough](media/mcpjam.mp4). A teammate sees $830 in orders. You report $610 collected. Can they check what the database returned after you close Inspector?

From this checkout on macOS or Linux, use Node.js 24 with npm, plus [PostgreSQL server tools](postgres.md) on PATH. Run as a regular user.

```sh
npm ci --ignore-scripts
npm run demo:mcpjam
```

The first run downloads the pinned Inspector, Playwright’s headless Chromium and DBHub. Linux may also need Chromium system libraries. No account, model, live database or API key is required. The command runs in the terminal. Playwright opens the actual Tools tab in a fresh, invisible browser and clicks **Run** three times.

- Five paid orders total $610. Pending orders account for $120 and refunds for $100.
- East collected $250 and West collected $360.
- Two of nine orders were refunded, or 22.22%.

The wrapper records one signed session. The demo matches every signed query against the [plan](../demo/postgres/plan.mjs), compares each disclosed reply with the exact text received by Inspector, and checks the rows against independent SQL reads. It checks that the table stayed unchanged, closes PostgreSQL and verifies the evidence offline. An edited copy claiming $910 must fail.

## Check it yourself

Use the directory printed after **Evidence**. The receipt contains hashes and commitments. The two disclosures reveal the queries and replies. DBHub also includes SQL in the reply text.

```sh
DIR="/replace/with/the/printed/directory"
for item in receipt queries results; do
  node dist/verifier.mjs "$DIR/$item.json" --public "$DIR/signer.pub" \
    --scope postgres:read --allow execute_sql --require-success || break
done
```

The wrapper signs what it observes. The Inspector name is a label. For an independent review, confirm the public key separately. The [video](media/mcpjam.mp4) combines actual Inspector footage with captions, a table from the signed reply and reformatted verifier output. The red log entry during setup is the sample guard declining a logging configuration request. All three SQL calls succeed.

## Compatibility

This demo pins [Inspector 1.5.17](https://www.npmjs.com/package/@mcpjam/inspector/v/1.5.17). Versions 2.48.1 and 3.39.0 showed sign-in in the isolated browser during testing. This example makes no compatibility claim for those releases. Use this older build only for the disposable local exercise. The server binds to loopback with a temporary home, and the browser blocks external requests. Dependencies stay under the demo directory. Some transitive packages are deprecated. Do not expose the server or point it at production data.

If a bundled Node runtime on macOS rejects native modules, set `MCPJAM_NODE` to the full path of a standalone Node binary. The Inspector was tested with Node 22.14. The rest of the project can keep using Node 24. Run `npm run test:mcpjam` to check the exported files, tool count, redaction and deliberately invalid database environment settings.

[Proposed upstream fix for large order IDs](mcpjam-contribution.md)
