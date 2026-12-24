# Pair a phone with Quarterdeck

The mobile companion is a small web page paired with your desktop through a relay, or with one selected project through private Tailscale Serve. The computer runs agents and owns all task state. The phone can disconnect without stopping them. It is not a remote desktop, terminal, or replacement for installing Quarterdeck.

## Pair through a hosted relay (no VPN)

On a desktop with relay support configured, open **Settings → Remote companion** and choose **Pair phone**. No project selection is required. Selecting **Pair Phone** is explicit consent for that paired phone to read recent, structured task conversations — including user prompts and assistant replies — for **all available saved projects**, including projects added while access is active. Scan the QR code with the phone camera and open it in the browser. No app, VPN, separate account, or router configuration is needed on the phone. The desktop must stay awake and online. Review those projects, their prompts, and their agents before pairing.

The QR code is a secret, not just a link to the web app. It expires after two minutes and authorizes one pairing. The phone and desktop connect outbound to a relay; only the endpoints have the keys to read the task data. The relay can observe addresses, timing, traffic sizes and room identifiers, or interrupt a connection. The **hosted phone page is trusted**: whoever controls its scripts controls what happens to the pairing secret. Keep it on a separate, dedicated HTTPS origin with no analytics, third-party scripts, unrelated applications, or service workers. Don't share the QR or include it in diagnostics. The fragment is removed from the browser address after it is consumed, but that does not make screenshots or copied pairing URLs safe. Pairing uses a random secret in the QR fragment; `jose` encrypts each message with a standard AES-GCM JWE and distinct request/response keys derived for the room. This version does not provide forward secrecy: disclosure of the original QR secret can expose a recorded session, even after the invite expires.

After pairing, the phone tries to retain a non-extractable WebCrypto grant key in that browser profile's IndexedDB; it does not retain the QR secret or synchronize the grant to another device. Browser private mode, disabled/cleared site storage, expiry, or an unavailable desktop can require a fresh QR. A relay grant lasts up to 24 hours and can reconnect after a page reload or brief connection loss while the desktop runtime is running. Revoking access on desktop invalidates the desktop-side grant and prevents reconnection; it does not promise to erase browser-site data remotely. A runtime restart requires a new pairing because grants and operation receipts are memory-only. Commands aren't queued for an offline computer and mutations are not automatically replayed: if a connection drops just after Create, Start, Send, or Stop, check the desktop before acting again. An accepted command is not rolled back.

**Operator prerequisite:** This repository does not point installations at a public Quarterdeck relay. See [relay operation](../relay/README.md) for the service. A distributor or test operator must publish the trusted phone assets and provision the relay once, then supply the desktop runtime with `QUARTERDECK_PHONE_ORIGIN` and `QUARTERDECK_RELAY_ORIGIN` (distinct HTTPS origins). Do not accept either value from a QR code. Without this configuration use the private HTTPS option below.

For example, from the repository root in PowerShell, build the phone site for your relay (replace the example hostname):

```powershell
$env:QUARTERDECK_RELAY_ORIGIN = 'https://relay.example.org'
npm run build:companion:hosted
```

Publish only `hosted-companion/dist/` to the dedicated phone origin. Apply the generated `_headers` as actual response headers if the host does not support that file natively. The relay service's `PHONE_ORIGIN` and desktop's `QUARTERDECK_PHONE_ORIGIN` must both identify that same site. Desktop environment changes take effect on the next runtime launch. A hosted UI change requires a new static build and upload, not a rebuild of the private Serve assets.

