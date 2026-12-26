# Companion WebSocket relay

This standalone Node service joins two **outbound** WebSockets. Neither endpoint opens an inbound listener. The relay has no database, filesystem writes, accounts, static assets, message history or replay. It forwards binary messages without interpreting them. It is not an authentication service: native clients can forge `Origin`, and TLS to the relay is not end-to-end encryption. Clients must authenticate the peer and encrypt application data before sharing sensitive content.

## Run

Install Node.js 22 or newer with npm on the relay host. Save a JSON config outside the checkout and release directories, for example:

```json
{
  "phoneOrigin": "https://phone.example.org",
  "port": 8080
}
```

From a Quarterdeck checkout on Windows, macOS, or Linux, run:

```sh
npm run relay:start -- --config "/path/to/relay-config.json"
```

On Windows, use a path such as `C:\QuarterdeckRelay\config.json`. From a standalone relay directory, use `npm start -- --config <path>`. The launcher installs only the relay dependencies from its own lockfile if missing, and runs in the foreground. For a supervised service, preinstall dependencies with `npm ci --omit=dev --ignore-scripts` in the relay directory and configure the supervisor to run `node start.js --config <absolute-path>` as an unprivileged user. Startup does not install an OS service, provision a tunnel or TLS, modify the desktop, or publish the phone site. If startup reports an installation lock after a forced stop, first confirm that no launcher or npm installer is still running for that directory. Only then remove `.relay-install.lock`. If startup reports an incomplete install, stop the relay and rerun the locked npm command above in the standalone directory.

`phoneOrigin` must be the exact **HTTPS origin of the trusted phone page** (no path, wildcard, or trailing slash). The listener defaults to `127.0.0.1:8080`; the optional JSON `host` must be a loopback address. Existing launches that set `PHONE_ORIGIN`, `HOST`, and `PORT` without `--config` still work with loopback or explicitly private IP binds. An occupied port fails without stopping the process already there. Use Ctrl+C to stop a foreground relay. `npm test` runs the standalone relay checks.

Run **one process, one replica**, behind a TLS-terminating proxy on a dedicated relay hostname (e.g. `relay.example.net`). Expose only `wss://` on the public side; keep the HTTP listener on loopback or a protected private link. Forward HTTP/1.1 WebSocket upgrade headers and the exact path and original Origin (including its absence). Do not rewrite or synthesize Origin. Disable caching, buffering, request/body tracing, and access logs containing paths, headers or IPs at every hop, including CDN and load balancer. Keep proxy idle timeouts above 60 seconds. Apply real-client IP connection/rate limits at the trusted edge: the process counts socket addresses only and ignores forwarded IP headers, so clients behind one proxy share its limits. Do not forward the desktop runtime.

Host the phone HTML/JS separately on the configured trusted origin with its own TLS certificate. Its CSP must allow `connect-src wss://relay.example.net`; no CORS wildcard, credentials, or proxying the phone page through the relay is required. A normal HTTP request, including `/`, returns an empty 404. To check readiness through the public proxy, use a WebSocket upgrade at `/v1/ready` with the configured phone `Origin`; expect a successful upgrade followed by a normal close. It creates no room and proves relay routing and origin configuration, not that a phone is paired or its site is deployed. Probe sparingly: probes count toward the same TCP admission limits.

No relay database or shared storage is needed. Restarting disconnects both sockets for every pair. While the desktop runtime is still up, an unexpired phone grant can resume when the desktop reopens its room on the same origin. A desktop restart, revocation, or expiry requires a fresh QR. Do not overlap replicas: each has a different in-memory room table.

## Stage and switch releases

The Quarterdeck GitHub release supplies a versioned relay bundle. Use the release staging tool from the checkout or a previously staged bundle:

```sh
node relay/update.mjs --version latest --stage-dir "/path/to/existing/releases"
```

From a standalone relay directory, run the same command with `node update.mjs`. Use an exact version such as `X.Y.Z` instead of `latest` to pin an upgrade. `latest` selects GitHub's latest stable product release; if it has no relay asset, staging stops. The updater requires an immutable GitHub release, verifies the bytes against GitHub's published SHA-256 digest, and checks the version and file allowlist. This is not verification against a separately pinned digest.

Use an existing, operator-owned staging root with no symlink components. On macOS, use the canonical path (for example, the path reported by `pwd -P`) if the path contains aliases such as `/var`. The updater writes `v<version>/quarterdeck-relay-staged.json` last. Only use a stage after the command succeeds and the marker's `version`, `sourceSha`, and `digest` match its output; a directory or marker filename alone does not mean the write finished. Staging installs no dependencies, edits no active config, and stops no process. It will not overwrite an occupied directory, including a prepared release with `node_modules`.

To activate an update, prepare the new directory and install its locked dependencies while the old relay is still running. Then stop the old relay, switch your supervisor to the new directory, and start it with the same config and relay hostname. Verify public `/v1/ready` and exercise an existing phone grant on disposable data. If it fails, stop the new process and start the previous one from its retained, prepared directory; do not restage over it. Keep both release directories but run only one relay. Pin and stage versions in your own automation; a Quarterdeck desktop update never restarts a self-hosted relay.

## Wire behavior

1. The desktop generates 16 cryptographically random bytes, encoded as 32 lowercase hex characters, and connects to `/v1/desktop/<room>` without Origin. Only this route creates a room. Do not include query strings or request a WebSocket subprotocol.
2. The phone connects to `/v1/phone/<room>` with its browser-supplied Origin. The first admitted phone occupies the slot; neither side can be replaced. Keep the room locator private. Knowledge of it can allow denial of service even if the application authenticates its peers.
3. Send opaque binary messages up to **256 KiB inclusive**, including when fragmented. No compression or application queue. Data sent before the phone joins is discarded; use an application-level pairing handshake, not a speculative first desktop message. Backpressure, policy violations, loss of heartbeat, or either socket closing tears down the pair. Clients must treat loss as ambiguous delivery, not replay commands. To reconnect, establish a new room desktop-first and reauthenticate.

## Operational bounds

- Up to 256 TCP sockets, 128 rooms, 32 sockets per immediate source IP. A single proxy IP can therefore carry at most 16 fully connected pairs, fewer while other sockets are open. Five seconds to upgrade; 8 KiB HTTP headers. At most 1,024 tracked addresses, aged out after inactivity.
- At most 4,096 TCP admissions/minute globally, 120/IP/minute. Fixed windows. Within each one-second window each peer may send 128 messages or ping/pong events totaling up to 4 MiB; aggregate limits are 8,192 events and 64 MiB. Exceeding a traffic budget disconnects the triggering pair.
- Bounded receiver fragmentation (128 fragments and 1,024 buffered chunks); if a send would take reported buffered bytes above 256 KiB the pair is terminated rather than buffered for later.
- Ping every 30 seconds; peers missing a pong by the next tick are disconnected. Unpaired desktop rooms expire at the first tick after two minutes. Normal service output contains only fixed lifecycle/configuration messages, never room, peer or payload identifiers. Do not enable Node network debug logging or process dumps in production.
