# Pair a phone with Quarterdeck

The mobile companion is a small web page paired with your desktop through a relay. The computer runs agents and owns all task state. The phone can disconnect without stopping them. It is not a remote desktop, terminal, or replacement for installing Quarterdeck.

## Pair through a hosted relay (no VPN)

On a desktop with relay support configured, open **Settings → Remote companion** and choose **Pair phone**. No project selection is required. Selecting **Pair Phone** is explicit consent for that paired phone to read recent, structured task conversations — including user prompts and assistant replies — for **all available saved projects**, including projects added while access is active. Scan the QR code with the phone camera and open it in the browser. No app, VPN, separate account, or router configuration is needed on the phone. The desktop must stay awake and online. Review those projects, their prompts, and their agents before pairing.

The QR code is a secret, not just a link to the web app. It expires after two minutes and authorizes one pairing. The phone and desktop connect outbound to a relay; only the endpoints have the keys to read the task data. The relay can observe addresses, timing, traffic sizes and room identifiers, or interrupt a connection. The **hosted phone page is trusted**: whoever controls its scripts controls what happens to the pairing secret. Keep it on a separate, dedicated HTTPS origin with no analytics, third-party scripts, unrelated applications, or service workers. Don't share the QR or include it in diagnostics. The fragment is removed from the browser address after it is consumed, but that does not make screenshots or copied pairing URLs safe. Pairing uses a random secret in the QR fragment; `jose` encrypts each message with a standard AES-GCM JWE and distinct request/response keys derived for the room. This version does not provide forward secrecy: disclosure of the original QR secret can expose a recorded session, even after the invite expires.

After pairing, the phone tries to retain a non-extractable WebCrypto grant key in that browser profile's IndexedDB; it does not retain the QR secret or synchronize the grant to another device. Browser private mode, disabled/cleared site storage, expiry, or an unavailable desktop can require a fresh QR. A relay grant lasts up to 24 hours and can reconnect after a page reload or brief connection loss while the desktop runtime is running. Revoking access on desktop invalidates the desktop-side grant and prevents reconnection; it does not promise to erase browser-site data remotely. A runtime restart requires a new pairing because grants and operation receipts are memory-only. Commands aren't queued for an offline computer and mutations are not automatically replayed: if a connection drops just after Create, Start, Send, Stop, Trash, or Restore, check the desktop before acting again. An accepted command is not rolled back.

**Operator prerequisite:** This repository does not point installations at a public Quarterdeck relay. See [relay operation](../relay/README.md) for the service. A distributor or test operator must provide the trusted phone assets and relay, then supply the desktop runtime with `QUARTERDECK_PHONE_ORIGIN` and `QUARTERDECK_RELAY_ORIGIN` (distinct HTTPS origins). Do not accept either value from a QR code. Quarterdeck does not deploy either service.

For example, from the repository root in PowerShell, build the phone site for your relay (replace the example hostname):

```powershell
$env:QUARTERDECK_RELAY_ORIGIN = 'https://relay.example.org'
npm run build:companion:hosted
```

The generated `hosted-companion/dist/` assets and `_headers` are for the dedicated phone origin; the relay service's `PHONE_ORIGIN` and desktop's `QUARTERDECK_PHONE_ORIGIN` must both identify that same site. Desktop environment changes take effect on the next runtime launch. A hosted UI change requires a new static build and an operator-managed update of the phone assets.

