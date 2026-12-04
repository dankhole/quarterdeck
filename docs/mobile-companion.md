# Pair a phone using Cloudflare Tunnel

The mobile companion is a small web page for one saved Quarterdeck project. The computer runs the agents and owns all task state. The phone can disconnect without stopping them. It is not a remote desktop, terminal, or replacement for installing Quarterdeck.

## Before pairing

You need a running Quarterdeck desktop, a hostname on a domain you manage in Cloudflare, a Cloudflare Zero Trust account, and `cloudflared` running on the **same computer** as Quarterdeck. The phone needs a browser, not a VPN or an app. Quarterdeck does not provision infrastructure, collect a Cloudflare token, or change DNS. The computer must remain awake and online.

1. Choose a **dedicated hostname** (for example, `tasks.example.com`). Do not reuse an origin that serves other scripts or applications. Create a [Cloudflare Access self-hosted web application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/) for the entire hostname. Add an **Allow** policy restricted to your own identity; do not use Bypass or allow everyone.
2. In Cloudflare, [create a named tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/) and follow the connector installation instructions on the desktop computer. Treat the connector token as a secret. Add a published application route for that hostname, service type **HTTP**, service URL **`127.0.0.1:43921`** (or the unused companion port you choose). **Never target the Quarterdeck runtime port.** No router port forwarding is needed.
3. In the route's [origin settings](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/cloudflared-parameters/origin-parameters/), enable **Protect with Access** for the Access application's team and audience. Preserve the public hostname as the HTTP Host header. Disable CDN caching, script injection, and third-party analytics on this origin. This is private task content, not a public site. Do not use a Quick Tunnel or share a public preview URL.
4. Open the plain HTTPS hostname on the phone and complete Access sign-in **before** scanning a QR code. This checks the outer sign-in policy and avoids losing an expiring pairing link during an identity-provider redirect. If a signed-out browser can reach the companion without an Access challenge, fix the policy before continuing. A gateway error after sign-in is expected until the companion listener is enabled.

## Pair and control tasks

Select the project you want to share, then open **Settings → Remote companion**. Enter the exact public HTTPS origin (no path) and the same local port configured in the tunnel. Enable sharing, generate a pairing link, and scan the QR code directly from the desktop. Don't send a screenshot, paste the link into a support request, or share it through a link-preview service. Whoever redeems it first can act on that project. A pairing code expires after two minutes and works once. One phone can be paired at a time. Phone access expires 24 hours after pairing, even if the page stays open; generate and scan a fresh code to reconnect.

The phone uses the desktop’s dark board palette. **In Progress** and **Review** are stacked on one page, like the desktop task sidebar. Each heading includes its task count, so you can scan both groups without switching views. Cards show a status label and a short response preview where available. Trash is not shared. Start and stop apply to existing eligible tasks; starting an agent can run tools or configured worktree setup scripts under your local account. Review task prompts and agent permissions on the desktop before sharing. There is no remote shell, filesystem browser, permission approval, settings editor, or access to other projects.

To remove phone access, revoke it in desktop Settings. Disable sharing to close the companion listener entirely. Neither action stops tasks already running or reverses an action already accepted. Sharing and pairing are held in memory: after a runtime restart enable sharing and pair again. Removing a paired device does not reconfigure Cloudflare. Stop or remove the route before reusing this local port for any other service; the tunnel will forward to whatever subsequently listens there. To permanently retire the hostname, remove its tunnel route, Access application and unused connector in Cloudflare.

## Reload the mobile UI while developing

If you use a locally linked desktop build, install this capability once with the normal [paired link workflow](../DEVELOPMENT.md#development-and-internal-runtimes). After that:

1. Edit the companion UI in `src/companion/` in the checkout that owns the installed app.
2. Run `npm run build:companion` there. This rebuilds only the phone’s HTML, CSS, and JavaScript.
3. **Reload the page in the phone browser.** The **Refresh** button inside the page fetches task data, not new UI code.

A UI rebuild does not stop tasks, restart the gateway, or require a new pairing. Rebuilding in another worktree does not update the running app. Backend changes still require the normal paired rebuild and restart. Published installs use their packaged UI; don’t edit an installed app’s resources.

## Verify your installation

Use a disposable project and harmless existing task for the first check. Turn Wi-Fi off on the phone so the browser goes through the public route. In a signed-out browser confirm that Access asks for your identity. After signing in but **before pairing**, confirm the phone cannot list tasks. Pair from the desktop, start the disposable task, and verify its status changes on the desktop. Revoke access, then refresh the phone: it should no longer display the task or accept commands. Only switch to a real project after these checks pass.

## Troubleshooting

- **Access sign-in repeats or the QR expired:** finish Access sign-in in the phone browser first, generate a fresh link, and open it in that same browser, not an embedded QR preview.
- **Cloudflare shows an origin error:** verify the computer is awake, the connector is healthy, sharing is enabled, and the target is the companion's exact loopback port. Do not expose a different runtime or change its bind address to fix connectivity.
- **Unexpected host or denied request:** check the configured HTTPS origin and tunnel HTTP Host header. Authenticate at the plain hostname again if the Access session expired. Don't turn off Access or relax origin checks.
- **Connection lost after a tap:** check the task state before acting again. A missing acknowledgement does not mean the task command failed.
- **Lost phone:** revoke access immediately, end the phone's Access sessions in Cloudflare, and review the selected project's tasks on the desktop. Cloudflare terminates TLS and is a trusted intermediary. Pairing does not provide end-to-end encryption from the phone to Quarterdeck.
