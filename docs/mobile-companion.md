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

The phone can also create saved tasks, start eligible agents, send plain-text input, and stop current sessions. Phone-created tasks are saved in **Review** and, when started, run in that project's shared checkout rather than an isolated worktree; the phone cannot choose a branch or worktree. Do not start one alongside other work that changes the same checkout. Task creation does not start an agent. Input is one line of plain text and cannot send terminal control characters. It is admitted only to the exact current live session: a phone may type ahead during a provider-confirmed foreground turn or reply at its ordinary prompt, but cannot send to an unconfirmed, replaced, interrupted, or approval/question wait. A lost acknowledgement is not replayed; check the desktop before retrying. The phone cannot approve permissions or answer provider approval dialogs—use the desktop for those safeguards. Conversation and task content may contain sensitive information. Phone input, Stop, and agent launches act under your local account; an agent can indirectly use tools, setup scripts, files and connected services. Review projects, prompts, and agent permissions before pairing. The phone cannot directly open a shell, browse files or edit desktop settings.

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

For the relay, use disposable projects and a phone on cellular data or genuinely separate Wi-Fi, with no VPN or direct access to the desktop's LAN. Open the bare phone origin in a signed-out browser: it must load without a hosting login and reveal no tasks. Pair, switch between projects without scanning another QR, create a harmless task, and open its inbox row and full available recent thread. Leave that chat open while the desktop produces multiple harmless replies; each must appear without tapping **Refresh** or otherwise navigating. Send harmless agent input and verify the desktop result. Exercise **Stop**, both confirming and cancelling it, and verify each outcome on desktop. Confirm that a bounded/partial thread and any unavailable-history fallback are labeled rather than presented as a complete transcript. While the chat remains in the foreground, briefly drop and restore the socket path; it must recover and resume live updates without returning only to the inbox. Then switch away and back, lock/unlock the phone and return to the chat; confirm it reconnects and catches up without a fresh pairing or manual refresh. Revoke and verify the phone loses access; rescanning the old QR must not restore control. Restarting the runtime must also end access. Repeat once in private browsing or after clearing the phone site's storage and expect a fresh QR.

This is the **real-device acceptance checklist**, not an assertion that it has passed. Record the phone OS/browser, network path, desktop build identity, relay/phone asset identity, and each observed result. Do not call relay pairing supported beyond this checklist until it has passed over cellular or separate Wi-Fi without a VPN.

**For Serve:**

Use a disposable project and harmless existing task for the first check. On the phone, turn off Wi-Fi and disconnect Tailscale. Open the HTTPS URL in a new browser tab: the page should be unreachable. Reconnect Tailscale and open the same URL **before pairing**: the page should load, but no tasks should be visible. Pair from the desktop, start and stop the disposable task, and verify its status changes on the desktop. Revoke access, then refresh the phone: it should no longer display the task or accept commands. Only switch to a real project after these checks pass.

## Development status and current handoff

### Fresh-agent working instructions

Read `AGENTS.md` and this handoff first. Confirm `feature/mobile-companion`, the intended worktree, and its upstream before acting; briefly summarize the current state and next action. Keep token use low: read targeted files, respond concisely, and do not repeat investigation already recorded here. Use Astra for important planning, architecture, or hard debugging; Sol for most coding, substantive fixes, and reviews; and Terra for routine investigation, testing, documentation, and straightforward changes. Delegate independent work in parallel when useful, with narrow scopes.

Prioritize real-phone verification and reliability while preserving functionality and security. Do not deploy, operate a live instance, or use real providers without explicit permission.

**Standing user instruction for completed mobile companion work:** after appropriate validation, commit and push each completed unit to the verified `feature/mobile-companion` upstream. Stage only intended changes, confirm the remote, report blockers, and never force-push.

`3f872560` (**Keep mobile chats current with relay hints and safe working input**) is the pushed implementation at `origin/feature/mobile-companion`. It follows `fc203e71`, which merged local `main` at `6c580285`. The desktop-wide relay workflow is in `912d9006` and bounded conversations in `6e15c3c9`. Tailscale Serve remains an explicit alternative until the relay passes the real-device gates; there is no permanent Quarterdeck relay or hosted default.

