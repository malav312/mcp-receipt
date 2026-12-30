# MCP receipt operator guide

Run the commands from the repository root after `npm ci`. See the [quick start](../README.md) for a local demo.

## Wrap your server

Build with `npm run build`. Generate keys once, in a private directory. Share the public key with the verifier over a trusted channel. Keep the signing key out of source control and away from untrusted processes.

```sh
node dist/cli.js keygen --key signer.pem --public verifier.pem
node dist/cli.js wrap --key signer.pem --out receipt.json \
  --actor local-demo --scope inventory:read -- node demo/server.mjs
```

The second command waits for a client on standard input. In an MCP client configuration, use absolute paths for the wrapper, key and output. Put your existing server command and arguments after `--`. Each run needs a fresh output path. The wrapper publishes an initial signed checkpoint before starting the server, updates it during the session and finalizes the receipt at shutdown. On client EOF it allows 30 seconds for shutdown. Override this with `--grace-ms`.

```sh
node dist/cli.js verify receipt.json --public verifier.pem \
  --scope inventory:read --allow stock --require-success
```

Verification exits 1 on invalid data, an untrusted signature or a failed assertion. Omit `--require-success` to inspect valid recordings of failed runs. The allowlist matches exact tool names. A successful check of an empty session says nothing about whether an expected call took place.

## Stdio shutdown with Claude Code

Some clients, including Claude Code, send `SIGINT` after receiving the last tool response. When at least one tool call was recorded and all calls have replies, the first `SIGINT` closes the input stream and lets the server exit within `--grace-ms`. The receipt keeps the server's exit code. This applies to any stdio client, including a manual interrupt at that point. No adapter is required.

A `SIGINT` before the first call, a `SIGINT` with a pending call, a second interrupt during shutdown, `SIGTERM` or a shutdown timeout fails the session. A cancellation request alone does not count as a reply. Use `verify --require-success` to reject failed calls even if the server exits cleanly. The wrapper cannot tell whether the client intended to make more calls. Check the expected calls separately.

## Recover evidence after a wrapper crash

For stdio and HTTP, the file specified by `--out` is already a signed receipt. After a crash, inspect it offline with the trusted public key. No server, login or private key is needed.

```sh
node dist/cli.js verify receipt.json --public verifier.pem
```

A signed `exitCode` of `-1` means **checkpoint (session not finalized)**. The process may still be running. Integrity verification succeeds for an authentic checkpoint. `--require-success` rejects it even if every recorded result was successful. Start any new session with a fresh output path. The wrapper refuses to overwrite evidence and never resubmits saved calls.

The CLI syncs the request before forwarding it, a cancellation before relaying it, and a matching result before returning it to the client. The session ID stays fixed across snapshots. A call marked `incomplete` might have stopped before dispatch, executed remotely or returned a response that the wrapper could not persist. Check server-side effects before manually retrying. A failed checkpoint write stops forwarding and the previous published evidence remains available.

