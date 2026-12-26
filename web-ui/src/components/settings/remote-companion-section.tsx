import { Copy, RefreshCw } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useLayoutEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { SettingsSwitch } from "@/components/ui/settings-controls";
import { useRemoteCompanion } from "@/hooks/settings/use-remote-companion";

const stateLabels = {
	off: "Off",
	connecting: "Connecting",
	unavailable: "Unavailable",
	ready: "Ready to pair",
} as const;

function statusLabel(status: NonNullable<ReturnType<typeof useRemoteCompanion>["status"]>) {
	if (status.paired) {
		if (!status.relayAvailable) return "Phone paired · relay unavailable";
		return status.awaitingPhoneResume ? "Phone paired · waiting for phone" : "Phone paired";
	}
	if (status.relayAvailable && status.pairingRoomUnavailable) return "Relay reachable";
	return stateLabels[status.readiness];
}

export function RemoteCompanionSection() {
	const { status, ticket, feedback, copyLink, isError, locked, preferenceLocked, loading, act, refresh } =
		useRemoteCompanion();
	const pairingHeading = useRef<HTMLHeadingElement>(null);
	const pairingCard = useRef<HTMLElement>(null);
	const scrollOnInvitation = useRef(false);
	useLayoutEffect(() => {
		if (!ticket || !scrollOnInvitation.current) return;
		scrollOnInvitation.current = false;
		// The Settings page scrolls independently of the dialog footer. Reveal only
		// the newly requested card, without scrolling the window or moving focus.
		const card = pairingCard.current;
		const page = card?.closest<HTMLElement>(".settings-content");
		if (card && page) {
			const overflow = card.getBoundingClientRect().bottom - page.getBoundingClientRect().bottom + 8;
			if (overflow > 0) page.scrollTop += overflow;
		}
		if (document.activeElement === document.body) pairingHeading.current?.focus({ preventScroll: true });
	}, [ticket]);
	return (
		<div className="@container space-y-5 text-sm text-text-primary">
			{status && (
				<SettingsSwitch
					label="Enable remote companion"
					description="Checks the relay at startup. Turning off revokes phone access."
					checked={status.enabled}
					disabled={preferenceLocked}
					onCheckedChange={(checked) => void act(checked ? "enable" : "disable")}
				/>
			)}
			<section aria-labelledby="companion-access-heading" className="space-y-3">
				<div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
					<div className="flex flex-wrap items-center gap-2.5">
						<h3 id="companion-access-heading" className="font-semibold">
							Mobile companion
						</h3>
						{status && (
							<span
								role="status"
								className="rounded-full bg-surface-2 px-2 py-0.5 text-xs font-medium text-text-secondary"
							>
								{statusLabel(status)}
							</span>
						)}
					</div>
					<div className="ml-auto flex flex-wrap items-center justify-end gap-2">
						{status?.enabled && !status.paired && !ticket && (
							<Button
								variant="primary"
								size="dialog"
								disabled={locked || !status.relayAvailable}
								onClick={() => {
									scrollOnInvitation.current = true;
									void act("pair");
								}}
							>
								{status.pairingRoomUnavailable
									? "Retry pairing"
									: status.invitationPending
										? "Replace pairing code"
										: "Pair phone"}
							</Button>
						)}
						<Button variant="ghost" size="dialog" disabled={loading} onClick={refresh}>
							Refresh status
						</Button>
					</div>
				</div>
				<p className="text-text-secondary [max-inline-size:none]!">
					A paired phone can read prompts and replies for{" "}
					<strong className="font-semibold text-text-primary">all saved projects</strong>, including projects added
					later. It can control agents, move tasks to Trash, and restore tasks (which may resume an agent). It can
					choose an agent, model, and thinking level for new tasks.
				</p>
				{status?.readiness === "unavailable" && (
					<p role="status">
						{status.origin
							? "Relay unavailable. Check connectivity, the configured phone origin, and that the relay supports /v1/ready. Quarterdeck will retry automatically."
							: "Phone and relay origins aren’t configured. Configure them and restart Quarterdeck."}
					</p>
				)}
				{status?.preferenceSaveFailed && (
					<div role="alert">
						Companion is off for this run. The change wasn’t saved and the previous setting may return after
						restart.{" "}
						<Button disabled={loading} onClick={() => void act("disable")}>
							Save Off
						</Button>
					</div>
				)}
				{!status &&
					(isError ? (
						<p role="alert">Phone access is unknown. Refresh status before changing access.</p>
					) : (
						<p role="status">Checking phone access…</p>
					))}
				{status?.pairingRoomUnavailable && (
					<p role="alert">
						The relay didn’t open a pairing room. No code was created. Retry pairing; if it keeps failing, check
						relay capacity.
					</p>
				)}
			</section>
			{ticket && (
				<section
					aria-labelledby="companion-pairing-heading"
					ref={pairingCard}
					className="grid items-center gap-x-8 gap-y-4 rounded-xl bg-surface-2 p-4 @min-[36rem]:grid-cols-[minmax(0,1fr)_auto] @min-[36rem]:p-6"
				>
					<div className="space-y-2 @min-[36rem]:self-end">
						<h3
							id="companion-pairing-heading"
							ref={pairingHeading}
							tabIndex={-1}
							className="text-lg! leading-6! font-semibold"
						>
							Scan with your phone
						</h3>
						<p className="text-text-secondary">
							This code expires in 2 minutes and can only be used once. Keep it and the pairing link private.
						</p>
					</div>
					<QRCodeSVG
						title="Phone pairing QR code"
						value={ticket.url}
						marginSize={4}
						size={256}
						level="M"
						className="block aspect-square h-auto max-w-full justify-self-center bg-white @min-[36rem]:col-start-2 @min-[36rem]:row-span-2 @min-[36rem]:row-start-1"
					/>
					<div className="flex flex-wrap items-center gap-2 @min-[36rem]:self-start">
						<Button icon={<Copy size={14} aria-hidden="true" />} onClick={copyLink}>
							Copy pairing link
						</Button>
						<Button
							variant="ghost"
							icon={<RefreshCw size={14} aria-hidden="true" />}
							disabled={locked}
							onClick={() => void act("pair")}
						>
							New code
						</Button>
					</div>
				</section>
			)}
			{feedback && <p role="status">{feedback}</p>}
			{(status?.paired || status?.invitationPending) && (
				<section aria-labelledby="companion-management-heading" className="space-y-2 border-t border-border pt-4">
					<h3 id="companion-management-heading" className="font-medium">
						Manage access
					</h3>
					<p className="text-text-secondary">Running tasks continue and the companion stays on.</p>
					<Button variant="ghost" disabled={locked} onClick={() => void act("revoke")}>
						{status.paired ? "Revoke access" : "Cancel invitation"}
					</Button>
				</section>
			)}
		</div>
	);
}
