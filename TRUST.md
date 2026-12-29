# Verifying, sharing and anchoring receipts

Run `npm run demo:trust` on Node 22+ with loopback access. It creates temporary signing keys, runs a local pantry call, shares two fields, checks the witness inventory and verifies the presentation offline. The printed directory contains a standalone verifier, a command in `README.txt`, public keys, the presentation and its witness proof. The demo removes the private directory on normal exit.

## Verify independently

Build once with `npm run build`. Copy `dist/verifier.mjs` alone to a recipient using Node 22+. It uses only Node built-ins and runs without npm, a server, an account or a private key. The verifier and CLI use the same verification implementation. Obtain the verifier and pinned public keys through trusted channels. Keys supplied alongside the example are for that demo only.

```sh
node verifier.mjs receipt.json --public worker.pub
```

The verifier returns 0 on success and 1 on failure. Pass `--require-success` to reject unfinished checkpoints, errors and nonzero exits. Signature verification alone accepts evidence of failure. For interrupted sessions, verify the published checkpoint directly. Recovery sends no requests to the tool server.

## Set up a local demonstration

Run from the project root after building. Use a new private directory for each example. In deployment each role should have access only to its own private key. A user with all three signing keys controls all three roles.

```sh
umask 077
D="$(mktemp -d)"
mkdir "$D/receipts"
for role in authority worker witness
do
  node dist/cli.js keygen --key "$D/$role.pem" --public "$D/$role.pub"
done
```

The identity authority verifies which workload controls the public key through its own enrollment process. After that check it signs an exact actor, scope and SHA-256 fingerprint of the Ed25519 public key in SPKI DER form.

```sh
node dist/cli.js certify --key "$D/authority.pem" --public "$D/worker.pub" \
  --actor pantry-service --scope inventory:read --out "$D/identity.json"
```

The wrapper verifies this certificate before dispatch and includes it in every signed checkpoint. The verifier checks it against an independently pinned authority. Requiring `--actor` or `--authority` rejects uncertified labels. This binds evidence to a certified signing key. It makes no claim about who was at a browser, which OAuth user logged in, or what the remote server authorized. Certificates have no expiry or revocation service. Retire compromised keys in verifier trust configuration.

## Record with selective disclosure

Supply a fresh 32-byte base64 key through a secret manager. The example creates a one-session key in the current shell. Keep it separate from the signing and OAuth keys. Losing it prevents future disclosure.

```sh
export PANTRY_KEY="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64"))')"
R="$D/receipts/stock.json"
printf '%s\n' '{"jsonrpc":"2.0","method":"tools/call","id":1,"params":{"name":"stock","arguments":{"item":"tea","note":"private order"}}}' |
  node dist/cli.js wrap --key "$D/worker.pem" --out "$R" \
    --actor pantry-service --scope inventory:read \
    --identity "$D/identity.json" --authority "$D/authority.pub" \
    --vault "$D/fields.bin" --vault-key-env PANTRY_KEY -- node demo/server.mjs
```

Both stdio and HTTP accept the same identity and vault options. They can be used separately. Ordinary recordings keep the v1 format. A certified or selectively disclosable receipt uses v2. The verifier reads both.

The vault option is incompatible with `--raw`. When first recorded, each scalar or empty container gets a random 32-byte salt. The wrapper reuses that field opening across checkpoints within the same session. Its commitment is SHA-256 over the canonical JSON array `["mcp-field/v1", session, path, salt, value]`. Each payload carries a sorted list of commitments. The field count and ordinary event metadata remain visible. The encrypted vault holds the paths, values and salts under AES-256-GCM with the signed receipt digest as associated data. Anyone who obtains both the key and the vault can recover those values. Keep both private.

A known credential match in a payload forces whole-payload hashing for the session. Once the hashed receipt is durable, the wrapper removes its previous vault. A crash during removal can leave an encrypted file that cannot open the hashed receipt. Unknown secrets can still appear in tool data. Review the fields you choose to share.

### Disclose after a crash

Use the same `disclose` command below with the published receipt, original vault, vault key and trusted public keys. No signing key, OAuth grant, tool server or rerun is needed. Keep both files together after the wrapper stops. Use fresh paths for new work. A stopped session keeps its signed checkpoint status through disclosure. Verify the presentation without `--require-success` and use `--require-field` for every field you expect.

