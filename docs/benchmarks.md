# What does a signed receipt cost?

In a local run of 60-call sessions, the median round trip was **13.6 ms** with signed checkpoints and **28.3 ms** with selective disclosure. Offline verification of the entire 60-call receipt took about **0.3 ms** in either mode.

## Reproduce

Run from the repository root with Node 22+ after `npm ci`.

```sh
npm run bench
npm run bench -- --calls 10 --rounds 1
```

The second command is a quick smoke test. The [driver](../bench/run.mjs) uses fresh keys and temporary files under `bench/` so the repository filesystem bears the write cost. It removes these files at the end of the run. No network, provider or user credentials are needed.

## One local measurement

Apple M3 Pro, macOS arm64, Node v22.14.0, local filesystem. Each mode ran five fresh sessions of 60 sequential stock lookups, with a rotating order across modes. Times are milliseconds.

| Mode | Call p50 | Call p95 | First 12 p50 | Last 12 p50 | Verify p50 | Receipt bytes | Vault bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Direct stdio | 0.029 | 0.177 | 0.092 | 0.029 | — | — | — |
| Signed, hashed | 13.606 | 18.262 | 12.626 | 13.949 | 0.317 | 36,068 | — |
| Signed, selective | 28.294 | 37.246 | 26.504 | 29.957 | 0.301 | 44,009 | 18,539 |

- **Call latency** covers request serialization through parsing the reply. The driver cycles through four items on the same [local MCP server](../demo/server.mjs), directly or via the built CLI. Startup, initialization, tool discovery and shutdown fall outside the timer. Each percentile uses nearest rank over the pooled calls for that mode.
- **Verification** includes JSON parsing, event-chain and Ed25519 checks, tool allowlisting and success policy. The driver verifies each finalized receipt once, checks all event IDs and counts, then times 21 more verifications with the file contents and public key in memory. File reads and Node startup are excluded.
- **Storage** is the median final file length per session. The vault column measures the compacted encrypted file. During publication the vault can retain two encrypted snapshots.

## Why the cost grows

Each completed call creates two signed checkpoints, one before dispatch and another before returning the result. Both sync a file and its directory. Selective disclosure also syncs the encrypted vault before each receipt update. The caller pays for these writes even when the tool itself takes microseconds.

For fixed-size events, the final receipt grows linearly with call count. Rewriting the whole session after each change makes cumulative bytes written grow quadratically. Compare the first and last fifth of a longer run with `npm run bench -- --calls 200 --rounds 3` to inspect this effect locally. Filesystem sync latency, background load and payload shape affect the numbers. This workload covers small local requests only. HTTP, OAuth, witness submission and concurrent traffic are outside its scope.
