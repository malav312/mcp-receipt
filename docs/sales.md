# Review a sales report with Better Auth

You have nine orders and a question about what you actually collected. This local Next.js example answers that question with three signed PostgreSQL calls.

Use Node.js 24 and the [PostgreSQL tools](postgres.md) on macOS or Linux. From the repository root, run the following commands.

```sh
npm ci --ignore-scripts
npm run demo:sales
```

The first run installs locked demo dependencies. Open [127.0.0.1:4391](http://127.0.0.1:4391). Use a fictional address such as `analyst@example.test` and a new throwaway password.

1. Create an account and click **Run sales analysis**. Five paid orders total $610.
2. Open **View receipt** to compare the SQL and rows with the answer.
3. Change the paid amount to $910 on a copy. The verifier rejects it. Verify the original to restore the $610 result.
4. Download `results.json`, `signer.pub` and `authority.pub` together. The page prints the offline verification command. Run it from this checkout with the paths adjusted to your downloads.

For Claude Code, stop the server and run `npm run demo:sales -- --claude`. This uses your existing Claude login and sends the fixed sample queries and replies to Claude. The default client needs no model account. Both modes show a summary calculated from the verified rows. Only the three [planned queries](../demo/postgres/plan.mjs) can run.

## What the receipt proves

Better Auth authenticates the browser session. The server reads the account ID from that session and certifies a fresh signing key for that account and the `postgres:read` scope. The authority key stays in the server process. The receipt includes the opaque account ID. The downloads also disclose SQL and sample rows. No password, email or session cookie is needed for offline review.

The certificate identifies a local account. Anyone can create one, and email ownership is unchecked. This example has no organization or production access controls. Only run it on a trusted machine, especially in Claude mode where local users could consume your Claude usage. Accounts and the authority reset on restart. Downloaded evidence remains verifiable against the original public keys. For a real review, get the authority key from a trusted source separately.

Run `npm run test:sales` to check sign-in, account isolation, logout, tampering and offline verification using the local client.