Each signed checkpoint with `selective: true` supports disclosure of the arguments already captured and the results or errors already recorded. For a pending call, select only argument paths. Requesting even one unavailable field fails the whole disclosure without creating an output file. A recorded request cannot establish whether the tool executed. Check external effects before considering a manual retry.

Before publishing each receipt update, the wrapper syncs an encrypted vault containing the prior and upcoming snapshots. The receipt replacement determines which one is current. Each snapshot authenticates against its own signed receipt digest. The reader selects the matching snapshot automatically, including after a crash between file replacements. The vault can hold up to two versions of the fields and is compacted to one after normal finalization. Keep it private even when a newer receipt was never published. Only the configured receipt and vault paths are used for recovery. Temporary files are unnecessary.

Older finalized vaults remain readable. Older whole-payload checkpoints, ordinary recordings without `--vault` and credential-suppressed sessions have no field openings to recover.

## Reveal selected fields

Paths start with the zero-based call position in request order, followed by `arguments` or `output`. Use JSON Pointer escaping inside a key, with `~1` for a slash and `~0` for a tilde. Select individual leaves. Repeat `--field` for each one.

```sh
node dist/cli.js disclose "$R" --public "$D/worker.pub" --authority "$D/authority.pub" \
  --vault "$D/fields.bin" --vault-key-env PANTRY_KEY \
  --field /0/arguments/item --field /0/output/content/0/text --out "$D/show.json"
unset PANTRY_KEY
```

Share `show.json`. It contains the signed receipt and only the requested openings. The recipient can verify those exact values without the vault. A holder can omit fields from a presentation. Use `--require-field` for each mandatory path. Verification prints a count and call metadata, keeping the disclosed values out of its logs.

## Anchor with a separate witness

This prototype uses a separate process with its own Ed25519 key and private directory. It listens only on IPv4 loopback. Submission is explicit. A receipt has no external protection until a witness accepts it. Pin the finished receipt or a recovered checkpoint from a stopped wrapper. The first accepted digest for a session is permanent through this API, so pinning a live checkpoint would prevent pinning the final receipt.

```sh
node dist/cli.js witness --key "$D/witness.pem" --public "$D/worker.pub" \
  --dir "$D/ledger" --port 19091 &
WITNESS_PID=$!
URL=http://127.0.0.1:19091
```

Wait for the witness to print the URL. Then submit the receipt using the workload signing key.

```sh
node dist/cli.js anchor "$R" --key "$D/worker.pem" --authority "$D/authority.pub" \
  --url "$URL" --witness "$D/witness.pub" --out "$D/proof.json"
node dist/cli.js audit --dir "$D/receipts" --public "$D/worker.pub" \
  --authority "$D/authority.pub" --url "$URL" --witness "$D/witness.pub"
kill "$WITNESS_PID"
```

The submission contains a session UUID, the digest of the full signed receipt, a format identifier and a signature. The witness checks the pinned writer and durably stores one signed proof per session. Retries of the same digest return the same proof. A conflicting submission fails even if the writer signs it. For a lost proof, repeat the command with a fresh output path.

Keep only the original receipt JSON files in the audited directory. Use one witness directory per writer and trust policy. Audit requests a freshly signed inventory using a random challenge and compares the full set. Deleted, duplicate, altered or extra receipts fail the check. Loopback clients can read the inventory of opaque IDs, digests and signatures. The ledger contains no tool payloads. Protect the witness key and storage under independent administration. A local process under the same OS account does not resist an attacker who can replace both stores. There is no public timestamp or global transparency log.

## Check the presentation against the proof offline

```sh
node dist/verifier.mjs "$D/show.json" --public "$D/worker.pub" \
  --authority "$D/authority.pub" --actor pantry-service --scope inventory:read \
  --allow stock --require-success --require-field /0/arguments/item \
  --require-field /0/output/content/0/text \
  --anchor "$D/proof.json" --witness "$D/witness.pub"
```

The witness can remain offline for this check. A proof establishes that the witness pinned this receipt. Detecting removal of another session requires inventory auditing.