Verify the headers on **all** phone-site responses before pairing: the generated `Content-Security-Policy` exactly (`default-src 'none'`; self-hosted scripts and styles; only the pinned `wss://` relay for connections; no base URL, forms, or embedding), `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, and `Strict-Transport-Security` with `max-age=31536000` (Netlify may also add `includeSubDomains; preload`). Serve the correct HTML, CSS, and JavaScript MIME types. Disable hosting-script injection and do not share this origin with other apps or service workers. The generated hosted JavaScript pins the relay origin at build time; a relay-origin change requires rebuilding and republishing the phone assets as well as updating the desktop configuration.

## Alternative: set up private HTTPS with Tailscale Serve

1. [Install Tailscale](https://tailscale.com/download) on the computer running Quarterdeck and on your phone. Sign both into the same private Tailscale network (your *tailnet*) and keep both connected. Use a personal tailnet with only your trusted devices, or ask your tailnet admin to restrict access to the Serve HTTPS port to your identity or devices. The computer must remain awake and online.
2. Open **PowerShell as Administrator** on Windows, or Terminal on macOS. Run `tailscale serve status` first: don't overwrite an existing site. Then run this command (use an unused local port if `43921` is taken):

   ```sh
   tailscale serve http://127.0.0.1:43921
   ```

   If prompted, follow Tailscale's link to enable [HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates). The device's HTTPS name can appear in public certificate logs, even though the site is private. Keep this terminal open during the test.
3. Copy the `https://…ts.net` URL from the **Available within your tailnet** output. Use [Serve](https://tailscale.com/kb/1312/serve), **not Funnel**: Funnel exposes the endpoint to the public internet. Use the root of a dedicated HTTPS origin, not a path under another site. Never forward the main Quarterdeck runtime port. Quarterdeck does not install or configure Tailscale or manage its access rules.

No custom domain, router port forwarding, or separate browser sign-in is needed. Tailscale controls which devices can reach the page; Quarterdeck still requires pairing before the phone can read tasks or send commands.

### Pair through Serve

Select the project you want to share, then open **Settings → Remote companion**. Enter the exact Tailscale Serve HTTPS URL (no path) and the local port you forwarded (`43921` by default, not the HTTPS port). Enable the companion, generate a pairing link, and scan the QR code directly from the desktop. Don't send a screenshot, paste the link into a support request, or share it through a link-preview service. Whoever can reach the companion and redeems the link first can act on that project. A pairing code expires after two minutes and works once. One phone can be paired at a time. Phone access expires 24 hours after pairing, even if the page stays open; generate and scan a fresh code to reconnect.

## Control tasks

**Relay** pairs to the desktop, not the selected project. The phone opens to a project-selectable conversation inbox. Open a task to see that task’s full available recent thread, then use **Back** to return to the inbox; Back never stops work. The thread can contain verified user prompts and assistant replies from the task’s provider history. It is a bounded replacement view (at most 24 recent source messages, projected to at most 28 displayed entries and a 128 KiB response), not a terminal token stream, raw control stream, complete transcript, or proof of agent state. It can omit older history, compacted material, or content that does not fit the bound; the phone labels that limitation rather than inventing missing turns.

Conversation availability depends on the task’s provider history and current desktop runtime. If the history source is unavailable, unsupported, invalid, or belongs to a changed session, the phone must not present a made-up thread; it can show separately labeled task-prompt and saved-reply fallback text when those are available, otherwise use the desktop for history. An older compatible runtime or stale phone assets may not support the structured conversation request at all; update/reload the matching desktop and phone assets, or use desktop rather than treating a task preview as a full thread.

The phone can also create saved tasks, start eligible agents, send plain-text input, and stop current sessions. Phone-created tasks are saved in **Review** and, when started, run in that project's shared checkout rather than an isolated worktree; the phone cannot choose a branch or worktree. Do not start one alongside other work that changes the same checkout. Task creation does not start an agent. Text input cannot send terminal control characters. Conversation and task content may contain sensitive information. Phone input, Stop, and agent launches act under your local account; an agent can indirectly use tools, setup scripts, files and connected services. Review projects, prompts, and agent permissions before pairing. The phone cannot directly open a shell, browse files, approve permissions or edit desktop settings.

