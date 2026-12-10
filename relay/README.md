# Companion WebSocket relay

This standalone Node service joins two **outbound** WebSockets. Neither endpoint opens an inbound listener. The relay has no database, filesystem writes, accounts, static assets, message history or replay. It forwards binary messages without interpreting them. It is not an authentication service: native clients can forge `Origin`, and TLS to the relay is not end-to-end encryption. Clients must authenticate the peer and encrypt application data before sharing sensitive content.

## Run

Copy this directory (including `package-lock.json`, excluding `node_modules`). With Node 22 or newer, run `npm ci --omit=dev --ignore-scripts` here. `npm test` runs the loopback-only protocol tests. Set `PHONE_ORIGIN` to the canonical **HTTPS origin of the trusted phone page** (no path, trailing slash, wildcard, or default port). `HOST` defaults to `127.0.0.1`, `PORT` to `8080`. For example, in a POSIX shell:

```sh
PHONE_ORIGIN=https://phone.example.org npm start
```

Run **one process, one replica**, behind a TLS-terminating proxy on a dedicated relay hostname (e.g. `relay.example.net`). Expose only `wss://` on the public side; keep the HTTP listener on loopback or a protected private link. Forward HTTP/1.1 WebSocket upgrade headers and the exact path and original Origin (including its absence). Do not rewrite or synthesize Origin. Disable caching, buffering, request/body tracing, and access logs containing paths, headers or IPs at every hop, including CDN and load balancer. Keep proxy idle timeouts above 60 seconds. Apply real-client IP connection/rate limits at the trusted edge: the process counts socket addresses only and ignores forwarded IP headers, so clients behind one proxy share its limits. Do not forward the desktop runtime.

Host the phone HTML/JS separately on the configured trusted origin with its own TLS certificate. Its CSP must allow `connect-src wss://relay.example.net`; no CORS wildcard, credentials, or proxying the phone page through the relay is required. The relay returns empty 404s for normal HTTP requests, including `/`. Use a TCP liveness probe sparingly (probes count toward limits). No volume or shared storage is needed. Restarting, rolling over, or sending SIGTERM/SIGINT disconnects all pairs. Do not overlap replicas: each has a different in-memory room table.

## Wire behavior

1. The desktop generates 16 cryptographically random bytes, encoded as 32 lowercase hex characters, and connects to `/v1/desktop/<room>` without Origin. Only this route creates a room. Do not include query strings or request a WebSocket subprotocol.
2. The phone connects to `/v1/phone/<room>` with its browser-supplied Origin. The first admitted phone occupies the slot; neither side can be replaced. Keep the room locator private. Knowledge of it can allow denial of service even if the application authenticates its peers.
3. Send opaque binary messages up to **256 KiB inclusive**, including when fragmented. No compression or application queue. Data sent before the phone joins is discarded; use an application-level pairing handshake, not a speculative first desktop message. Backpressure, policy violations, loss of heartbeat, or either socket closing tears down the pair. Clients must treat loss as ambiguous delivery, not replay commands. To reconnect, establish a new room desktop-first and reauthenticate.

## Operational bounds

- Up to 256 TCP sockets, 128 rooms, 32 sockets per immediate source IP. Five seconds to upgrade; 8 KiB HTTP headers. At most 1,024 tracked addresses, aged out after inactivity.
- At most 4,096 TCP admissions/minute globally, 120/IP/minute. Fixed windows. Within each one-second window each peer may send 128 messages or ping/pong events totaling up to 4 MiB; aggregate limits are 8,192 events and 64 MiB. Exceeding a traffic budget disconnects the triggering pair.
- Bounded receiver fragmentation (128 fragments and 1,024 buffered chunks); if a send would take reported buffered bytes above 256 KiB the pair is terminated rather than buffered for later.
- Ping every 30 seconds; peers missing a pong by the next tick are disconnected. Unpaired desktop rooms expire at the first tick after two minutes. Normal service output contains only fixed lifecycle/configuration messages, never room, peer or payload identifiers. Do not enable Node network debug logging or process dumps in production.