With `--vault`, checkpoints use salted field commitments. [Disclose fields offline after a crash](../TRUST.md#disclose-after-a-crash) using the same receipt and encrypted vault. Completed results and pending arguments can be shared independently. Disclosure preserves the checkpoint status and never runs a tool.

Without a vault, checkpoints hash whole arguments and results, including during `--raw` runs. Only a finalized receipt can include raw payloads. Names, IDs, timestamps, actor, scope and status remain visible. Use a trusted local directory supporting hard links, atomic rename and directory sync. Each update signs and rewrites the entire session to a private file, syncs it, publishes it atomically and syncs the directory. A crash can leave a private `.mcp-receipt-*.tmp` file. Treat it as sensitive, especially with `--raw`. Use the published output for verification.

Full snapshots add latency and cumulative write volume grows quadratically with call count. Signatures detect edits, but someone with filesystem access can delete evidence or restore an older valid checkpoint. The verifier cannot establish freshness without an independent record.

## Connect to Streamable HTTP

Keep the client on stdio and replace the child command with an endpoint. For example, with an MCP server already listening on port 8000, run

```sh
node dist/cli.js wrap --key signer.pem --out receipt-http.json \
  --actor local-demo --scope inventory:read --http http://127.0.0.1:8000/mcp
```

The client supplies initialization and closes stdin to finish. The bridge POSTs one JSON-RPC message at a time per HTTP request. It carries the negotiated protocol version and optional session ID into subsequent requests. Notifications and client replies expect HTTP 202. Requests can overlap after initialization. The bridge forwards JSON replies and SSE messages as single lines, closing each stream after the matching reply. Receipt events stay in call order.

Use the same offline verification command with `receipt-http.json`. The v1 receipt stores neither endpoint nor session headers. Its exit code in HTTP mode describes the bridge. An unrecoverable stream interruption, invalid framing, mismatched response ID, HTTP failure or shutdown timeout ends the run with code 1 and aborts outstanding requests. Unanswered calls remain `incomplete` or `cancel-requested`. A signed interrupted receipt can pass integrity verification and fail `--require-success`. Cancellation alone does not establish that a remote tool stopped.

### Authentication

Add `--bearer-env MCP_TOKEN` to the HTTP command to read an existing access token from the named environment variable. Supply the token through your client’s environment or secret manager. Use a token intended for the configured server. The bridge sends it as a Bearer header on POST, resume GET and DELETE. Authenticated endpoints require HTTPS except for local tests on `localhost`, `127.0.0.1` or `[::1]`. Redirects are refused. Missing or malformed tokens stop startup before output creation.

### Browser login and reauthorization

Run `login` in a terminal before starting the MCP client. Use a registered public client that supports [native loopback redirects](https://datatracker.ietf.org/doc/html/rfc8252#section-7.3) to `http://127.0.0.1:<ephemeral-port>/callback`, [PKCE with S256](https://datatracker.ietf.org/doc/html/rfc7636#section-4.2) and refresh tokens. Supply a stable, random 32-byte key in standard base64 through `MCP_STORE_KEY`. Keep it in your secret manager. Create the private directory once. Replace the example endpoints, client ID and permissions with those from your provider.

```sh
mkdir -m 700 "$HOME/.mcp-receipt"
node dist/cli.js login --http https://tools.example.com/mcp \
  --authorize-url https://auth.example.com/authorize \
  --token-url https://auth.example.com/token --client-id example-public-client \
  --actor local-demo --scope inventory:read --oauth-scope "inventory:read offline_access" \
  --refresh-store "$HOME/.mcp-receipt/inventory.enc" --store-key-env MCP_STORE_KEY
```

The command opens the default browser using `open` on macOS or `xdg-open` on Linux. Complete consent within three minutes. The CLI validates the callback state and exchanges the code directly with the configured token endpoint. The authorization URL must have no query string and share the token endpoint’s origin. Both require HTTPS except on loopback. The optional `--oauth-scope` requests provider permissions. Including `offline_access` adds an explicit consent prompt. The required `--scope` is the receipt label. Login encrypts the refresh token and creates no receipt.

After login, use the following wrapper command in the MCP client. Keep the same store key and grant settings.

```sh
node dist/cli.js wrap --key signer.pem --out receipt-login.json \
  --http https://tools.example.com/mcp --actor local-demo --scope inventory:read \
  --token-url https://auth.example.com/token --client-id example-public-client \
  --refresh-store "$HOME/.mcp-receipt/inventory.enc" --store-key-env MCP_STORE_KEY
```

If the bridge reports an uncertain rotation, run the same `login` command again. It takes the store lock during browser authorization. A successful login replaces the previous grant, including a pending token. Denial or a failed exchange leaves the previous state in place. Restart the wrapper with a fresh receipt path. Login never replays a tool request.

### Discover endpoints and register a public client

Use the same private directory and store key as above. Omit both endpoint URLs to use [MCP authorization discovery](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization). Supply `--client-id ID` for an existing public client or `--register` to create one using [dynamic client registration](https://datatracker.ietf.org/doc/html/rfc7591). For an issuer on another origin, pin its exact URL with `--issuer`.

```sh
node dist/cli.js login --http https://tools.example.com/mcp \
  --issuer https://auth.example.com/tenant --register \
  --actor local-demo --scope inventory:read --oauth-scope "inventory:read offline_access" \
  --refresh-store "$HOME/.mcp-receipt/discovered.enc" --store-key-env MCP_STORE_KEY

node dist/cli.js wrap --key signer.pem --out receipt-discovered.json \
  --http https://tools.example.com/mcp --actor local-demo --scope inventory:read \
  --refresh-store "$HOME/.mcp-receipt/discovered.enc" --store-key-env MCP_STORE_KEY
```

Login probes the MCP resource without credentials. It uses the 401 challenge’s resource metadata URL or tries the path-specific and root well-known locations. Resource metadata must match the requested URL exactly and stay on its origin. Without a pin the first listed issuer must share that origin. Login tries OAuth server metadata and then OpenID Connect discovery on 404. It checks the issuer, requires advertised S256 support and accepts endpoints only on the issuer’s origin. Discovery and registration reject redirects.

Registration creates a public client on the selected provider. It supports open registration or an initial access token and requests authorization code and refresh grants. The CLI rejects client secrets and discards registration management tokens. The encrypted sibling file `.client` holds the issuer, token endpoint, public client ID and, for dynamic registrations, the registered callback port. Keep it with the grant. Repeating login reuses this profile even after denied consent. Wrapping reads it locally without discovery or registration. Changed profiles require a separate store. The CLI does not delete remote registrations.

For Keycloak reauthorization after revocation, repeat `login` with the original issuer, resource, actor, scope, store and key. Omit `--register`, `--registration-token-env` and `--registration-scope`. For example, using the discovery settings above, run

```sh
node dist/cli.js login --http https://tools.example.com/mcp \
  --issuer https://auth.example.com/tenant \
  --actor local-demo --scope inventory:read --oauth-scope "inventory:read offline_access" \
  --refresh-store "$HOME/.mcp-receipt/discovered.enc" --store-key-env MCP_STORE_KEY
```

If you decline consent, run `login` again when ready. After an interrupted login, use the new browser window and close any older one. The CLI rejects callbacks from previous attempts. When discovery advertises a same-origin `revocation_endpoint`, login uses a short-lived helper for the code exchange. With manual endpoints, add `--revocation-url https://auth.example.com/revoke` to the login command using the provider’s actual endpoint on the token endpoint origin. The helper receives the exchange parameters over private IPC and has no console output. If the CLI dies, the helper can finish reading the response and revoke abandoned access and refresh tokens. It preserves an installed grant even if the CLI dies before confirming the save.

Cleanup requires a provider that accepts revocation by a public client. Without a revocation endpoint, login still works but cannot automatically revoke abandoned tokens. If the response is lost or both processes die before the encrypted record reaches disk, revoke the session through the provider. Revocation does not immediately invalidate a JWT at resources that only check signatures and expiry.

The CLI reuses the registered loopback port so Keycloak can match the exact redirect URI. If the port is busy, retry when it is available. Older profiles without a saved port still use a random port. If the provider rejects that callback, register with a fresh store and, if required, a new initial access token. Reauthorization does not retry an interrupted call. Check whether the tool already ran before submitting another request.

For a provider that requires authenticated registration, add `--registration-token-env MCP_INITIAL_ACCESS_TOKEN` to `login --register` and specify `--issuer`. Supply the initial access token through that environment variable, separate from the store key. The CLI sends it only to the registration endpoint. It is unnecessary after the client profile is saved.

By default registration requests the scopes in `--oauth-scope`. To match Keycloak’s Allowed Client Scopes policy in the test realm, the integration uses `--registration-scope "inventory:read offline_access"` and `--oauth-scope "openid offline_access inventory:read"`. This keeps `openid` in the browser authorization request while registering only allowed realm client scopes.

### OAuth refresh

For a public OAuth client with an existing refresh token, put the token in `MCP_REFRESH_TOKEN` through your secret manager. Set the trusted token endpoint and client ID explicitly. For example, adapt these placeholder URLs and client ID to your registration.

```sh
node dist/cli.js wrap --key signer.pem --out receipt-oauth.json \
  --actor local-demo --scope inventory:read --http https://tools.example.com/mcp \
  --token-url https://auth.example.com/token --client-id example-public-client \
  --refresh-env MCP_REFRESH_TOKEN
```

The bridge uses the [OAuth refresh token grant](https://www.rfc-editor.org/rfc/rfc6749#section-6) with the MCP URL as the resource. It obtains an access token before the first request unless you also supply `--bearer-env MCP_TOKEN`. The bridge checks `expires_in` before sending requests. A preloaded access token has no known expiration time. Initialization, resume GET and DELETE can each retry once on HTTP 401 with refreshed credentials. Concurrent streams share one exchange. **Tool POSTs are never replayed**, even on 401. A rejected call remains incomplete. A failed exchange or repeated rejection ends the run.

Refresh tokens go only to the configured token endpoint. The same HTTPS and loopback restrictions apply. By default, the bridge keeps rotated tokens in process memory only. Confidential client authentication is outside this CLI’s scope.

### Keep rotations across restarts

Use one private directory outside the repository. Have your secret manager supply `MCP_STORE_KEY` as 32 cryptographically random bytes encoded in standard base64, including padding. Generate it once and keep it separate from the store, OAuth credentials and signing key. Supply the same key on each run. Keep actual secret values out of shell arguments and logs.

```sh
mkdir -m 700 "$HOME/.mcp-receipt"
node dist/cli.js wrap --key signer.pem --out receipt-first.json \
  --actor local-demo --scope inventory:read --http https://tools.example.com/mcp \
  --token-url https://auth.example.com/token --client-id example-public-client \
  --refresh-store "$HOME/.mcp-receipt/inventory.enc" --store-key-env MCP_STORE_KEY \
  --refresh-env MCP_REFRESH_TOKEN
```

On restart, use a fresh `--out` path and omit `--refresh-env MCP_REFRESH_TOKEN`. The first refresh exchange seeds the store. An existing store takes precedence over any seed. Use a separate file per grant. Changing the MCP URL, token endpoint, client ID, actor, scope or key prevents decryption. An unreadable or modified file stops startup even if a seed is present.

The grant file contains only the encrypted refresh token. The CLI uses [Node authenticated encryption](https://nodejs.org/api/crypto.html#cryptocreatecipherivalgorithm-key-iv-options) with AES-256-GCM and a fresh random nonce per write. It requires a user-owned private directory, rejects symlinked stores and replaces the encrypted file atomically with mode `0600` before using a rotated token. A sibling `.lock` directory prevents simultaneous exchanges. A competing run fails without submitting the grant.

### Recover after a crash

Restart with the same store, key and grant settings and a fresh receipt path. Keep the store and its sibling files together on a local filesystem. Only share a store among processes on the same host and in the same PID namespace.

- The bridge reclaims a lock automatically when the recorded process no longer exists. A live or reused PID, an unreadable owner or an old empty lock blocks startup. For a legacy empty lock, first confirm all users of that store have stopped, then remove only the empty lock directory.
- Before contacting the provider, the bridge moves the encrypted token to `.pending`. It writes and syncs the encrypted replacement to `.next`, installs it, then removes `.pending`. On restart it authenticates the files and finishes a complete write. A successful refresh without a replacement preserves the existing token.
- If only `.pending` remains, the provider may already have consumed that token. The bridge refuses to retry it or fall back to an environment seed. A network error or crash before the response reaches disk can leave this state. Run `login` again with the same store, or seed a new file with fresh credentials. Never restore an older token or rename the pending file by hand.
- During login, the helper saves an encrypted `.cleanup` record under a separate lock before handing the refresh token to the CLI. If cleanup fails or the helper dies after saving, `wrap` blocks. Run `login` with the same settings. It checks for an installed grant and retries any outstanding revocations at the original endpoint before opening the browser. Keep `.cleanup` and `.cleanup.next` in place until recovery finishes. If the helper still holds the lock, wait for it to finish first.
- Corrupt or conflicting records stop recovery. Check your key and grant settings before replacing a store. OAuth recovery is independent of the signed receipt. Inspect the previous receipt offline before deciding whether to submit new work.

Authentication headers and token exchange bodies stay out of receipts. If a known literal token appears in raw arguments or results, the bridge hashes all payloads before signing and warns on stderr. A match in visible metadata such as a tool name stops publication of that change. These checks cannot identify transformed secrets or unrelated credentials. Tool traffic still passes through to the client and server.

### Interrupted calls and shutdown

The bridge follows the [MCP resumption and session lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#resumability-and-redelivery). After an SSE disconnect it discards any unfinished frame and sends GET with the last complete event ID in `Last-Event-ID`. It never resends a tool POST. Each stream has its own cursor and a budget of three reconnect attempts (each allows one OAuth retry), waiting the server’s SSE `retry` interval or 250 ms by default. Replayed event IDs are skipped. Empty data can prime a cursor. Without a usable cursor recovery stops. Unnumbered progress notifications cannot be deduplicated reliably. HTTP errors that remain after authentication handling stop recovery. Only the first matching final response completes the original receipt event.

After pending requests settle or abort, the bridge requests teardown with DELETE if the server assigned a session. Cleanup has a separate timeout of up to three seconds, capped by `--grace-ms`. A 404 means the session is already gone and 405 means the server declines client teardown. Other teardown failures set exit code 1 while retaining completed call results.

The wrapper supports one stdio client session. Login uses a temporary loopback callback. The optional witness runs as a separate loopback service. The wrapper has no standalone GET subscription or legacy HTTP+SSE support. The shutdown grace period starts at stdin EOF. While stdin is open there is no application-level deadline or concurrency limit.

Run `npm test` with loopback access to exercise authenticated recovery, replay, concurrent calls, cancellation and teardown against temporary local servers.

## What the receipt proves

- A trusted signing key signed the session metadata, count and final hash. The wrapper hashes events in request order, links each to its predecessor and correlates replies by JSON-RPC ID. The session UUID seeds the chain. Event hashes use SHA-256 over compact UTF-8 JSON with recursively sorted object keys and JavaScript number serialization. Signatures use [Node's Ed25519 implementation](https://nodejs.org/api/crypto.html).
- The first broken link identifies a local edit. A rewritten chain can fail at the root or signature without identifying a single step. This is evidence of what the wrapper observed. It cannot establish the server's internal side effects or permission enforcement. Actor and scope are operator-supplied labels unless an independent authority certifies them for the signing key. A process that can read the private key can sign its own records.
- By default the wrapper hashes entire argument and result/error values separately. Low-entropy values may be guessable. IDs, names, timestamps, actor, scope and statuses remain visible. Use `--raw` only for data you intend to retain. The wrapper forwards server stderr unchanged.
- The CLI persists signed snapshots. The library alone keeps session state in memory. The stdio side requires individual newline-delimited JSON-RPC messages.

## Library

The package exports `Recorder` and `verifyReceipt` from `src/receipt.ts`. Pass parsed client and server messages to `observe`, then call `finish(privateKey, exitCode)`. Verification accepts parsed JSON, a separate public KeyObject and optional `{scope, allow, requireSuccess, authority, actor}` checks. See the CLI and integration tests for executable examples.

## Check the interactive inspector

![Optional browser inspector](inspector.png)

For the [terminal inspector](../README.md#try-it-in-your-terminal), use `npm start`. For the optional browser interface, run `npm run viewer` and open [the inspector](http://127.0.0.1:4317). The initial page uses locally generated evidence. To test the file picker, run `npm run demo:trust` in a second terminal. In **Open receipt**, choose files from the printed offline example directory.

| Form field | Demo file |
| --- | --- |
| Receipt or disclosure | `show.json` |
| Signer public key | `worker.pub` |
| Authority public key | `authority.pub` |
| Anchor proof | `proof.json` |
| Witness public key | `witness.pub` |

Choose a call from the menu or use **Previous** and **Next**. Expand **SHA-256 hashes** for the selected event or open **Verification details** for the session ID, root, identity and witness checks. **Show JSON** includes any raw payloads present in the file.

Use **↑/↓** to change calls, **J** for JSON and **O** to open a file. In the demo, **T** edits a copy, **C** switches sessions and **R** resets the demo.

After verification the imported view shows the certified workload, pinned receipt and disclosed tea stock. The demo keys are disposable. Obtain trusted keys separately for real evidence.

`npm test` exercises the HTTP API. For a full browser check, use the optional Chromium setup below and run `npm run test:viewer`. It starts another inspector on a temporary port, tests desktop and mobile sizes, verifies field disclosure, checks tampering and imports an edited file that must fail. The server accepts only the listed static assets and two JSON endpoints on IPv4 loopback. Keep sensitive raw receipts out of screenshots and imported evidence out of shared browser profiles.

## Test OAuth with a local provider

The optional integration test runs [oidc-provider](https://github.com/panva/node-oidc-provider) and a separate MCP resource on temporary loopback ports. It drives headless Chromium through the provider’s development sign-in and consent screens. It uses a disposable account and an in-memory provider. The development sign-in accepts arbitrary credentials, so this exercises the OAuth protocol without testing a production identity backend.

Install the isolated dependencies once. Skip the browser installation if the matching Playwright Chromium headless shell is already cached.

```sh
npm ci --prefix integration --ignore-scripts --no-audit --no-fund
integration/node_modules/.bin/playwright-core install chromium --only-shell
npm run test:provider
```

The test checks discovery, one native public client registration, PKCE code exchange and two successive refresh token rotations in separate wrapper processes. The resource checks the opaque access token, audience and inventory scope before each call. The verifier checks one hashed receipt and one raw receipt. The test scans provider output, browser console messages, CLI output, receipts and encrypted files for observed credentials and their URL-encoded forms. It reports only the stage and HTTP statuses on failure and removes the disposable files on normal exit. Run with loopback access and a working Chromium sandbox.

### Keycloak with Podman

With the same integration dependencies and browser installed, start your local Podman machine if needed and run `npm run test:keycloak`. The test pulls `quay.io/keycloak/keycloak:26.4.7` if missing. It publishes an ephemeral loopback port and creates a disposable development realm, a local user and a five-minute, single-use [Keycloak initial access token](https://www.keycloak.org/securing-apps/client-registration). It leaves the image cached and removes the container after the run. Use a local Podman connection.

Chromium submits the Keycloak sign-in form. The CLI discovers the realm, registers a public client, exchanges the PKCE code and rotates the grant across two new processes. A separate MCP server validates Keycloak signatures using the realm’s public keys and checks the issuer, audience and inventory scope. The realm assigns an audience mapper for this local resource. The test captures Keycloak console logs with HTTP access logging disabled, along with CLI and browser output. A test-only observer passes credential values through an in-memory child process channel to check for leaks. It never writes a token trace.

The Keycloak run first disconnects three SSE calls mid-frame. Each scenario checks for exactly one POST, one execution and one signed event. Resumed streams replay the last progress frame to check that the client receives it only once.

| During reconnection | Expected result |
| --- | --- |
| The six-second access token expires during a seven-second retry delay | The CLI refreshes before the first GET and receives the saved result. |
| Keycloak revokes the access token as the first GET arrives | The resource confirms revocation, returns 401 and accepts the new token on a second GET with the same cursor. |
| Keycloak revokes both the access token and the refresh grant | The refresh fails with `invalid_grant`. One signed `incomplete` call passes integrity verification and fails `--require-success`. A restart cannot replay the grant or call. |

After revocation, the test enables mandatory Keycloak consent for the registered client and uses a fresh Chromium session for each attempt. It declines consent, kills the CLI before the browser callback reaches the handler, then kills it after Keycloak issues tokens but before the response reaches the store. A test-only observer holds the callback and token response at those two points. The next login rejects the delayed callback from the previous attempt. For the second crash, the test checks that the access token is active before killing the CLI and inactive before expiry afterward. A separate token endpoint probe must return `invalid_grant` for the abandoned refresh token.

The test repeats the post-issuance crash with five additional failures. It increases access token lifetime to 60 seconds after the SSE tests so the outage can span multiple timeouts without expiring the token.

| Failure | Recovery check |
| --- | --- |
| The helper receives `SIGKILL` after saving the encrypted record and before sending the first revocation | The token is still active and the dead helper left a lock. The next login reclaims the lock and revokes both saved tokens before browser authorization. |
| The helper receives `SIGKILL` after Keycloak returns HTTP 200 for access-token revocation and before the refresh-token request is sent | Introspection shows the unexpired access token is inactive and the refresh token is still active. The next login safely repeats access-token revocation and revokes the refresh token. Keycloak then rejects the abandoned refresh token with `invalid_grant`. |
| The helper receives `SIGKILL` just before deleting `.cleanup` after both revocations return HTTP 200 | Keycloak reports both tokens inactive before restart. The encrypted record and stale lock remain. A blocked wrapper leaves the record unchanged. The next login reclaims the lock, repeats both revocations safely and removes the record before browser authorization. |
| The helper receives `SIGKILL` after deleting `.cleanup` and syncing the directory, just before releasing `.cleanup.lock` | Both tokens are inactive. The dead helper’s lock remains without a cleanup record or staged write. The next login reclaims the lock before browser authorization and sends no more revocation requests. |
| Podman pauses the disposable Keycloak container during revocation | The helper retains the record. Another login uses explicit endpoints to reach the revocation step while discovery is unavailable. Both requests fail, the encrypted record stays byte-for-byte intact and the browser stays closed. After Podman resumes Keycloak, a login using discovery completes cleanup. |

When a cleanup record survives, the test checks the exact token pair and client ID over private IPC and verifies both revocation responses. Every recovery checks Keycloak introspection and refresh rejection and confirms removal of the cleanup files. The leak scan includes the encrypted records captured before recovery. Pausing Keycloak can leave requests queued, so the test requires safe retries even if Keycloak processes a timed-out request after resuming.

After each failure a new wrapper receives the interrupted call as input. It must stop before sending a request, refreshing the revoked token or creating another receipt. The test checks that dead process locks are reclaimed and that the encrypted pending grant, client profile and original receipt are unchanged. The final retry reuses the registration without another initial access token. Only the new tool request runs, and the original incomplete receipt still verifies. The credential scan includes failed attempts and tokens issued just before the forced interruption.

### Selective disclosure after Keycloak and SSE interruptions

After reauthorization, `npm run test:keycloak` runs four more calls with encrypted disclosure vaults. The server executes each POST once, drops the stream mid-frame, revokes the access token on the first resume GET and returns 401. The wrapper must rotate the refresh token with Keycloak. The test kills the wrapper at four points.

| Crash point | Evidence and recovery |
| --- | --- |
| The new refresh token is synced to `.next` before installation | The checkpoint discloses the argument. Restart promotes the staged token. The next new call uses it. |
| A resumed GET has delivered new progress and a result without its terminating blank line | The client sees the replayed progress ID only once. Only the argument can be disclosed. |
| The client received the resumed result while stdin remains open | Both the argument and result can be disclosed. The session still has checkpoint status. |
| Keycloak issued the rotated token but the wrapper has yet to save it | The argument remains available offline. Only `.pending` remains for the grant. Even a fresh output path cannot bypass reauthorization. |

The test verifies presentations with public keys, rejects unavailable fields and rejects every checkpoint under `--require-success`. It compares the receipt and vault before and after restart, counts tool executions and resume requests, and scans presentations, receipts, vaults, grant files and logs for captured credentials and a private argument excluded from disclosure. Duplicate calls deliberately submitted as new requests with fresh paths and valid credentials are outside the wrapper’s replay protection.

The test resource uses a separate confidential client for [Keycloak token introspection and revocation checks](https://www.keycloak.org/securing-apps/oidc-layers). It checks that an access token can still pass local signature and expiry checks after Keycloak marks it inactive. The CLI remains a public client. An incomplete receipt means the wrapper did not receive a final reply. The test server already executed the tool, so retrying the call manually could repeat its effects.