**Serve** remains bound to the selected project. Its phone page uses the desktop’s dark board palette and stacks **In Progress** and **Review** on one page. Cards show status and a short response preview. Trash is not shared. **Start** opens a fresh chat for an eligible saved task; use desktop to resume an existing chat. **Stop** applies to the running session. Serve cannot switch projects, create tasks, send agent input or view live output.

To remove phone access, revoke it in desktop Settings. Disable the companion to end its relay connection or close its Serve listener. Neither action stops tasks already running or reverses an action already accepted. Sharing and pairing are held in memory: after a runtime restart, enable the companion and pair again. Disabling the companion does not stop Tailscale Serve. End a foreground Serve session with **Ctrl+C**; if you chose to run it in the background, [turn off that Serve mapping](https://tailscale.com/docs/reference/tailscale-cli/serve#disable-tailscale-serve) before reusing the loopback port for a different service.

If you previously configured a Cloudflare route for the companion, remove that route separately before switching. Changing the URL in Quarterdeck doesn't remove external forwarding rules. If a tunnel token was shared, rotate it, or delete the tunnel if it's no longer needed.

## Reload the mobile UI while developing

For **Serve mode**, if you use a locally linked desktop build, install this capability once with the normal [paired link workflow](../DEVELOPMENT.md#development-and-internal-runtimes). After that:

1. Edit the companion UI in `src/companion/` in the checkout that owns the installed app.
2. Run `npm run build:companion` there. This rebuilds only the phone’s HTML, CSS, and JavaScript.
3. **Reload the page in the phone browser.** The **Refresh** button inside the page fetches task data, not new UI code.

A UI rebuild does not stop tasks, restart the gateway, or require a new pairing. Rebuilding in another worktree does not update the running app. Backend changes still require the normal paired rebuild and restart. Published installs use their packaged UI; don’t edit an installed app’s resources.

## Verify your installation

For the relay, use disposable projects and a phone on cellular data or genuinely separate Wi-Fi, with no VPN or direct access to the desktop's LAN. Open the bare phone origin in a signed-out browser: it must load without a hosting login and reveal no tasks. Pair, switch between projects without scanning another QR, create a harmless task, open its inbox row and full available recent thread, use Back to return to the inbox, send harmless agent input and Stop; verify each outcome on desktop. Confirm that a bounded/partial thread and any unavailable-history fallback are labeled rather than presented as a complete transcript. Then reload the phone page, briefly drop and restore its network, switch away and back, and lock/unlock it; confirm the grant reconnects without scanning again while it remains unexpired. Revoke and verify the phone loses access; rescanning the old QR must not restore control. Restarting the runtime must also end access. Repeat once in private browsing or after clearing the phone site's storage and expect a fresh QR.

This is the **real-device acceptance checklist**, not an assertion that it has passed. Record the phone OS/browser, network path, desktop build identity, relay/phone asset identity, and each observed result. Do not call relay pairing supported beyond this checklist until it has passed over cellular or separate Wi-Fi without a VPN.

**For Serve:**

Use a disposable project and harmless existing task for the first check. On the phone, turn off Wi-Fi and disconnect Tailscale. Open the HTTPS URL in a new browser tab: the page should be unreachable. Reconnect Tailscale and open the same URL **before pairing**: the page should load, but no tasks should be visible. Pair from the desktop, start and stop the disposable task, and verify its status changes on the desktop. Revoke access, then refresh the phone: it should no longer display the task or accept commands. Only switch to a real project after these checks pass.

## Development status

The opt-in relay implementation is on `feature/mobile-companion`. Tailscale Serve is an explicit alternative, not an automatic fallback. There is no permanent Quarterdeck relay or hosted default.

This branch contains unit and integration tests for the implementation, but those tests are not real-device acceptance evidence. The relay mobile protocol is version 1 and the desktop companion management API changed in runtime protocol 21; use a matching desktop renderer/runtime pair as described in [browser/runtime compatibility](../DEVELOPMENT.md#browserruntime-compatibility). A runtime or hosted phone page that predates the structured-conversation addition can fall back to its older task view or reject the new read; it is not evidence that a preview is a full conversation. Update the matching pair, then retry the bounded read or use desktop history. The hosted page needs a current browser with JavaScript, HTTPS WebSockets, WebCrypto, and browser storage for durable reconnect; IndexedDB is best-effort, so a phone can still pair for the current tab when persistent storage is unavailable. Cross-browser, background-suspension, conversation-history availability, and update compatibility remain unverified until the checklist above is recorded.

**Earlier baseline:** The Windows helper, [`scripts/start-companion-test.ps1`](../scripts/start-companion-test.ps1), verified a live deploy to the disposable Netlify site with `-VerifyOnly`: the public tunnel, assets, and headers passed. It stopped the relay and tunnel without changing Windows user settings. The operator later paired from a real phone and reported that leaving the page broke the pairing. At that time, they could not create tasks, view live output, or interact with a session. Start/Stop and revocation outcomes were not reported. The new desktop-wide workflow has not yet passed the real-phone gate. The test site's URL and Project ID are in the operator's local-only `docs/mobile-companion.local.md`.

### Next milestone: full mobile Quarterdeck

1. **Validate desktop-wide pairing.** Verify on a real phone that switching projects, switching apps, locking the phone, reloading, and brief network drops recover without re-pairing. Desktop revocation must prevent reconnection; the desktop stays authoritative for project state and task lifecycle actions.
2. **Validate one complete mobile workflow.** From the phone, switch projects, create a task, start it, open its chat, verify recent user and assistant messages, use Back to return to the inbox, then send input or stop it. Complete end-to-end validation before treating this as a supported replacement for the existing Serve fallback.
3. **Simplify to one connection flow.** Design the new experience around the relay. Once durable pairing and the mobile workflow pass on a real phone over cellular or separate Wi-Fi without a VPN, remove Tailscale Serve and its companion settings together. Until then, Serve remains an explicit alternative, not a fallback.

**Hosting decision:** Keep the test deployment split for now. Netlify serves the static phone assets; a separate Node process runs the WebSocket relay. A host that runs Node could eventually serve both from one process, but that would change the current Netlify deployment workflow. Keep the phone page on a distinct, trusted HTTPS origin from the relay either way: the page handles pairing secrets, and whoever controls its scripts must be trusted.

### Repeat the Windows test

1. Use the primary checkout of the feature branch. Stop only any relay and tunnel you started for an earlier test. With Node 22+, Cloudflared, and the signed-in Netlify CLI available, run the helper against the **existing disposable** Netlify project (the Project ID can be found in Netlify's Project details):

   ```powershell
   .\scripts\start-companion-test.ps1 `
     -PhoneOrigin 'https://your-test-site.netlify.app' `
     -Deploy -NetlifySiteId '<existing-project-id>'
   ```

   Without `-Deploy`, the helper pauses for a manual upload to the same site. Netlify's signed-in preview is not enough: the plain site must be public, serve the generated files unchanged, and apply `_headers`. Only publish `hosted-companion/dist/`, not the repo or the desktop runtime. Add `-VerifyOnly` to check the public deploy and clean up the temporary processes without changing Windows user settings. It still publishes to the disposable Netlify site when combined with `-Deploy`.
2. The helper starts the loopback relay and obtains the tunnel URL, builds the phone page for that URL, checks the public responses, and only then updates the Windows **user** environment. An empty `404` from the bare relay URL is expected; `502` usually means Cloudflared cannot reach the loopback relay. If the first Quick Tunnel never becomes reachable, the helper stops it and tries one fresh tunnel before publishing. If both attempts fail, check the last HTTP status and curl exit code alongside the per-attempt tunnel logs. A Quick Tunnel restart can change the URL: rebuild and redeploy the phone page and update `QUARTERDECK_RELAY_ORIGIN` together. The relay's `PHONE_ORIGIN` is the static site's URL and stays the same unless that site changes.
3. When the helper reports `Verified`, keep it running and fully quit and reopen the installed **feature build** from the normal Windows shortcut. Shell-only `$env:` settings do not reach a Start-menu launch. If installing the feature build is necessary, confirm first: [the paired link workflow](../DEVELOPMENT.md#development-and-internal-runtimes) replaces the linked CLI and installed desktop. Use a disposable project and the phone verification steps above. Do not share QR codes, pairing URLs, tunnel tokens, or CLI credentials in logs or handoffs.
4. On completion, revoke the phone grant and press **Ctrl+C** in the helper to stop the processes it started. The Windows user variables persist; remove them when retiring the test setup. Use a named tunnel or a managed single-instance relay if a stable URL is needed. The temporary public tunnel is for disposable data, not a production recommendation.

**Before broader rollout:** Review relay admission and abuse limits, hosting log privacy, and restart/update behavior. Always-on hosting does not keep Quarterdeck or its agents running when the desktop is off, and it does not by itself make pairing durable. A managed default and packaged self-host option are not implemented.

**Where to start in the code:**

- [`src/companion/runtime.ts`](../src/companion/runtime.ts) owns desktop-side sharing and dispatches task actions through the existing lifecycle service. [`relay-gateway.ts`](../src/companion/relay-gateway.ts) connects the desktop to the relay; [`gateway.ts`](../src/companion/gateway.ts) is the separate Serve transport. Never expose the main desktop runtime.
- [`mobile.ts`](../src/companion/mobile.ts) is the phone UI, [`phone-transport.ts`](../src/companion/phone-transport.ts) handles its transport, and [`remote-companion-section.tsx`](../web-ui/src/components/settings/remote-companion-section.tsx) is the desktop pairing UI.
- [`relay/README.md`](../relay/README.md) documents the standalone relay. It forwards encrypted messages and does not authorize task actions or store project state.

For local validation, start with `npm test -- test/runtime/companion/ test/integration/companion-relay.integration.test.mjs test/integration/mobile-companion.integration.test.ts test/integration/companion-mobile-workflow.integration.test.mjs`. If you change the relay service, install its dependencies with `npm ci --prefix relay --ignore-scripts` and run `npm run test:companion:relay`. For hosted assets, use `npm run build:companion:hosted` with the relay origin set as shown above. Use this guide and the relay README rather than older handoffs that describe Cloudflare tunnels as the intended setup.

## Troubleshooting

- **Relay pairing stalls:** Check that the PC and phone clocks are set automatically, the desktop is awake, and the phone's static host permits WebSocket connections to the configured relay. A request stamped more than a minute away from desktop time is rejected. Scan a fresh QR after fixing connectivity.
- **Project too large:** Relay mode rejects oversized snapshots rather than sending a partial board. Switch to a smaller available project; the desktop pairing remains active.
- **Serve page unreachable:** Check that Tailscale is connected on both devices, your access rules allow the phone, and `tailscale serve status` shows the expected private HTTPS URL. Do not turn on Funnel to fix connectivity.
- **Serve reaches an unavailable backend:** Check that the computer is awake, the companion is enabled, and Serve targets the companion's exact loopback port. Do not change the listener's bind address.
- **Unexpected host or denied request:** Use the exact HTTPS URL printed by Serve, not a short device name, IP address, custom alias, or HTTP URL. If the QR expired, generate a fresh link and open it in the phone browser, not an embedded QR preview.
- **Connection lost after a tap:** Check the task state before acting again. A missing acknowledgement does not mean the task command failed.
- **Relay reconnects fail after a reload:** Check that the phone browser still permits the phone origin's site data and that the 24-hour grant has not expired. Clearing site data or using private browsing can require a new pairing; a desktop runtime restart, revocation, or expired grant always does.
- **Lost phone:** Revoke its Quarterdeck pairing. If you used Serve, also remove the device from your tailnet. Review all available projects for actions taken during relay access.
