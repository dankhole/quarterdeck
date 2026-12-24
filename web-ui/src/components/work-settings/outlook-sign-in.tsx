import type { WorkProfileResponse } from "@runtime-contract";
import { useState } from "react";
import { IntegrationExternalLink } from "@/components/integrations/integration-external-link";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { useOutlookLogin } from "@/hooks/work-settings/use-outlook-login";
import type { RunWorkOperation } from "@/hooks/work-settings/use-work-operation";
import { workSettingsQueries } from "@/hooks/work-settings/work-settings-queries";
import { helpText, rowActions, WorkError } from "./fields";

// As with IntegrationExternalLink, desktop intercepts the new window and opens the system browser.
function openMicrosoftBrowser(url: string) {
	window.open(url, "_blank", "noopener,noreferrer");
}

export function OutlookSignIn({
	saved,
	waitingForSave,
	run,
	onUpdated,
}: {
	saved: WorkProfileResponse;
	waitingForSave: boolean;
	run: RunWorkOperation;
	onUpdated: (result: WorkProfileResponse) => void;
}) {
	const { profile } = saved;
	const { state, start, cancel } = useOutlookLogin(profile.id, profile.updatedAt);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const credential = saved.credentials.find(({ slot }) => slot === "outlook");
	const signedIn = credential?.status === "saved";
	const account = profile.connections.outlook?.account;
	const enabled = !waitingForSave && !!credential && credential.status !== "unavailable";
	const close = () => void cancel(onUpdated);
	const signIn = (mode: "browser" | "device") => {
		setError(null);
		void start(mode, openMicrosoftBrowser);
	};

	const update = (signOut: boolean) => {
		void run(async () => {
			setBusy(true);
			setError(null);
			try {
				const result = signOut
					? await workSettingsQueries.clearCredential(profile.id, "outlook")
					: await workSettingsQueries.profile(profile.id);
				onUpdated(result);
				if (signOut && result.credentials.find(({ slot }) => slot === "outlook")?.status !== "missing") {
					setError("Could not confirm sign-out. Check your system credential store.");
				}
				if (!signOut) close();
			} catch {
				setError(
					signOut
						? "Could not sign out. Check your system credential store and try again."
						: "Signed in, but could not reload the Work profile. Try again.",
				);
			} finally {
				setBusy(false);
			}
		});
	};

	return (
		<div className="space-y-2">
			<p className={helpText} role="status">
				{waitingForSave
					? "Save the profile before changing Outlook sign-in."
					: credential?.status === "unavailable"
						? "System credential store unavailable."
						: signedIn && account
							? `Signed in as ${account}`
							: signedIn
								? "Signed in"
								: "Not signed in"}
			</p>
			<div className={rowActions}>
				{signedIn ? (
					<Button size="dialog" disabled={!enabled || busy} onClick={() => update(true)}>
						Sign out
					</Button>
				) : (
					<>
						<Button
							size="dialog"
							variant="primary"
							disabled={!enabled || state.phase !== "idle"}
							onClick={() => signIn("browser")}
						>
							Sign in with Microsoft
						</Button>
						<Button
							size="dialog"
							variant="ghost"
							disabled={!enabled || state.phase !== "idle"}
							onClick={() => signIn("device")}
						>
							Use a code instead
						</Button>
					</>
				)}
			</div>
			{error && state.phase === "idle" && <WorkError>{error}</WorkError>}
			{state.phase !== "idle" && (
				<Dialog
					open
					onOpenChange={(open) => {
						if (open || busy) return;
						if (state.phase === "succeeded" && !error) update(false);
						else close();
					}}
				>
					<DialogHeader title="Sign in with Microsoft" />
					<DialogBody className="space-y-3 text-sm">
						{state.phase === "starting" && (
							<p role="status">
								{state.mode === "device"
									? "Requesting a sign-in code…"
									: "Preparing to open Microsoft sign-in…"}
							</p>
						)}
						{state.phase === "cancelling" && <p role="status">Cancelling sign-in…</p>}
						{state.phase === "pending" && (
							<>
								{state.code === null ? (
									<p>
										Finish signing in to the account you want Work to read in your browser. If the page did
										not open, use the link below.
									</p>
								) : (
									<>
										<p>
											Open Microsoft’s verification page, enter this code, and sign in with the account you
											want Work to read.
										</p>
										<p>
											<code className="select-all rounded-md bg-field px-2 py-1 font-mono text-lg font-semibold tracking-wide">
												{state.code}
											</code>
										</p>
									</>
								)}
								<IntegrationExternalLink url={state.url}>
									{state.code === null ? "Open Microsoft sign-in" : "Open Microsoft verification page"}
								</IntegrationExternalLink>
								<p role="status" className={helpText}>
									Waiting for Microsoft to confirm sign-in…
								</p>
							</>
						)}
						{state.phase === "succeeded" && (
							<p role="status">{state.account ? `Signed in as ${state.account}` : "Signed in to Outlook"}.</p>
						)}
						{state.phase === "failed" && <WorkError>{state.message}</WorkError>}
						{error && <WorkError>{error}</WorkError>}
					</DialogBody>
					<DialogFooter>
						{state.phase === "succeeded" && error && (
							<Button size="dialog" disabled={busy} onClick={close}>
								Close
							</Button>
						)}
						{state.phase === "succeeded" ? (
							<Button size="dialog" variant="primary" disabled={busy} onClick={() => update(false)}>
								{error ? "Retry loading profile" : "Done"}
							</Button>
						) : (
							<Button size="dialog" disabled={state.phase === "cancelling"} onClick={close}>
								{state.phase === "failed" ? "Close" : "Cancel sign-in"}
							</Button>
						)}
					</DialogFooter>
				</Dialog>
			)}
		</div>
	);
}