**Current candidate, not deployed or real-device verified:** A foreground relay chat explicitly opts into encrypted, content-free change hints. Hints carry no project, task, status, revision, conversation, or command data; they only trigger ordinary authenticated reads. They are coalesced and rate-bounded, may be missed, and are never updates, receipts, or delivery/timing guarantees. The phone restores the opt-in after socket resume and uses bounded ordinary reads as catch-up. An independent all-project discovery watchdog continues while push is active, so a missed hint cannot indefinitely hide a project-list change. If a selected project is temporarily absent from discovery, the phone retains its selected scope and draft, disables mutations, and waits for a fresh snapshot rather than silently switching projects or discarding work.

The candidate also permits one-line phone input during a provider-confirmed working turn or ordinary ready prompt, but only for the exact live session and launch identity; the final native write checks that identity again. Interrupted sessions and approval/question waits remain ineligible. The compact status and Stop control are present; Stop still requires confirmation and cancels if the exact session changes. Pi worker counts remain observed activity only, while Claude/Codex user-blocking subagent waits remain attention safeguards rather than worker counts.

Repository validation passed after the merge: 245 tests passed, 7 skipped, and three typechecks passed. This is implementation evidence, not deployment or real-device acceptance. The previously observed intermittent `ECONNRESET` is unresolved and has only been exercised in test/retry paths; do not treat the reconnect changes as proof that it is fixed. Earlier screenshots showed an **Interrupted** task; the cause and whether earlier input was delivered remain unknown. Likewise, earlier pairing confirmation and Windows helper/deployment checks do not prove live input, live chat updates, or a locally linked/symlinked installed feature build.

Use a matching desktop renderer/runtime and hosted assets from `3f872560`; runtime protocol 21 and relay protocol 1 still apply. Fully reload the phone page after publishing. Older desktop or phone assets can lack structured conversations or push subscription support and must fall back to ordinary reads or desktop history, not be mistaken for a complete conversation or working live updates.

### Next safe real-device check

1. Deploy matching hosted assets and install/reopen the matching desktop feature build; use a disposable project and cellular or separate Wi-Fi without a VPN. Do not test against a mismatched renderer/runtime or stale phone page.
2. Keep a foreground chat open through several harmless desktop replies without Refresh, then test brief socket loss, app switch, lock/unlock, and return to the thread. Record whether it catches up and whether the intermittent `ECONNRESET` recurs; preserve only non-secret relay/tunnel diagnostics.
3. Test harmless input during a provider-confirmed working turn and an ordinary ready prompt. Confirm that interrupted, approval/question, replacement-session, and temporarily unavailable-project states reject input without delivery; verify every result against desktop state. Confirm a temporary project-list omission retains the selected thread/draft, disables controls, and recovers only after an authoritative snapshot.
4. Exercise Stop confirmation and cancellation, Start, project switching, reload, revocation, and runtime restart. Confirm bounded/unavailable history is labeled. Do not describe relay input as supported or remove Serve until these observations are recorded.

### Disposable relay test deployment

Keep the split deployment: Netlify serves the dedicated trusted static phone origin and a separate Node relay serves WebSockets. The page origin must stay distinct from the relay because it handles pairing secrets. A Quick Tunnel is disposable only; for a stable endpoint choose a named tunnel or managed single-instance relay before use. Serve remains available while this relay path is unverified.

1. From the primary `feature/mobile-companion` checkout, with Node 22+, Cloudflared, and the signed-in Netlify CLI available, use [`scripts/start-companion-test.ps1`](../scripts/start-companion-test.ps1) with the operator-local phone origin and existing site ID. Stop only a relay or tunnel you started for an earlier test. Keep those values in ignored local notes, never in this guide, logs, screenshots, or handoffs.

   ```powershell
   .\scripts\start-companion-test.ps1 `
     -PhoneOrigin 'https://your-test-site.netlify.app' `
     -Deploy -NetlifySiteId '<existing-project-id>'
   ```

   Without `-Deploy`, the helper pauses for manual upload to the same site. The site must load without a hosting login, serve the generated files unchanged, and apply `_headers`; publish only `hosted-companion/dist/`, not the repository or desktop runtime. `-VerifyOnly` checks the public deploy and stops its temporary processes without changing Windows user settings; with `-Deploy`, it still publishes.
