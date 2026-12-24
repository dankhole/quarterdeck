import type { WorkProfileResponse } from "@runtime-contract";
import { useCallback, useEffect, useRef, useState } from "react";
import { safeWorkHttpsUrl } from "@/hooks/work/safe-work-url";
import { workSettingsQueries } from "./work-settings-queries";

type LoginMode = "browser" | "device";
type PollReply = Awaited<ReturnType<typeof workSettingsQueries.pollOutlookLogin>>;
type LoginState =
	| { phase: "idle" | "cancelling" }
	| { phase: "starting"; mode: LoginMode }
	| { phase: "pending"; code: string | null; url: string }
	| { phase: "succeeded"; account: string | null }
	| { phase: "failed"; message: string };

interface Attempt {
	loginId: string | null;
	timer?: ReturnType<typeof setTimeout>;
	cancelling?: boolean;
}

const MICROSOFT_ORIGIN = "https://login.microsoftonline.com";
const BROWSER_POLL_INTERVAL = 1500;
const EXPIRED = "This sign-in expired. Start again to connect Outlook.";
const UNREACHABLE = "Couldn't reach Microsoft. Check your network connection.";

function networkFailure(cause: unknown): boolean {
	const message = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
	return /unreachable|could not be reached|could(?: not|n.t) reach Microsoft|network (?:connection|error)|failed to fetch|did not respond in time/i.test(
		message,
	);
}

function pollFailure(result: PollReply): string {
	if (result.status === "expired") return EXPIRED;
	if (result.status === "denied") return "Microsoft sign-in was declined. Start again if you want to connect Outlook.";
	if (networkFailure(result.message)) return UNREACHABLE;
	return result.message || "Microsoft sign-in failed. Try again.";
}

function abandon(profileId: string, loginId: string) {
	// The server also expires attempts when the window closes or a cancellation cannot be delivered.
	void workSettingsQueries.cancelOutlookLogin(profileId, loginId).catch(() => {});
}

export function useOutlookLogin(profileId: string, profileUpdatedAt: number) {
	const current = useRef<Attempt | null>(null);
	const [state, setState] = useState<LoginState>({ phase: "idle" });
	const stop = useCallback(() => {
		const attempt = current.current;
		current.current = null;
		if (!attempt) return;
		clearTimeout(attempt.timer);
		if (attempt.loginId && !attempt.cancelling) abandon(profileId, attempt.loginId);
	}, [profileId]);
	useEffect(() => stop, [stop]);

	const cancel = async (onRecovered: (response: WorkProfileResponse) => void) => {
		const attempt = current.current;
		if (!attempt?.loginId) {
			stop();
			setState({ phase: "idle" });
			return;
		}
		if (attempt.cancelling) return;
		attempt.cancelling = true;
		clearTimeout(attempt.timer);
		setState({ phase: "cancelling" });
		let completedAccount: string | null = null;
		try {
			const reply = await workSettingsQueries.cancelOutlookLogin(profileId, attempt.loginId);
			if (current.current !== attempt) return;
			if (reply.status === "cancelled") {
				current.current = null;
				setState({ phase: "idle" });
				return;
			}
			completedAccount = reply.account;
		} catch {
			// Still refresh: the request could have lost its reply after the provider completed.
		}
		const refreshed = await workSettingsQueries.profile(profileId).catch(() => null);
		if (current.current !== attempt) return;
		current.current = null;
		if (refreshed?.credentials.some(({ slot, status }) => slot === "outlook" && status === "saved")) {
			onRecovered(refreshed);
			setState({ phase: "idle" });
		} else if (completedAccount !== null) {
			setState({ phase: "succeeded", account: completedAccount });
		} else {
			setState({
				phase: "failed",
				message: "Could not confirm cancellation. Reload the Work profile to check whether Outlook signed in.",
			});
		}
	};

	const start = async (mode: LoginMode, openBrowser: (url: string) => void) => {
		if (current.current) return;
		const attempt: Attempt = { loginId: null };
		current.current = attempt;
		setState({ phase: "starting", mode });
		const active = () => current.current === attempt && !attempt.cancelling;
		const fail = (message: string) => {
			if (!active()) return;
			stop();
			setState({ phase: "failed", message });
		};
		const challenge = await (mode === "browser"
			? workSettingsQueries.startOutlookBrowserLogin(profileId, profileUpdatedAt)
			: workSettingsQueries.startOutlookLogin(profileId, profileUpdatedAt)
		).catch((cause: unknown) => {
			fail(
				networkFailure(cause)
					? UNREACHABLE
					: mode === "browser"
						? "Could not open browser sign-in. Check the saved tenant and application IDs, or use a code instead."
						: "Could not start Microsoft sign-in. Check the saved tenant and application IDs, then try again.",
			);
			return null;
		});
		if (!challenge) return;
		const { loginId, expiresAt } = challenge;
		if (!active()) {
			abandon(profileId, loginId);
			return;
		}
		attempt.loginId = loginId;
		const device = "userCode" in challenge ? challenge : null;
		const url = safeWorkHttpsUrl("authorizeUrl" in challenge ? challenge.authorizeUrl : challenge.verificationUri);
		if (!url || (!device && new URL(url).origin !== MICROSOFT_ORIGIN)) {
			fail("Microsoft sign-in did not return a secure verification link. Try again.");
			return;
		}
		const interval = device ? device.intervalSeconds * 1000 : BROWSER_POLL_INTERVAL;
		const schedule = () => {
			const remaining = expiresAt - Date.now();
			if (remaining <= 0) fail(EXPIRED);
			else attempt.timer = setTimeout(() => void poll(), Math.min(interval, remaining));
		};
		const poll = async () => {
			if (!active()) return;
			if (Date.now() >= expiresAt) {
				fail(EXPIRED);
				return;
			}
			try {
				const result = await workSettingsQueries.pollOutlookLogin(profileId, loginId);
				if (!active()) return;
				if (result.status === "pending") schedule();
				else if (result.status === "succeeded") {
					current.current = null;
					setState({ phase: "succeeded", account: result.account });
				} else fail(pollFailure(result));
			} catch (cause) {
				fail(networkFailure(cause) ? UNREACHABLE : "Could not check Microsoft sign-in. Start again to reconnect.");
			}
		};
		if (Date.now() >= expiresAt) {
			fail(EXPIRED);
			return;
		}
		setState({ phase: "pending", code: device?.userCode ?? null, url });
		schedule();
		if (!device) {
			try {
				openBrowser(url);
			} catch {
				/* The dialog also offers the verification link. */
			}
		}
	};

	return { state, start, cancel };
}