Verify the headers on **all** phone-site responses before pairing: the generated `Content-Security-Policy` exactly (`default-src 'none'`; self-hosted scripts and styles; only the pinned `wss://` relay for connections; no base URL, forms, or embedding), `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, and `Strict-Transport-Security` with `max-age=31536000` (Netlify may also add `includeSubDomains; preload`). Serve the correct HTML, CSS, and JavaScript MIME types. Disable hosting-script injection and do not share this origin with other apps or service workers. The generated hosted JavaScript pins the relay origin at build time; a relay-origin change requires rebuilding and republishing the phone assets as well as updating the desktop configuration.

## Upgrade from the private-proxy companion

The private HTTPS proxy companion is no longer available. Revoke the old pairing and remove its external forwarding rules before reusing the address or port. Pairings do not migrate. Only pair again if you want the phone to access **all available projects**, not just the previously shared project.

## Control tasks

**Relay** pairs to the desktop, not the selected project. **Activity** is the home screen: it shows recent agent tasks across projects, grouped into **In Progress** and **Review**, with the project named on each row. It does not list saved tasks that have never run or tasks in Trash. Activity is bounded and labels partial results. Open **Project** to choose a project, see its full available task list, create a task, or open its Trash. An older desktop that does not support Activity opens to project tasks instead.

Open a row to see the exact task’s available recent thread. **Back** returns to the screen you opened it from without stopping the agent. The thread can contain verified user prompts and assistant replies from the task’s provider history. It is a bounded replacement view (at most 24 recent source messages, projected to at most 28 displayed entries and a 128 KiB response), not a terminal token stream, raw control stream, complete transcript, or proof of agent state. It can omit older history, compacted material, or content that does not fit the bound; the phone labels that limitation rather than inventing missing turns.

Conversation availability depends on the task’s provider history and current desktop runtime. If the history source is unavailable, unsupported, invalid, or belongs to a changed session, the phone must not present a made-up thread; it can show separately labeled task-prompt and saved-reply fallback text when those are available, otherwise use the desktop for history. An older compatible runtime or stale phone assets may not support the structured conversation request at all; update/reload the matching desktop and phone assets, or use desktop rather than treating a task preview as a full thread.

The phone can also create saved tasks, start eligible agents, send plain-text input, and stop current sessions. Phone-created tasks are saved in **Review**. In **New task**, select the project at the top. Switching projects keeps the title and instructions but resets model and workspace choices. **Shared checkout** uses the project directory; avoid running other work that changes the same checkout. Choose **Worktree** to isolate changes using the base branch shown by the desktop. This requires a Git project with a usable branch. Older runtimes only support the shared checkout. In **New task**, the default **Create & start** saves the task and then requests Start only after the desktop confirms the exact new task in an unchanged project. If confirmation is interrupted or the board changes, check the saved task before starting it manually. **Save only** leaves it in Review without starting an agent.

**Launch settings:** Expand **Model settings** in **New task** to choose the agent, model and thinking level, or leave it closed to use defaults. The desktop supplies the available choices. A model’s supported levels depend on the agent and its catalog. In a conversation, open **… → Task actions** to see saved launch settings or stop the agent. To change the model or thinking level in a running session, use the agent’s own desktop controls. This does not change the saved launch settings. Older runtimes may not offer these controls.

**Trash:** Open a task and choose **… → Move to Trash**. Confirming stops the agent and task workspace terminals but keeps the work. Open **Trash** below **Review** in **Project** to see the selected project’s trashed tasks. Use **Restore** on the task’s row, then confirm to return it to Review. If it has a saved conversation, restoring can resume the agent. Permanent deletion is not available on the phone. If the project changes during confirmation, refresh the list and check the task again.

Input is multiline plain text: **Enter** inserts a newline, and only the explicit **Send** button submits it. The phone rejects terminal control sequences. For multiline messages, the desktop wraps the text as a single paste before submitting it. It is admitted only to the exact current live session: a phone may type ahead during a provider-confirmed foreground turn or reply at its ordinary prompt, but cannot send to an unconfirmed, replaced, interrupted, or approval/question wait. A lost acknowledgement is not replayed; check the desktop before retrying. The phone cannot approve permissions or answer provider approval dialogs—use the desktop for those safeguards. Conversation and task content may contain sensitive information. Phone input, Stop, and agent launches act under your local account; an agent can indirectly use tools, setup scripts, files and connected services. Review projects, prompts, and agent permissions before pairing. The phone cannot directly open a shell, browse files or edit desktop settings.

To remove phone access, revoke it in desktop Settings or disable the companion to end its relay connection. Neither action stops tasks already running or reverses an action already accepted. Sharing and pairing are held in memory: after a runtime restart, enable the companion and pair again.

## Mobile design principles

- Keep the primary job visible: scan tasks, read and reply, or write instructions. Give secondary actions a labeled place under **…** or a settings disclosure instead of adding permanent toolbar controls.
- Follow desktop names and grouping. A task gets the same shaded card in Activity, Project, and Trash. A confirmation repeats the card so it’s clear which task the action affects. Keep navigation and actions visually separate: **Trash** is a destination; **Move to Trash** is a command.
- Keep project, task and status easy to identify. Skip explanatory taglines that repeat headings or actions. The Trash and Restore confirmations need only the action, task card, and buttons. Keep actual errors, blockers, and uncertain outcomes visible.
- Preserve 44px touch targets even for small icons. Check 320px layouts with long titles, model names, multiline drafts and the keyboard open. Let secondary settings scroll rather than crowding the default view.

## Build and reload the mobile UI

The relay companion uses hosted assets only. From the repository root, set the relay origin and run:

```powershell
$env:QUARTERDECK_RELAY_ORIGIN = 'https://relay.example.org'
npm run build:companion:hosted
```

This creates `hosted-companion/dist/`; it does not deploy the assets or update a running desktop. After an operator updates the configured phone origin with matching assets, **reload the page in the phone browser**. The **Refresh** button inside the page fetches task data, not new UI code. Rebuilding in another worktree does not change the configured phone site. Backend changes still require the normal paired rebuild and restart.

## Verify your installation

For the relay, use disposable projects and a phone on cellular data or genuinely separate Wi-Fi, with no VPN or direct access to the desktop's LAN. Open the bare phone origin in a signed-out browser: it must load without a hosting login and reveal no tasks. Pair, switch between projects without scanning another QR, use **Save only** and confirm the task stays in Review, then use **Create & start** for a separate harmless task and verify one launch on desktop. Open its task row and full available recent thread. Leave that chat open while the desktop produces multiple harmless replies; each must appear without tapping **Refresh** or otherwise navigating. Send harmless agent input and verify the desktop result. Exercise **Stop**, both confirming and cancelling it, and verify each outcome on desktop. Confirm that a bounded/partial thread and any unavailable-history fallback are labeled rather than presented as a complete transcript. While the chat remains in the foreground, briefly drop and restore the socket path; it must recover and resume live updates without returning only to the inbox. Then switch away and back, lock/unlock the phone and return to the chat; confirm it reconnects and catches up without a fresh pairing or manual refresh. Revoke and verify the phone loses access; rescanning the old QR must not restore control. Restarting the runtime must also end access. Repeat once in private browsing or after clearing the phone site's storage and expect a fresh QR.

This is the **real-device acceptance checklist**, not an assertion that it has passed. Record the phone OS/browser, network path, desktop build identity, relay/phone asset identity, and each observed result. Do not call relay pairing supported beyond this checklist until it has passed over cellular or separate Wi-Fi without a VPN.

## Development status and current handoff

### Mobile feature priorities

The phone is for monitoring work, opening the right conversation, and making a few deliberate task changes. It is not a miniature desktop workspace.

| Priority | Scope |
| --- | --- |
| Activity parity | Verify cross-project navigation on a phone first. Desktop-style unread Review tracking and next-waiting-agent navigation are not included. |
| Real-phone reliability | Verify reconnect and catch-up across app switching, screen lock and network changes. Verify input arrives once and revocation removes access. Keep missing or partial data clearly labeled. |
| Live model and thinking | Keep **Launch** as saved starting choices. Add live controls under **Task actions** only for providers that can report and acknowledge effective settings on the exact current session. |
| Desktop-only boundaries | No raw shell or terminal stream, file/Git workspace, provider permission approvals, or permanent delete from the phone. |

#### Live model and thinking requirements

No interactive PTY provider has an implemented and acknowledged mobile live-settings operation. Pi’s managed extension is the candidate for an exact-session, idle-only operation; the current Claude Code and Codex native PTYs have no verified control path. Their separate structured SDK/app-server sessions are not controllers for the open PTY. Start with [`docs/conventions/session-lifecycle.md`](conventions/session-lifecycle.md), `src/terminal/agent-session-adapters.ts` and `src/server/project-task-lifecycle-service.ts`.

Validate requested values against the trusted catalog, distinguish ready from busy, and recheck the grant, project, card incarnation, session and launch at execution. Show only confirmed effective settings, separately from launch defaults. A lost acknowledgement is unknown and must not cause replay. Never inject terminal commands, restart silently, or replace the conversation owner. Verify stale identity, rejection and continuity with synthetic fixtures first; real-provider checks require explicit authorization.

### Fresh-agent working instructions

Read `AGENTS.md`, this handoff and [Mobile design principles](#mobile-design-principles) first. Verify the branch and working tree before acting. Keep token use low: read targeted files, respond concisely, and do not repeat investigation already recorded here.

**Use the cheapest model that can do the job reliably.** Default to Terra for routine implementation, test runs, screenshot reviews, documentation and authorized deployments. Use Sol for complex implementation, debugging or review; use higher reasoning or Astra only when the work warrants it or the user requests it. Give delegated work narrow scopes and verify the results.

**Local source of truth:** Continue from local `feature/mobile-companion`. Check `git status -sb` and the branch tip before starting; the remote may not include the local candidate.

Confirm authorization before committing or pushing; never force-push. Do not deploy, install, restart the desktop, disturb the relay/tunnel or use real providers without explicit permission.

### What is implemented versus live

- **Hosted assets:** The stable-ngrok test setup published the relay-only phone page and verified its public assets and headers. The linked Windows build opened the relay-only Settings and generated a pairing QR. These checks do not establish a successful phone session or reconnect. Later UI changes still need their own matching build and deployment.
- **Creation:** Switching projects preserves draft text but resets project-specific choices. Shared checkout is the default. Worktree requires the desktop’s current usable Git base. Model settings expand on demand. Create validates cached choices and the exact base; passive snapshots do not discover models. **Create & start** requires a confirmed save and the exact next revision, scope, task identity and eligibility. A later status check must not trigger Start. Receipt reconciliation fingerprints the schema-parsed command to avoid duplicate saves after interrupted acknowledgements.
- **Activity, project tasks and chat:** Activity rows are for discovery only. Opening one checks its project token and task creation time against a fresh project snapshot before showing Chat. Project tasks and Trash remain separate from Activity. The compact thread header keeps task identity and status visible; **…** contains launch details, Stop and Move to Trash. Restore can resume an agent. Trash is reversible and lifecycle-owned; no permanent delete. Enter inserts a newline and Send explicitly submits.
- **Local evidence:** Focused phone, protocol, domain, catalog, Trash and synthetic two-project workflow checks passed, as did affected typechecks, scoped formatting, instruction checks and the hosted build. The external `qd-ui-review/companion-8b377/index.html` packet compares synthetic previews; `check.cjs` exercises 320, 390, 430 and 720px layouts. Do not publish validation assets built against `relay.invalid`.

### Reliability constraints and open risks

The foreground phone page opts into encrypted, content-free change hints. Hints carry no project, task, status, revision, conversation, or command data; they only trigger ordinary authenticated reads. They are coalesced and rate-bounded, may be missed, and are never updates, receipts, or delivery/timing guarantees. The phone restores the opt-in after socket resume and uses bounded ordinary reads as catch-up. An independent all-project discovery watchdog continues while push is active, so a missed hint cannot indefinitely hide a project-list change. Activity is a separate, read-only projection limited to 16 project reads, 1,024 scanned cards, 64 rows and 180 KiB of JSON. It returns `partial` on omissions and never supplies launch or session IDs. A row is not a substitute for a project snapshot. If a selected project is temporarily absent from discovery, the phone retains its selected scope and draft, disables mutations, and waits for a fresh snapshot rather than silently switching projects or discarding work.

The candidate also permits multiline phone input during a provider-confirmed working turn or ordinary ready prompt, but only for the exact live session and launch identity; the final native write checks that identity again. Interrupted sessions and approval/question waits remain ineligible. The compact status and Stop control are present; Stop still requires confirmation and cancels if the exact session changes. Pi worker counts remain observed activity only, while Claude/Codex user-blocking subagent waits remain attention safeguards rather than worker counts.

**Real-device acceptance is still open.** The previously observed intermittent `ECONNRESET` is unresolved and has only been exercised in test/retry paths; do not treat the reconnect changes as proof that it is fixed. Earlier screenshots showed an **Interrupted** task; the cause and whether earlier input was delivered remain unknown. Likewise, earlier pairing confirmation and Windows helper/deployment checks do not prove live input, live chat updates, or a locally linked/symlinked installed feature build.

Use matching desktop renderer/runtime and hosted assets from the same revision; the desktop runtime uses protocol 23 and the relay uses protocol 1. Fully reload the phone page after its configured origin receives updated assets. Older desktop or phone assets can lack structured conversations or push subscription support and must fall back to ordinary reads or desktop history, not be mistaken for a complete conversation or working live updates.

### Next safe real-device check

1. Only after authorization and confirming the intended source, deploy matching hosted assets and install/reopen the matching desktop feature build. Pair again after a runtime restart; use a disposable project and cellular or separate Wi-Fi without a VPN. Do not test against a mismatched renderer/runtime or stale phone page.
2. Keep a foreground chat open through several harmless desktop replies without Refresh, then test brief socket loss, app switch, lock/unlock, and return to the thread. Record whether it catches up and whether the intermittent `ECONNRESET` recurs; preserve only non-secret relay/tunnel diagnostics.
3. Test harmless input during a provider-confirmed working turn and an ordinary ready prompt. Check that Enter adds a line and that Send delivers both lines as one message. Confirm that interrupted, approval/question, replacement-session, and temporarily unavailable-project states reject input without delivery; verify every result against desktop state. Confirm a temporary project-list omission retains the selected thread/draft, disables controls, and recovers only after an authoritative snapshot.
4. Switch projects inside New task. Check that draft text survives but launch and workspace choices reset. Test shared checkout, an isolated worktree with its displayed base, and a folder-only project. Verify **Save only** and **Create & start** separately, including exactly one launch and matching saved model and thinking choices. Do not count this as a live settings change.
5. With two disposable projects, confirm Activity lists session-backed rows from both projects but excludes saved-only and trashed tasks. Open a row from the other project, verify its Chat identity, then verify Back returns to Activity. Check the project-scoped list and Trash, including restore. Exercise Stop confirmation and cancellation, Start, reload, revocation, and runtime restart. Confirm bounded/unavailable history is labeled. Do not describe relay input as supported until these observations are recorded.

### Disposable relay test deployment

Keep the split deployment: Netlify serves the dedicated trusted static phone origin and a separate Node relay serves WebSockets. The two origins must stay distinct. For local testing, take down any old Quick Tunnel before switching to the stable ngrok address; you do not need both.

With ngrok installed and authenticated on the test PC, save `phoneOrigin`, `netlifySiteId`, and `ngrokOrigin` in the ignored `docs/mobile-companion.local.json` file. The first two values identify the existing Netlify site. `ngrokOrigin` is the assigned HTTPS development domain, not an authtoken. From the checkout, run `.\scripts\start-companion-test.ps1 -Deploy`. The helper starts the loopback relay and ngrok, verifies public reachability, and deploys only if the current assets or headers differ. Keep that window open while testing. Ctrl+C stops the processes started by this run; it leaves the stable desktop URLs configured. Restart Quarterdeck after changing those URLs, not after every relay restart.

Use ngrok for disposable testing with synthetic data, not as a production default: its cloud inspector still records connection metadata, including request paths, even when the helper disables local HTTP inspection. Leave full capture off. Do not share logs containing room locators or credentials.

For a relay you host elsewhere, run the [relay](../relay/README.md) and its tunnel or TLS proxy separately. On the Windows test desktop, pass `-ExistingRelayOrigin 'https://relay.example.test'` to the helper along with `-PhoneOrigin`. The helper checks the existing service without starting or stopping it. Tunnel credentials stay on the relay host. The helper skips publishing when the public phone assets and security headers already match. Moving the relay behind the same hostname does not require a new phone build or desktop configuration; keep only one relay active.

**Preserving the current environment:** Do not run the disposable setup for a frontend-only check. The external review directory’s `frontend.ps1 -VerifyOnly` checks the existing site. A prior publish reported failure even though the intended files were live; verify before retrying. A frontend-only publish cannot enable the new runtime capabilities.

1. For an authorized fresh setup, first verify the checkout contains the intended changes. With Node 22+, Cloudflared, and the signed-in Netlify CLI available, use [`scripts/start-companion-test.ps1`](../scripts/start-companion-test.ps1) with the operator-local phone origin and existing site ID. Stop only a relay or tunnel you started for an earlier test. Keep those values in ignored local notes, never in this guide, logs, screenshots, or handoffs.

   ```powershell
   .\scripts\start-companion-test.ps1 `
     -PhoneOrigin 'https://your-test-site.netlify.app' `
     -Deploy -NetlifySiteId '<existing-project-id>'
   ```

   Without `-Deploy`, the helper pauses for manual upload to the same site. The site must load without a hosting login, serve the generated files unchanged, and apply `_headers`; publish only `hosted-companion/dist/`, not the repository or desktop runtime. `-VerifyOnly` leaves Windows user settings unchanged; it does not cancel `-Deploy`, which publishes (and consumes Netlify credits) if the current public assets or headers differ.
2. Keep the helper open after `Verified`: it owns the loopback relay and tunnel. A bare relay `404` is expected; a `502` usually means Cloudflared cannot reach loopback. The helper retries one unreachable Quick Tunnel before publishing. If it fails, inspect only its final status, curl exit code, and per-attempt tunnel logs.
3. A restarted Quick Tunnel changes `QUARTERDECK_RELAY_ORIGIN`; rebuild/redeploy the phone assets and update that setting together. Fully quit and reopen the installed feature build from the normal Windows shortcut—shell-only environment changes do not reach it. A helper check is not proof that a locally linked/symlinked install has the feature build. If installation is necessary, confirm first: [the paired link workflow](../DEVELOPMENT.md#development-and-internal-runtimes) replaces the linked CLI and installed desktop.
4. After the check, revoke the grant and use **Ctrl+C** to stop the helper's relay and tunnel. Its Windows user environment values persist; remove them when retiring the disposable setup. Never share QR codes, pairing URLs, tunnel tokens, CLI credentials, or local-site values.

Before broader rollout, review relay admission/abuse limits, hosting-log privacy, and restart/update behavior. Always-on hosting does not keep a desktop or its agents running; managed default and packaged self-host options are not implemented.

**Where to start in the code:**

- [`src/companion/runtime.ts`](../src/companion/runtime.ts) owns desktop-side sharing and dispatches task actions through the existing lifecycle service. [`relay-gateway.ts`](../src/companion/relay-gateway.ts) connects the desktop to the relay. Never expose the main desktop runtime.
- `src/companion/mobile-protocol.ts` and `mobile-runtime-domain.ts` define and enforce relay requests. `mobile-launch-options.ts` validates choices and projects saved preferences. `mobile-ui.ts` coordinates scopes, drafts and receipts; `mobile-launch-view.ts`, `mobile-trash-view.ts`, `mobile-shell.ts` and the mobile style modules own controls and layout.
- [`mobile.ts`](../src/companion/mobile.ts) is the phone UI entry point, [`phone-transport.ts`](../src/companion/phone-transport.ts) handles its transport, and [`remote-companion-section.tsx`](../web-ui/src/components/settings/remote-companion-section.tsx) is the desktop pairing UI.
- [`relay/README.md`](../relay/README.md) documents the standalone relay. It forwards encrypted messages and does not authorize task actions or store project state.

For local validation, select affected cases from `test/runtime/companion-mobile.test.ts`, `test/runtime/companion/` and `test/integration/companion-mobile-workflow.integration.test.mjs`. Add relevant adapter, lifecycle or relay checks for backend changes. Follow `docs/testing.md` for affected typechecks and isolation. If you change the relay service, install its dependencies with `npm ci --prefix relay --ignore-scripts` and run `npm run test:companion:relay`. For hosted assets, use `npm run build:companion:hosted` with the relay origin set as shown above. Use this guide and the relay README rather than older handoffs that describe Cloudflare tunnels as the intended setup.

## Troubleshooting

- **Relay pairing stalls:** Check that the PC and phone clocks are set automatically, the desktop is awake, and the phone's static host permits WebSocket connections to the configured relay. A request stamped more than a minute away from desktop time is rejected. Scan a fresh QR after fixing connectivity.
- **Project too large:** Relay mode rejects oversized snapshots rather than sending a partial board. Switch to a smaller available project; the desktop pairing remains active.
- **Unexpected host or denied request:** Use the exact configured HTTPS origin, not an IP address, custom alias, or HTTP URL. If the QR expired, generate a fresh link and open it in the phone browser, not an embedded QR preview.
- **Connection lost after a tap:** Check the task state before acting again. A missing acknowledgement does not mean the task command failed.
- **Relay reconnects fail after a reload:** Check that the phone browser still permits the phone origin's site data and that the 24-hour grant has not expired. Clearing site data or using private browsing can require a new pairing; a desktop runtime restart, revocation, or expired grant always does.
- **Lost phone:** Revoke its Quarterdeck pairing. Review all available projects for actions taken during relay access.