2. Keep the helper open after `Verified`: it owns the loopback relay and tunnel. A bare relay `404` is expected; a `502` usually means Cloudflared cannot reach loopback. The helper retries one unreachable Quick Tunnel before publishing. If it fails, inspect only its final status, curl exit code, and per-attempt tunnel logs.
3. A restarted Quick Tunnel changes `QUARTERDECK_RELAY_ORIGIN`; rebuild/redeploy the phone assets and update that setting together. Fully quit and reopen the installed feature build from the normal Windows shortcut—shell-only environment changes do not reach it. A helper check is not proof that a locally linked/symlinked install has the feature build. If installation is necessary, confirm first: [the paired link workflow](../DEVELOPMENT.md#development-and-internal-runtimes) replaces the linked CLI and installed desktop.
4. After the check, revoke the grant and use **Ctrl+C** to stop the helper's relay and tunnel. Its Windows user environment values persist; remove them when retiring the disposable setup. Never share QR codes, pairing URLs, tunnel tokens, CLI credentials, or local-site values.

Before broader rollout, review relay admission/abuse limits, hosting-log privacy, and restart/update behavior. Always-on hosting does not keep a desktop or its agents running; managed default and packaged self-host options are not implemented.

The disposable static phone-site details remain only in the ignored operator-local `docs/mobile-companion.local.md`; do not copy them into this guide, logs, or handoffs.

**Where to start in the code:**

- [`src/companion/runtime.ts`](../src/companion/runtime.ts) owns desktop-side sharing and dispatches task actions through the existing lifecycle service. [`relay-gateway.ts`](../src/companion/relay-gateway.ts) connects the desktop to the relay; [`gateway.ts`](../src/companion/gateway.ts) is the separate Serve transport. Never expose the main desktop runtime.
- [`mobile.ts`](../src/companion/mobile.ts) is the phone UI, [`phone-transport.ts`](../src/companion/phone-transport.ts) handles its transport, and [`remote-companion-section.tsx`](../web-ui/src/components/settings/remote-companion-section.tsx) is the desktop pairing UI.
- [`relay/README.md`](../relay/README.md) documents the standalone relay. It forwards encrypted messages and does not authorize task actions or store project state.

For local validation, start with `npm test -- test/runtime/companion/ test/integration/companion-relay.integration.test.mjs test/integration/companion-push.integration.test.mjs test/integration/mobile-companion.integration.test.ts test/integration/companion-mobile-workflow.integration.test.mjs`. If you change the relay service, install its dependencies with `npm ci --prefix relay --ignore-scripts` and run `npm run test:companion:relay`. For hosted assets, use `npm run build:companion:hosted` with the relay origin set as shown above. Use this guide and the relay README rather than older handoffs that describe Cloudflare tunnels as the intended setup.

## Troubleshooting

- **Relay pairing stalls:** Check that the PC and phone clocks are set automatically, the desktop is awake, and the phone's static host permits WebSocket connections to the configured relay. A request stamped more than a minute away from desktop time is rejected. Scan a fresh QR after fixing connectivity.
- **Project too large:** Relay mode rejects oversized snapshots rather than sending a partial board. Switch to a smaller available project; the desktop pairing remains active.
- **Serve page unreachable:** Check that Tailscale is connected on both devices, your access rules allow the phone, and `tailscale serve status` shows the expected private HTTPS URL. Do not turn on Funnel to fix connectivity.
- **Serve reaches an unavailable backend:** Check that the computer is awake, the companion is enabled, and Serve targets the companion's exact loopback port. Do not change the listener's bind address.
- **Unexpected host or denied request:** Use the exact HTTPS URL printed by Serve, not a short device name, IP address, custom alias, or HTTP URL. If the QR expired, generate a fresh link and open it in the phone browser, not an embedded QR preview.
- **Connection lost after a tap:** Check the task state before acting again. A missing acknowledgement does not mean the task command failed.
- **Relay reconnects fail after a reload:** Check that the phone browser still permits the phone origin's site data and that the 24-hour grant has not expired. Clearing site data or using private browsing can require a new pairing; a desktop runtime restart, revocation, or expired grant always does.
- **Lost phone:** Revoke its Quarterdeck pairing. If you used Serve, also remove the device from your tailnet. Review all available projects for actions taken during relay access.
