# Pair a phone with Quarterdeck

The mobile companion is a small web page paired with your desktop through a relay. The computer runs agents and owns all task state. The phone can disconnect without stopping them. It is not a remote desktop, terminal, or replacement for installing Quarterdeck.

## Pair through a hosted relay (no VPN)

On a desktop with relay support configured, open **Settings → Remote companion** and enable the companion. It is off by default and does not contact the relay until enabled. The desktop remembers your choice and checks the relay at startup when enabled; enabling does not create an invitation or grant phone access.

When the relay is ready, choose **Pair phone**, scan the QR code and open it in your phone browser. No project selection, app, VPN, separate account, or router configuration is needed on the phone. This grants access to recent structured conversations and task actions for **all available saved projects**, including projects added while access is active. Review the projects and agent permissions first. The desktop must stay awake and online.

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

**Relay** pairs to the desktop, not the selected project. **Activity** is the home screen: it shows recent agent tasks across projects, grouped into **In Progress** and **Review**, with the project identified on each card. It does not list saved tasks that have never run or tasks in Trash. Activity is bounded and labels partial results. Open **Project** to choose a project, see its full available task list, create a task, or open its Trash. An older desktop that does not support Activity opens to project tasks instead. On a task card, **Shared** means the task uses the project checkout rather than an isolated worktree. A branch label is saved task information, not a live checkout indicator; if only the saved base is available, the card shows `from <baseRef>` instead. Phone cards always use the tinted Dock treatment; there is no phone card-style setting, and desktop appearance remains unchanged.

On **Project** and **Activity** cards, the red file-diff icon below the status icon shows that the desktop last reported uncommitted changes for the task’s checkout when matching worktree metadata is available. Tasks that share a checkout may show the same indicator. No icon doesn’t mean the checkout is clean; the phone doesn’t scan Git or expose files.

Open a row to see the exact task’s available recent thread. **Back** returns to the screen you opened it from without stopping the agent. The thread can contain verified user prompts and assistant replies from the task’s provider history. It is a bounded replacement view (at most 24 recent source messages, projected to at most 28 displayed entries and a 128 KiB response), not a terminal token stream, raw control stream, complete transcript, or proof of agent state. It can omit older history, compacted material, or content that does not fit the bound; the phone labels that limitation rather than inventing missing turns.

Conversation availability depends on the task’s provider history and current desktop runtime. If the history source is unavailable, unsupported, invalid, or belongs to a changed session, the phone must not present a made-up thread; it can show separately labeled task-prompt and saved-reply fallback text when those are available, otherwise use the desktop for history. An older compatible runtime or stale phone assets may not support the structured conversation request at all; update/reload the matching desktop and phone assets, or use the desktop to read the conversation.

The phone can also create saved tasks, start eligible agents, send plain-text input, and stop current sessions. Phone-created tasks are saved in **Review**. In **New task**, select the project at the top. Switching projects keeps the title and instructions but resets model and workspace choices. **Shared checkout** uses the project directory; avoid running other work that changes the same checkout. Choose **Worktree** to isolate changes using the base branch shown by the desktop. This requires a Git project with a usable branch. Older runtimes only support the shared checkout. In **New task**, the default **Create & start** saves the task and then requests Start only after the desktop confirms the exact new task in an unchanged project. If confirmation is interrupted or the board changes, check the saved task before starting it manually. **Save only** leaves it in Review without starting an agent.

**Launch settings:** Expand **Model settings** in **New task** to choose the agent, model and thinking level, or leave it closed to use defaults. The desktop supplies the choices and each model’s supported levels. In a conversation, **… → Task actions → Launch** is a read-only view of the saved starting choices, not the effective session settings. The phone cannot change the current session’s model or thinking today; use the agent’s own desktop controls where available. This does not change the saved launch settings. Older runtimes may not expose launch options.

