import type { DesktopStartupFailureMessage } from "../../src/core/api/desktop-runtime-protocol.js";
import { desktopCsp } from "./security-policy.js";
import { startupTypography } from "./startup-typography.js";

export type DesktopSurface = "starting" | "startup_failed" | "runtime_failed" | "renderer_failed" | "shutdown_failed";
export type DesktopSurfaceAction = "retry" | "reload" | "recover";

export function desktopSurfaceAction(value: string): DesktopSurfaceAction | null {
	for (const action of ["retry", "reload", "recover"] as const) {
		if (value === `app://quarterdeck/__desktop/${action}`) return action;
	}
	return null;
}

const COPY: Record<DesktopSurface, { title: string; detail: string }> = {
	starting: { title: "Starting Quarterdeck", detail: "Preparing the runtime and your workspace…" },
	startup_failed: {
		title: "Quarterdeck could not start",
		detail:
			"The runtime did not become ready. Check the desktop installation and try again. Existing saved workspace state is preserved.",
	},
	runtime_failed: {
		title: "The Quarterdeck runtime stopped",
		detail: "The runtime exited unexpectedly. Restart it explicitly to recover saved workspace state.",
	},
	renderer_failed: {
		title: "The Quarterdeck window stopped",
		detail: "The runtime is still available. Reload the window to recover its saved view.",
	},
	shutdown_failed: {
		title: "Quarterdeck could not finish shutting down",
		detail: "The runtime did not confirm a clean shutdown. Keep the application open and try Quit again.",
	},
};

type StartupFailure = DesktopStartupFailureMessage["code"] | "shell_cleanup_unconfirmed";

const FAILURE_COPY: Record<StartupFailure, string> = {
	shell_cleanup_unconfirmed:
		"Quarterdeck could not confirm that login-shell startup commands stopped. Quit Quarterdeck and check that those commands have stopped before reopening it. If you’re unsure, restart your Mac. Your saved settings and sessions are unchanged.",
	startup_failed: COPY.startup_failed.detail,
	ownership_unavailable:
		"Another runtime or maintenance operation owns this workspace. Close that owner or wait for it to finish, then try again. Quarterdeck will not replace an unverified owner.",
	incompatible_runtime:
		"An existing runtime uses an incompatible version. Quit that Quarterdeck CLI or app, then reopen this version. Workspace state will remain available.",
	recovery_custody_unconfirmed:
		"A prior runtime stopped without confirming cleanup. Check that its agents and background commands have stopped, then choose Recover sessions. If you cannot confirm they stopped, restart your computer before reopening Quarterdeck. Saved projects and session history are retained.",
	recovery_evidence_unverifiable:
		"Prior session cleanup cannot be verified from its saved process identities. Quarterdeck will keep recovery blocked. Restart your computer, then reopen Quarterdeck; if this persists, use diagnostics before retrying.",
	prior_processes_live:
		"Processes from a prior runtime are still running. Quarterdeck will not launch overlapping sessions. Quit the prior owner cleanly, or restart your computer before reopening.",
	identity_unavailable:
		"Quarterdeck could not verify this computer's runtime ownership identity. Recovery remains blocked. Restart your computer and reopen Quarterdeck; use diagnostics if identity verification still fails.",
};

export function startupSurface(surface: DesktopSurface, failureCode: StartupFailure = "startup_failed"): Response {
	const { title } = COPY[surface];
	const detail = surface === "startup_failed" ? FAILURE_COPY[failureCode] : COPY[surface].detail;
	const action = surface === "renderer_failed" ? "reload" : "retry";
	const label = surface === "renderer_failed" ? "Reload window" : "Try again";
	const link =
		surface === "starting" ||
		surface === "shutdown_failed" ||
		(surface === "startup_failed" && failureCode === "shell_cleanup_unconfirmed")
			? ""
			: `<a href="app://quarterdeck/__desktop/${action}">${label}</a>`;
	const recoveryLink =
		surface === "startup_failed" && failureCode === "recovery_custody_unconfirmed"
			? '<a href="app://quarterdeck/__desktop/recover">Recover sessions…</a>'
			: "";
	const dragRegion =
		process.platform === "darwin"
			? '<div aria-hidden="true" style="position:fixed;inset:0 0 auto;height:46px;-webkit-app-region:drag;app-region:drag"></div>'
			: "";
	return new Response(
		`<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Quarterdeck</title><style>${startupTypography}html{color-scheme:dark;background:#24292e;color:#e6edf3}body{margin:0;min-height:100vh;display:grid;place-items:center}main{max-width:34rem;padding:3rem}h1{font-size:1.6rem}p{line-height:1.65;color:#aeb7c2}nav{display:flex;flex-wrap:wrap;gap:.7rem}a{display:inline-block;padding:.7rem 1rem;border:1px solid #57606a;border-radius:6px;color:#e6edf3;text-decoration:none}a:focus-visible{outline:2px solid #58a6ff;outline-offset:4px}</style></head><body>${dragRegion}<main role="status"><h1>${title}</h1><p>${detail}</p><nav>${link}${recoveryLink}</nav></main></body></html>`,
		{
			headers: {
				"Content-Type": "text/html; charset=utf-8",
				"Content-Security-Policy": desktopCsp(null),
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
			},
		},
	);
}
