# Pair a phone using Tailscale Serve

The mobile companion is a small web page for one saved Quarterdeck project. The computer runs the agents and owns all task state. The phone can disconnect without stopping them. It is not a remote desktop, terminal, or replacement for installing Quarterdeck.

## Set up private HTTPS

1. [Install Tailscale](https://tailscale.com/download) on the computer running Quarterdeck and on your phone. Sign both into the same private Tailscale network (your *tailnet*) and keep both connected. Use a personal tailnet with only your trusted devices, or ask your tailnet admin to restrict access to the Serve HTTPS port to your identity or devices. The computer must remain awake and online.
2. Open **PowerShell as Administrator** on Windows, or Terminal on macOS. Run `tailscale serve status` first: don't overwrite an existing site. Then run this command (use an unused local port if `43921` is taken):

   ```sh
   tailscale serve http://127.0.0.1:43921
   ```

   If prompted, follow Tailscale's link to enable [HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates). The device's HTTPS name can appear in public certificate logs, even though the site is private. Keep this terminal open during the test.
3. Copy the `https://…ts.net` URL from the **Available within your tailnet** output. Use [Serve](https://tailscale.com/kb/1312/serve), **not Funnel**: Funnel exposes the endpoint to the public internet. Use the root of a dedicated HTTPS origin, not a path under another site. Never forward the main Quarterdeck runtime port. Quarterdeck does not install or configure Tailscale or manage its access rules.

No custom domain, router port forwarding, or separate browser sign-in is needed. Tailscale controls which devices can reach the page; Quarterdeck still requires pairing before the phone can read tasks or send commands.

## Pair and control tasks

Select the project you want to share, then open **Settings → Remote companion**. Enter the exact Tailscale Serve HTTPS URL (no path) and the local port you forwarded (`43921` by default, not the HTTPS port). Enable the companion, generate a pairing link, and scan the QR code directly from the desktop. Don't send a screenshot, paste the link into a support request, or share it through a link-preview service. Whoever can reach the companion and redeems the link first can act on that project. A pairing code expires after two minutes and works once. One phone can be paired at a time. Phone access expires 24 hours after pairing, even if the page stays open; generate and scan a fresh code to reconnect.

The phone uses the desktop’s dark board palette. **In Progress** and **Review** are stacked on one page, like the desktop task sidebar. Each heading includes its task count, so you can scan both groups without switching views. Cards show a status label and a short response preview where available. Trash is not shared. Saved tasks appear directly in Review. **Start** opens a fresh chat for an eligible saved task; use the desktop to resume an existing chat. **Stop** applies to the current running session. Starting an agent can run tools or configured worktree setup scripts under your local account. Review task prompts and agent permissions on the desktop before sharing. There is no remote shell, filesystem browser, permission approval, settings editor, or access to other projects.

To remove phone access, revoke it in desktop Settings. Disable the companion to close its listener entirely. Neither action stops tasks already running or reverses an action already accepted. Sharing and pairing are held in memory: after a runtime restart, enable the companion and pair again. Disabling the companion does not stop Serve. End a foreground Serve session with **Ctrl+C**; if you chose to run it in the background, [turn off that Serve mapping](https://tailscale.com/docs/reference/tailscale-cli/serve#disable-tailscale-serve) before reusing the loopback port for a different service.

If you previously configured a Cloudflare route for the companion, remove that route separately before switching. Changing the URL in Quarterdeck doesn't remove external forwarding rules. If a tunnel token was shared, rotate it, or delete the tunnel if it's no longer needed.

## Reload the mobile UI while developing

If you use a locally linked desktop build, install this capability once with the normal [paired link workflow](../DEVELOPMENT.md#development-and-internal-runtimes). After that:

1. Edit the companion UI in `src/companion/` in the checkout that owns the installed app.
2. Run `npm run build:companion` there. This rebuilds only the phone’s HTML, CSS, and JavaScript.
3. **Reload the page in the phone browser.** The **Refresh** button inside the page fetches task data, not new UI code.

A UI rebuild does not stop tasks, restart the gateway, or require a new pairing. Rebuilding in another worktree does not update the running app. Backend changes still require the normal paired rebuild and restart. Published installs use their packaged UI; don’t edit an installed app’s resources.

## Verify your installation

Use a disposable project and harmless existing task for the first check. On the phone, turn off Wi-Fi and disconnect Tailscale. Open the HTTPS URL in a new browser tab: the page should be unreachable. Reconnect Tailscale and open the same URL **before pairing**: the page should load, but no tasks should be visible. Pair from the desktop, start and stop the disposable task, and verify its status changes on the desktop. Revoke access, then refresh the phone: it should no longer display the task or accept commands. Only switch to a real project after these checks pass.

## Troubleshooting

- **Page unreachable:** Check that Tailscale is connected on both devices, your access rules allow the phone, and `tailscale serve status` shows the expected private HTTPS URL. Do not turn on Funnel to fix connectivity.
- **Serve reaches an unavailable backend:** Check that the computer is awake, the companion is enabled, and Serve targets the companion's exact loopback port. Do not change the listener's bind address.
- **Unexpected host or denied request:** Use the exact HTTPS URL printed by Serve, not a short device name, IP address, custom alias, or HTTP URL. If the QR expired, generate a fresh link and open it in the phone browser, not an embedded QR preview.
- **Connection lost after a tap:** Check the task state before acting again. A missing acknowledgement does not mean the task command failed.
- **Lost phone:** Revoke its Quarterdeck pairing and remove the lost device from your tailnet. Review the selected project's tasks on the desktop.
