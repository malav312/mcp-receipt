# Threat model

**A receipt authenticates what a trusted wrapper observed.** A successful verification means the supplied signing key matches the recorded session and its observations. The recipient still needs a reason to trust that key, the recorder and the route through which calls reached it.

Consider an agent reserving the last item in stock. The server accepts the reservation, then the connection drops. The signed checkpoint records the request. Until a matching reply arrives, the receipt says `incomplete`. Check the reservation system before retrying. A second reservation could otherwise repeat the effect.

## Trust boundaries

```mermaid
flowchart TB
  client["Agent or MCP client"]
  tools["MCP server and its downstream systems"]
  issuer["OAuth provider"]
  authority["Identity authority"]

  subgraph host["Recorder host · trusted operator and filesystem"]
    recorder["Wrapper and signing key"]
    state[("Private grant store and field vault")]
    receipt["Signed checkpoint or final receipt"]
    recorder <-->|"Encrypted state"| state
    recorder -->|"Publish before forwarding"| receipt
  end

  client <-->|"Requests and replies"| recorder
  recorder <-->|"stdio or HTTP with optional SSE"| tools
  issuer -->|"Access and refresh tokens"| recorder
  authority -->|"Optional certificate for the signing key"| recorder

  subgraph separate["Witness · separate key and storage"]
    ledger[("One pinned digest per session")]
  end

  reviewer["Reviewer with trusted public keys"]
  receipt -->|"Explicit signed digest submission"| ledger
  ledger -->|"Signed proof or inventory"| reviewer
  receipt -->|"Receipt or selective presentation"| reviewer
```

The diagram shows logical roles. The demo runs them locally. A process sharing the recorder's OS account may also be able to read its keys or replace its files. Separate the roles administratively if the witness must protect against the recorder operator.

### What each party can establish

| Question | Evidence to check | Limit |
| --- | --- | --- |
| Has the recorded history changed? | Verify the SHA-256 event chain, event count, session metadata and Ed25519 signature with a pinned writer key. | A signer can fabricate history. An older signed snapshot can still verify. |
| Who signed it? | Require `--authority`, `--actor` and `--scope` to check a certified workload key and exact labels. | The authority handles enrollment. A certificate has no expiry or revocation lookup. It does not identify the person who logged in to OAuth. |
| Did the tool finish? | Inspect each status. Use `--require-success` for a finalized session with zero exit status and all observed calls marked `ok`. | A server can return misleading results. Empty sessions can pass. Check expected calls separately. |
| Is a disclosed value authentic? | Verify the presentation and require each expected path with `--require-field`. Each opening binds a value and salt to a session, call position and payload path. | A presenter chooses which fields to show. Verification cannot explain omitted values. |
| Did this session disappear or change? | Compare its witness proof against the signed receipt. Run `audit` against the witness's fresh signed inventory to check the complete pinned set. | Unsubmitted sessions leave no witness record. A compromised witness or simultaneous rollback of both stores defeats this check. |

### Inputs and failure modes

**Untrusted agent or server.** The wrapper records `tools/call` messages, correlates replies by typed JSON-RPC ID and preserves request order. It cannot see calls that bypass it. The receipt does not certify a particular server endpoint, a trustworthy clock, or the truth of a reply. The verifier's `--allow` and `--scope` checks are retrospective. Enforce permissions at the tool service.

**Interrupted transport.** The HTTP bridge resumes a stream using GET and the last complete SSE event ID. It suppresses repeated IDs on that stream and discards partial frames. It never automatically resends a tool POST. A server may omit IDs, refuse resumption or execute a request more than once internally. A caller can also issue the same operation again. Use server-side idempotency for consequential operations.

**Crash or failed write.** The CLI syncs a signed checkpoint before forwarding each observed call, cancellation or result. A failed publication stops forwarding the affected message. The last published checkpoint can lag an in-flight response. A signed exit code of `-1` also occurs during live sessions, so verify that the process has stopped before pinning a recovered file. The witness accepts only the first digest for a session. Use a private local filesystem with reliable sync, hard links and atomic rename. Keep temporary files private, particularly during `--raw` finalization.

**Credential exposure.** Authenticated HTTP requires HTTPS except on loopback. Discovery constrains endpoint origins, and login checks callback state and uses PKCE. A persisted refresh grant enters a pending state before exchange. If its replacement is lost, the bridge blocks stale reuse and requires reauthorization. After a login crash, the helper can revoke abandoned tokens when the provider supports revocation. If both processes die before saving them, revoke the session at the provider.

**Local code and resource exhaustion.** A stdio child runs as a local executable with inherited environment and stderr. Treat it as trusted code or isolate it. Pass a minimal environment. The wrapper does not sandbox servers or bound all message sizes, concurrent calls or session duration. It keeps calls in memory and rewrites signed snapshots. Apply resource limits outside the process and split long workloads into sessions.

## Sharing evidence safely

- Obtain verifier code and public keys through a trusted channel. An attacker who supplies both a receipt and a replacement public key can make a fabricated session look internally consistent.
- Keep signing, authority, witness, OAuth store and vault keys separate. Use fresh private output paths outside source control. Protect backups and crash artifacts like their originals.
- Default payload hashes expose equality and can be guessed for small input domains. The vault mode salts individual values and reveals the field count. IDs, tool names, timestamps, statuses and actor and scope labels stay visible. Raw receipts can expose the full payload.
- Known literal credentials in visible metadata block that update. A match in a captured payload triggers whole-payload hashing and disables field disclosure. Unknown or transformed secrets may escape detection. Review disclosed fields before sharing, and treat client traffic and server logs as sensitive.
- Submit only a final receipt or a stopped checkpoint to the witness. The loopback inventory exposes session IDs, digests, signer fingerprints and signatures to local readers. A proof supplies no public timestamp or guarantee of global completeness.

## Evidence from tests

Run `npm test` with loopback access. The optional provider suites and their prerequisites are in the [project guide](guide.md#test-oauth-with-a-local-provider). These tests exercise specific failure paths, including process termination. They cannot simulate every filesystem, physical disk failure or compromised host.

| Test surface | Cases exercised |
| --- | --- |
| [Recorder and transport](../test/cli.test.mjs) | Edits, truncation, reordered replies, duplicate SSE boundaries, lost responses, failed writes and forced termination |
| [Identity, disclosure and witness](../test/trust.test.mjs) | Wrong keys and labels, altered or missing fields, vault interruption, credential echoes, deletion and a rewrite signed with the original key |
| [OAuth storage](../test/store.test.mjs) and [cleanup](../test/cleanup.test.mjs) | Untrusted metadata, stale rotation state, competing locks, failed revocations and lost acknowledgements |
| [Keycloak and SSE](../integration/keycloak-sse.mjs) | Actual token expiry and revocation, crash recovery during rotation and resumption, execution counts and offline disclosure |

See the [trust guide](../TRUST.md) for the commands to certify, disclose, pin and verify a session.
