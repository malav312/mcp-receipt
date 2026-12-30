# Architecture

## How it works

```mermaid
flowchart LR
    A["Agent or MCP client"] <-->|stdio| W["Receipt wrapper"]
    W <-->|"stdio or HTTP + SSE"| S["Tool server"]
    W -->|"Sign and sync"| R["Receipt"]
    W -->|"Optional field data"| V["Encrypted vault"]
    V --> D["Selected fields"]
    R --> D
    R -->|"Submit digest"| X["Local witness"]
    D --> P["Offline verifier"]
    X -->|"Signed proof"| P
    R --> P
```

| Engineering question | Implementation |
| --- | --- |
| How can a reviewer detect an edit? | [SHA-256 event chain and Ed25519 signature](../src/receipt.ts) over the session metadata, count and root. Replies match typed JSON-RPC IDs. |
| What survives a crash? | [Atomic signed checkpoints](../src/checkpoint.ts) before dispatch and before returning results. The verifier distinguishes an unfinished session from a successful one. |
| Can a reviewer see just one field? | [Salted field commitments](../src/vault.ts) and an encrypted vault let the holder reveal selected values, including from a stopped checkpoint. |
| What happens when authorization expires? | [Stream resumption](../src/http.ts) and [OAuth rotation](../src/auth.ts) refresh authorization without replaying the tool POST. Uncertain credentials block reuse. |
| Who signed it, and can history be rewritten? | A separate authority can certify a workload key. A [witness](../src/witness.ts) pins one digest per submitted session and provides an inventory for detecting missing receipts. |

**Trust boundary.** A valid signature authenticates what a trusted wrapper recorded. It cannot prove the server’s side effects. An actor name alone is a label. The optional certificate binds a signing key to a workload and scope. The witness needs independently protected keys and storage to resist an operator who controls the recorder.