**Trash:** Open a task and choose **… → Move to Trash**. Confirming stops the agent and task workspace terminals but keeps the work. Open **Trash** below **Review** in **Project** to see the selected project’s trashed tasks. Use **Restore** on the task’s row, then confirm to return it to Review. If it has a saved conversation, restoring can resume the agent. Permanent deletion is not available on the phone. If the project changes during confirmation, refresh the list and check the task again.

Input is multiline plain text: **Enter** inserts a newline, and only the explicit **Send** button submits it. The phone rejects terminal control sequences. For multiline messages, the desktop wraps the text as a single paste before submitting it. It is admitted only to the exact current live session: a phone may type ahead during a provider-confirmed foreground turn or reply at its ordinary prompt, but cannot send to an unconfirmed, replaced, interrupted, or approval/question wait. A lost acknowledgement is not replayed; check the desktop before retrying. The phone cannot approve permissions or answer provider approval dialogs—use the desktop for those safeguards. Conversation and task content may contain sensitive information. Phone input, Stop, and agent launches act under your local account; an agent can indirectly use tools, setup scripts, files and connected services. Review projects, prompts, and agent permissions before pairing. The phone cannot directly open a shell, browse files or edit desktop settings.

To remove phone access, revoke it in desktop Settings. To stop relay contact as well, turn the companion off. Neither action stops tasks already running or reverses an accepted action. The opt-in is saved, but phone grants are held in memory: after a desktop runtime restart, wait for the relay to become ready and pair again.

## Mobile design principles

- Keep the primary job visible: scan tasks, read and reply, or write instructions. Give secondary actions a labeled place under **…** or a settings disclosure instead of adding permanent toolbar controls.
- Reuse desktop design conventions where they fit, including names, grouping, and icons. Phone list cards always use tinted **Dock**; there is no phone appearance setting, and the desktop appearance is unchanged. The tint reflects the task color, not its status. Keep navigation and actions visually separate: **Trash** is a destination; **Move to Trash** is a command.
- Keep list cards 87px tall in Activity, Project, and Trash. Vertically center the title and any metadata as a single group, with a 4px gap only when metadata is present. Clamp titles to two lines and keep project, branch, and **Shared** metadata on one non-wrapping row where applicable. Truncate overflow. No conversation previews or visible status words in lists. Put the upper-right 14px desktop-style status icon, or its stack with the red file-diff icon, centered in the dark 34px Dock channel with a 6px icon gap rather than on the first title line; provide accessible status names.
- Give each view its own top row. **Activity:** Activity/Project switcher, Refresh activity icon, and text **New task**. **Project:** the switcher, project picker, and text **New task**. No logo or plus icon in these rows. **Trash** is a separate destination under Project, with its own row: Back to Project, **Trash**, a read-only project badge with the desktop project icon, and a Refresh Trash icon. Manual refresh fetches current data; it is not the push mechanism or a substitute for automatic updates and catch-up.
- Lay out headers, control groups, forms, and confirmation buttons horizontally first. Stack only as width requires; wrap whole controls before shrinking touch targets or hiding essential labels.
- Show full task identity and status in task details. Require explicit confirmation for Stop, Move to Trash, and Restore; keep the action, the exact task (full title on the Trash/Restore confirmation card), and clearly labeled Cancel and action buttons. Skip taglines that repeat headings or actions, but keep errors, blockers, and uncertain outcomes visible.
- Match the visible heights of peer controls in a row and align their vertical centers. Home toolbar controls are 36px tall visually, centered within 44px touch targets. Preserve 44px touch targets even for small icons. Check 320px layouts with long titles, model names, multiline drafts and the keyboard open. Let secondary settings scroll rather than crowding the default view.

## Build and reload the mobile UI

The relay companion uses hosted assets only. From the repository root, set the relay origin and run:

```powershell
$env:QUARTERDECK_RELAY_ORIGIN = 'https://relay.example.org'
npm run build:companion:hosted
```

This creates `hosted-companion/dist/`; it does not deploy the assets or update a running desktop. After an operator updates the configured phone origin with matching assets, **reload the page in the phone browser**. The **Refresh** button inside the page fetches task data, not new UI code. Rebuilding in another worktree does not change the configured phone site. Backend changes still require the normal paired rebuild and restart.

