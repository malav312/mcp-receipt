# Verify a GitHub release check

A branch can move between an agent's review and a deployment. Compare the commit in the signed response with the commit you plan to deploy. If they differ, rerun the review on the new revision.

## Run a public example

Use Node.js 24, npm, `curl`, `tar`, [GitHub CLI](https://cli.github.com/) and Claude Code on macOS or Linux (arm64 or x86-64). Sign in to GitHub.com with `gh auth login` and Claude Code with `claude auth login`. The run uses your Claude account. The demo uses the stored GitHub CLI login and ignores token environment variables.

```sh
npm ci --ignore-scripts
npm run demo:github
```

The script downloads [GitHub MCP Server v2.4.2](https://github.com/github/github-mcp-server/releases/tag/v2.4.2), checks the archive against a pinned SHA-256 digest and starts it in read-only mode. A temporary configuration disables Claude's built-in tools. A local guard permits these calls once each, in order, with the exact arguments for the selected target.

| Call | What Claude receives for the public example |
| --- | --- |
| `list_branches` | Branch names, tips and protection flags for `octocat/Hello-World` |
| `list_commits` | Up to three recent commit IDs on `master` |
| `get_repository_tree` | File metadata under the `README` prefix, without contents |

Expect **Verified 3 signed calls** and an **Evidence** directory. The script checks the signed arguments, the selected branch tip and protection flag, the recent commits and the matching tree entries against the GitHub REST API. It suppresses raw tool logs and model output. The receipt records the MCP exchange, not the validation requests or Claude's conclusion.

## Inspect the evidence

Set `DIR` to the printed path. Press **D** to reveal the selected call's fields, **↓** to change calls and **Q** to quit.

```sh
node dist/cli.js inspect "$DIR/queries.json" --public "$DIR/signer.pub"
node dist/cli.js inspect "$DIR/results.json" --public "$DIR/signer.pub"
```

The results and queries are disclosures of the same signed `receipt.json`. Check the results without network access or Claude installed.

```sh
node "$DIR/verifier.mjs" "$DIR/results.json" --public "$DIR/signer.pub" \
  --scope github:read --allow list_branches,list_commits,get_repository_tree \
  --require-field /0/output/content/0/text \
  --require-field /1/output/content/0/text \
  --require-field /2/output/content/0/text --require-success
```

The offline check validates the supplied evidence. The live comparison with GitHub happens only during the demo. Use a separately trusted key for real audits.

## Choose your own repository

Use only repositories whose metadata you can share with Claude. The branch list, repository name, commit IDs and matching paths go to Claude and can appear in the local disclosures. Keep the evidence directory private. The read-only setting limits this server's tools. It does not change the permissions of your existing GitHub login.

```sh
npm run demo:github -- --repo OWNER/REPO --branch main --path docs/
```

Replace the placeholders with a small GitHub.com repository, an existing branch and a nonempty file or directory prefix. A custom repository defaults to `main` and `README.md`. The branch must appear on the first page of branches. Very large or truncated trees, a moving branch, missing matches, extra calls or a different call order can fail the checks. Check both logins and the target before starting a fresh run.

The demo uses a temporary workspace for the binary, configuration, private key and encrypted vault. Normal cleanup removes it. Only the evidence directory survives. A hard kill can leave temporary files on disk. No live GitHub or Claude credentials are needed for `npm test`.