## Verify your installation

Use a matching desktop renderer/runtime, relay build, and hosted phone assets, with two disposable projects and a phone on cellular data or separate Wi-Fi, without a VPN or direct access to the desktop LAN. Confirm the intended builds before installing or deploying; reload the hosted page in the phone browser.

1. **Pair and navigate.** The bare phone origin loads signed out, with no hosting login or task data. Pair once and switch projects without a new QR. Activity shows session-backed rows from both projects, not saved-only or trashed tasks. Open a row from the other project, verify the exact chat and Back destination, and inspect the selected project’s separate list and Trash. Bounded and unavailable history must be labeled.
2. **Create and manage.** Switching projects in New task keeps draft text but resets launch and workspace choices. Exercise shared checkout, a worktree with its displayed base, and a folder-only project. Verify **Save only** stays in Review, **Create & start** saves and launches exactly once with the chosen launch settings, and separate **Start** works. Test cancel and confirm for Stop, Move to Trash, and Restore; verify the desktop outcome, including preservation of work and eligible conversation resume.
3. **Send and switch live settings.** At a provider-confirmed working turn and an ordinary ready prompt, Enter adds a line and explicit Send delivers the multiline text exactly once as one message. Interrupted, approval/question, replaced-session, and unavailable-project states must reject input without delivery; a temporarily missing project retains the selected thread/draft and disables mutations until an authoritative snapshot arrives. An interrupted acknowledgement must not replay a mutation or silently trigger Start. For each supported provider, verify the [live-settings contract](#live-model-and-thinking-requirements), including acknowledged effective model/thinking, unchanged saved Launch, and continuity of the current conversation. Launch choices alone do not count.
4. **Reconnect and catch up.** Leave chat in the foreground for multiple harmless desktop replies without Refresh. Briefly drop and restore the socket, switch apps, lock/unlock, and reload; confirm recovery and catch-up without a fresh QR or manual refresh while the grant and runtime remain active. In the foreground cases the open thread must recover, not just the inbox. Record any `ECONNRESET` without collecting secrets.
5. **End access.** Revoke and confirm loss of access and rejection of the old QR. Pair again to test runtime restart independently: it must require fresh pairing. Confirm revocation does not stop running work. Repeat in private browsing or after clearing site storage and expect a fresh QR when no grant is retained.

This is the **real-device acceptance checklist**, not an assertion that it has passed. Record the phone OS/browser, network path, exact desktop/relay/phone build identities, and each observed result. Do not claim production support without matching-build results.

## Development status and current handoff

**NOT production ready.** The current `feature/mobile-companion` branch has not been deployed as a matching desktop, relay, and phone release. Live task model and thinking switching is required for full production scope and blocks release; it is not follow-up work.

The user pairs a phone by QR to monitor and manage tasks across all available saved projects. The relay only forwards encrypted messages. The desktop checks each action against the active grant and current task state. Revocation or a runtime restart ends access without stopping running tasks.

### Mobile feature priorities

| Priority | Scope |
| --- | --- |
| Activity parity | Verify cross-project navigation on a phone first. Desktop-style unread Review tracking and next-waiting-agent navigation are not included. |
| Real-phone reliability | Verify reconnect and catch-up across app switching, screen lock and network changes. Verify input arrives once and revocation removes access. Keep missing or partial data clearly labeled. |
| Live model and thinking | **Release blocker.** Keep read-only **Launch** separate from live controls under **Task actions**. Implement and verify live switching against the exact current session across the supported providers; Pi alone is not full support. |
| Desktop-only boundaries | No raw shell or terminal stream, file/Git workspace, provider permission approvals, or permanent delete from the phone. |

#### Live model and thinking requirements

New-task launch choices and the read-only saved **Launch** view are all that exist today. No interactive PTY provider has a verified mobile live-settings operation. Pi’s managed extension is an exact-session, idle-only candidate, not a verified implementation. Claude Code and Codex native PTY control paths remain unresolved; their separate structured SDK/app-server sessions do not control the open PTY. Do not silently narrow the production scope to the first provider that works. Start with [`docs/conventions/session-lifecycle.md`](conventions/session-lifecycle.md), `src/terminal/agent-session-adapters.ts` and `src/server/project-task-lifecycle-service.ts`.

Validate requested values against the trusted catalog, distinguish ready from busy, and recheck the grant, project, card incarnation, session and launch at execution. Show only confirmed effective settings, separately from launch defaults. A lost acknowledgement is unknown and must not cause replay. Never inject terminal commands, restart silently, or replace the conversation owner. Verify stale identity, rejection and continuity with synthetic fixtures first; real-provider checks require explicit authorization.

### Fresh-agent working instructions

Read `AGENTS.md` and the relevant sections here. For UI work, start with [Mobile design principles](#mobile-design-principles). Keep investigations and replies focused.

**Use the cheapest model that can do the job reliably.** Default to Terra for routine implementation, test runs, screenshot reviews, documentation and authorized deployments. Use Sol for complex implementation, debugging or review; use higher reasoning or Astra only when the work warrants it or the user requests it. Give delegated work narrow scopes and verify the results.

Check `git status -sb` and the local `feature/mobile-companion` tip first; the remote may lag.

Confirm authorization before committing or pushing; never force-push. Do not deploy, install, restart the desktop, disturb the relay/tunnel or use real providers without explicit permission.

### What is implemented versus live

- **Hosted assets:** The stable-ngrok test setup published the relay-only phone page and verified its public assets and headers. The linked Windows build opened the relay-only Settings and generated a pairing QR. These checks do not establish a successful phone session or reconnect. Later UI changes still need their own matching build and deployment.
- **Creation:** Switching projects preserves draft text but resets project-specific choices. Shared checkout is the default. Worktree requires the desktop’s current usable Git base. Model settings expand on demand. Create validates cached choices and the exact base; passive snapshots do not discover models. **Create & start** requires a confirmed save and the exact next revision, scope, task identity and eligibility. A later status check must not trigger Start. Receipt reconciliation fingerprints the schema-parsed command to avoid duplicate saves after interrupted acknowledgements.
- **Activity, project tasks and chat:** Activity rows are for discovery only. Opening one checks its project token and task creation time against a fresh project snapshot before showing Chat. Project tasks and Trash remain separate from Activity. The compact thread header truncates only a long project name, keeps the exact status visible, and wraps long task titles onto two lines when needed; the full title remains available to assistive technology. **…** contains launch details, Stop and Move to Trash. Stop opens a bounded confirmation naming the full task title and project; a changed task or session cancels it. With no live session, the reply composer is hidden unless a draft, pending send, or temporary recovery needs it; Start and useful guidance remain visible. Restore can resume an agent. Trash is reversible and lifecycle-owned; no permanent delete. Enter inserts a newline and Send explicitly submits.
- **Offline UI review:** The external `qd-ui-review/remote-trash-synthetic-R7KZ3k/index.html` gallery covers desktop Settings at 1280/1440/1920px and mobile Activity, Project, Trash, and Restore at 320/390/430px. It uses synthetic data only, with no credentials, and is not release or real-device acceptance. Never publish fixture assets built against `relay.invalid`.

### Reliability constraints and open risks

The foreground phone page opts into encrypted, content-free change hints. Hints carry no project, task, status, revision, conversation, or command data; they only trigger ordinary authenticated reads. They are coalesced and rate-bounded, may be missed, and are never updates, receipts, or delivery/timing guarantees. The phone restores the opt-in after socket resume and uses bounded ordinary reads as catch-up. An independent all-project discovery watchdog continues while push is active, so a missed hint cannot indefinitely hide a project-list change. Activity is a separate, read-only projection limited to 16 project reads, 1,024 scanned cards, 64 rows and 180 KiB of JSON. It returns `partial` on omissions and never supplies launch or session IDs. A row is not a substitute for a project snapshot. If a selected project is temporarily absent from discovery, the phone retains its selected scope and draft, disables mutations, and waits for a fresh snapshot rather than silently switching projects or discarding work.

The candidate also permits multiline phone input during a provider-confirmed working turn or ordinary ready prompt, but only for the exact live session and launch identity; the final native write checks that identity again. Interrupted sessions and approval/question waits remain ineligible. The compact status and Stop control are present; Stop still requires confirmation and cancels if the exact session changes. Pi worker counts remain observed activity only, while Claude/Codex user-blocking subagent waits remain attention safeguards rather than worker counts.

**Real-device acceptance is still open.** Earlier phone smoke tests do not establish acceptance or a fix for intermittent `ECONNRESET`. Record results against the desktop, relay, and phone builds being released.

Use a matching desktop renderer and runtime. The relay's pairing wire still uses `/v1`; update a self-hosted relay to a build that provides `/v1/ready` before using the new desktop settings. The relay upgrade does not change the phone origin or require a rebuild if assets are unchanged. Fully reload the phone page after updating its hosted assets. Older desktop or phone assets can lack structured conversations or push subscription support and must fall back to ordinary reads or desktop history, not be mistaken for a complete conversation or working live updates.

### Production release gates

- **Source and publication:** Reconcile the candidate with the release base and pass Linux, macOS, and Windows CI on that source. Before the first companion-capable tag is published, enable immutable GitHub Releases; follow the [companion artifact rollout policy](../RELEASE_WORKFLOW.md#companion-artifacts-and-rollout). A versioned relay bundle or hosted phone candidate is not a deployment.
- **Relay upgrade and rollback:** Rehearse the [self-hosted relay cutover](../relay/README.md#stage-and-switch-releases) from the previous version with the same config and hostname. Verify public `/v1/ready`, previous/current desktop and phone compatibility (including mixed-build fallback), and reconnect with an existing unexpired grant while the desktop remains up. Retain the previous prepared relay and verified phone bundle and prove rollback; never overlap relay processes. If supervised service support is offered, verify service restart and host reboot recovery as well. Desktop updates never upgrade or restart the relay.
- **Trusted hosting:** Provision the separate trusted phone origin and verify the pinned relay and actual response headers. Promotion is operator-managed, not automatic; promote a compatible relay before a phone build that requires it and reload the phone page. Do not deploy, install, or restart without authorization.
- **Live settings and matching-build acceptance:** Verify the live model/thinking contract above and complete [real-device acceptance](#verify-your-installation) with matching desktop renderer/runtime, relay, and hosted phone assets. Neither local synthetic checks nor a staged/public artifact substitutes for these results.

### Disposable relay test deployment

For the Windows development setup, Netlify serves the dedicated phone origin and ngrok exposes the loopback relay. The two origins must stay distinct. This helper is not the production launcher; see [relay operation](../relay/README.md) for self-hosting on Windows, macOS, or Linux.

With ngrok installed and authenticated on the test PC, save `phoneOrigin`, `netlifySiteId`, and `ngrokOrigin` in the ignored `docs/mobile-companion.local.json` file. The first two values identify the existing Netlify site. `ngrokOrigin` is the assigned HTTPS development domain, not an authtoken. From the checkout, run `.\scripts\start-companion-test.ps1 -Deploy`. The helper starts the loopback relay and ngrok, verifies public reachability, and deploys only if the current assets or headers differ. Keep that window open while testing. Ctrl+C stops the processes started by this run; it leaves the stable desktop URLs configured. Restart Quarterdeck after changing those URLs, not after every relay restart.

Use ngrok for disposable testing with synthetic data, not as a production default: its cloud inspector still records connection metadata, including request paths, even when the helper disables local HTTP inspection. Leave full capture off. Do not share logs containing room locators or credentials.

For a relay you host elsewhere, run the [relay](../relay/README.md) and its tunnel or TLS proxy separately. On the Windows test desktop, pass `-ExistingRelayOrigin 'https://relay.example.test'` to the helper along with `-PhoneOrigin`. The helper checks the existing service without starting or stopping it. Tunnel credentials stay on the relay host. The helper skips publishing when the public phone assets and security headers already match. Moving the relay behind the same hostname does not require a new phone build or desktop configuration; keep only one relay active.

Without `-Deploy`, the helper pauses for manual upload. `-VerifyOnly` leaves Windows user settings unchanged; it does not cancel a separately specified `-Deploy`. If the helper reports a publish failure, verify the live assets before retrying. A successful frontend-only publish does not update the desktop runtime. Use the [paired link workflow](../DEVELOPMENT.md#development-and-internal-runtimes) only when you intend to replace the installed development build. After the check, revoke the phone grant and stop the test helper. Remove its saved Windows user environment values if you retire the test setup.

**Where to start in the code:**

- [`src/companion/runtime.ts`](../src/companion/runtime.ts) owns desktop-side sharing and dispatches task actions through the existing lifecycle service. [`relay-gateway.ts`](../src/companion/relay-gateway.ts) connects the desktop to the relay. Never expose the main desktop runtime.
- `src/companion/mobile-protocol.ts` and `mobile-runtime-domain.ts` define and enforce relay requests. `mobile-launch-options.ts` validates choices and projects saved preferences. `mobile-ui.ts` coordinates scopes, drafts and receipts; `mobile-launch-view.ts`, `mobile-trash-view.ts`, `mobile-shell.ts` and the mobile style modules own controls and layout.
- [`mobile.ts`](../src/companion/mobile.ts) is the phone UI entry point, [`phone-transport.ts`](../src/companion/phone-transport.ts) handles its transport, and [`remote-companion-section.tsx`](../web-ui/src/components/settings/remote-companion-section.tsx) is the desktop pairing UI.
- [`relay/README.md`](../relay/README.md) documents the standalone relay. It forwards encrypted messages and does not authorize task actions or store project state.

For local validation, select affected cases from `test/runtime/companion-mobile.test.ts`, `test/runtime/companion/` and `test/integration/companion-mobile-workflow.integration.test.mjs`. Add relevant adapter, lifecycle or relay checks for backend changes. Follow `docs/testing.md` for affected typechecks and isolation. If you change the relay service, install its dependencies with `npm ci --prefix relay --ignore-scripts` and run `npm run test:companion:relay`. For hosted assets, use `npm run build:companion:hosted` with the relay origin set as shown above. Use this guide and the relay README rather than older handoffs that describe Cloudflare tunnels as the intended setup.

## Troubleshooting

- **Relay unavailable:** Check that the desktop has both configured origins and that the relay version and reverse proxy support the WebSocket readiness route. A working phone site or an empty HTTP 404 from the relay does not prove readiness. After correcting a desktop origin, restart the desktop so it picks up the new value.
- **Relay pairing stalls:** Check that the desktop is awake, the phone site's policy allows the pinned relay, and the desktop and phone clocks are set automatically. A request stamped more than a minute away from desktop time is rejected. Scan a fresh QR after fixing connectivity.
- **Project too large:** Relay mode rejects oversized snapshots rather than sending a partial board. Switch to a smaller available project; the desktop pairing remains active.
- **Unexpected host or denied request:** Use the exact configured HTTPS origin, not an IP address, custom alias, or HTTP URL. If the QR expired, generate a fresh link and open it in the phone browser, not an embedded QR preview.
- **Connection lost after a tap:** Check the task state before acting again. A missing acknowledgement does not mean the task command failed.
- **Relay reconnects fail after a reload:** Check that the phone browser still permits the phone origin's site data and that the 24-hour grant has not expired. Clearing site data or using private browsing can require a new pairing; a desktop runtime restart, revocation, or expired grant always does.
- **Lost phone:** Revoke its Quarterdeck pairing. Review all available projects for actions taken during relay access.
