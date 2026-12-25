import { Copy, RefreshCw, Smartphone } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { browserHostIntegrations } from "@/runtime/browser-host-integrations";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import { useTrpcQuery } from "@/runtime/use-trpc-query";

const runtime = () => getRuntimeTrpcClient(null).runtime;
const queryStatus = () => runtime().companionStatus.query();

export function RemoteCompanionSection() {
	const { data: status, refetch, isError, isLoading } = useTrpcQuery({ enabled: true, queryFn: queryStatus });
	const [ticket, setTicket] = useState<{ url: string; expires: number; generation: string } | null>(null);
	const [busy, setBusy] = useState(false);
	const [online, setOnline] = useState(() => navigator.onLine);
	const [needsRefresh, setNeedsRefresh] = useState(false);
	const [feedback, setFeedback] = useState("");
	const epoch = useRef(0);
	const pairingHeading = useRef<HTMLHeadingElement>(null);
	const relayEnabled = status?.enabled === true && status.transport === "relay";
	const relayOffline = !online;
	const current = relayEnabled;
	const companionState = !status?.enabled ? "Off" : status.paired ? "Phone paired" : "Ready to pair";
	const showTicket = !relayOffline && current && !status?.paired && ticket && ticket.generation === status?.generation;
	const relayUnavailable = status?.enabled === false && status.relayAvailable === false;

	useLayoutEffect(() => {
		// The Pair button is replaced by the next step. Leave focus alone if the user moved it elsewhere.
		if (showTicket && document.activeElement === document.body) pairingHeading.current?.focus();
	}, [showTicket]);

	useLayoutEffect(() => {
		const offline = () => {
			epoch.current++;
			setOnline(false);
			setTicket(null);
		};
		const reconnect = () => {
			setOnline(true);
			void refetch();
		};
		setOnline(navigator.onLine);
		window.addEventListener("offline", offline);
		window.addEventListener("online", reconnect);
		return () => {
			epoch.current++;
			window.removeEventListener("offline", offline);
			window.removeEventListener("online", reconnect);
		};
	}, [refetch]);
	useEffect(() => {
		if (!ticket) return;
		const timeout = window.setTimeout(() => setTicket(null), Math.max(0, ticket.expires - Date.now()));
		return () => window.clearTimeout(timeout);
	}, [ticket]);

	// An enabled relay can lose its phone connection after redemption. Observe status,
	// never the invitation, so the desktop can offer pairing again without a manual refresh.
	useEffect(() => {
		if (busy || isLoading) return;
		if (ticket && !showTicket) {
			setTicket(null);
			return;
		}
		if (!ticket && !relayEnabled) return;
		let cancelled = false;
		async function poll() {
			await refetch();
			if (!cancelled) next = window.setTimeout(poll, 3000);
		}
		let next = window.setTimeout(poll, 3000);
		return () => {
			cancelled = true;
			window.clearTimeout(next);
		};
	}, [ticket, busy, isLoading, showTicket, refetch, relayEnabled]);

	async function actOnCompanion(action: "pair" | "enableAndPair" | "disable" | "revoke") {
		if (!status || busy || isLoading || needsRefresh) return;
		const requestEpoch = epoch.current;
		const observed = { generation: status.generation };
		setFeedback("");
		setTicket(null);
		setBusy(true);
		try {
			if (action === "pair" || action === "enableAndPair") {
				if (relayOffline) return;
				let listener = status;
				if (action === "enableAndPair") {
					if (status.enabled || status.relayAvailable === false) return;
					listener = await runtime().companionEnable.mutate({ generation: status.generation, transport: "relay" });
					if (epoch.current !== requestEpoch) return;
					if (!listener.enabled || listener.transport !== "relay" || listener.paired) throw new Error();
				} else if (!current || listener.paired) return;
				const expires = Date.now() + 120_000;
				const { url, generation } = await runtime().companionPair.mutate({ generation: listener.generation });
				if (epoch.current !== requestEpoch) return;
				const parsed = new URL(url);
				if (parsed.protocol !== "https:" || parsed.origin !== listener.origin || parsed.username || parsed.password)
					throw new Error();
				const after = await refetch();
				if (
					epoch.current === requestEpoch &&
					after?.enabled &&
					after.transport === "relay" &&
					after.origin === listener.origin &&
					after.generation === generation &&
					!after.paired &&
					expires > Date.now()
				) {
					setTicket({ url, expires, generation });
				} else {
					setFeedback("Pairing status changed. Check the current status before generating another link.");
				}
				return;
			}
			if (action === "disable") await runtime().companionDisable.mutate(observed);
			else await runtime().companionRevoke.mutate(observed);
			await refetch();
		} catch {
			setNeedsRefresh(true);
			setFeedback("Companion status may have changed. Refresh status and review it before trying again.");
		} finally {
			setBusy(false);
		}
	}

	const locked = busy || isLoading || needsRefresh;
	return (
		<div className="@container space-y-5 text-sm text-text-primary">
			<section
				aria-labelledby="companion-access-heading"
				className="flex flex-col gap-3 @min-[40rem]:flex-row @min-[40rem]:items-start @min-[40rem]:justify-between @min-[40rem]:gap-6"
			>
				<div className="flex min-w-0 items-start gap-3">
					<span className="grid size-10 shrink-0 place-items-center rounded-xl bg-surface-2 text-text-primary">
						<Smartphone size={19} aria-hidden="true" />
					</span>
					<div className="min-w-0 space-y-1.5">
						<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
							<h3 id="companion-access-heading" className="font-semibold">
								Mobile companion
							</h3>
							{status && (
								<span
									role="status"
									className={cn(
										"inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium",
										status.paired
											? "bg-status-green/10 text-readable-status-green"
											: "bg-surface-2 text-text-secondary",
									)}
								>
									<span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
									{companionState}
								</span>
							)}
						</div>
						<p className="text-text-secondary">
							Use your phone’s browser while this desktop is awake and online.
						</p>
						<p className="max-w-[58ch] text-text-secondary">
							A paired phone can read prompts and replies for{" "}
							<strong className="font-semibold text-text-primary">all saved projects</strong>, including projects
							added later. It can control agents, move tasks to Trash, and restore tasks (which may resume an
							agent). It can choose an agent, model, and thinking level for new tasks.
						</p>
						{relayUnavailable && <p role="status">Phone pairing isn’t configured on this desktop.</p>}
						{relayOffline && <p role="status">Computer is offline. Reconnect to pair a phone.</p>}
						{isError && <p role="alert">Could not read companion status.</p>}
					</div>
				</div>
				<div className="flex shrink-0 flex-wrap items-center justify-end gap-2 @min-[40rem]:flex-col @min-[40rem]:items-end">
					{status && !status.paired && !showTicket && (
						<Button
							variant="primary"
							size="dialog"
							className="h-9 px-3.5"
							disabled={locked || relayOffline || (status.enabled ? !current : relayUnavailable)}
							onClick={() => actOnCompanion(status.enabled ? "pair" : "enableAndPair")}
						>
							Pair phone
						</Button>
					)}
					<Button
						variant="ghost"
						className="whitespace-nowrap"
						disabled={busy || isLoading}
						onClick={async () => {
							if (await refetch()) {
								setNeedsRefresh(false);
								setFeedback("");
							}
						}}
					>
						Refresh status
					</Button>
				</div>
			</section>
			{showTicket && (
				<section
					aria-labelledby="companion-pairing-heading"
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
							Open the camera, point it at the code, then open the link in your browser.
						</p>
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
						<Button
							icon={<Copy size={14} aria-hidden="true" />}
							onClick={() =>
								void browserHostIntegrations.writeClipboardText(ticket.url).then(
									() => setFeedback("Pairing link copied."),
									() => setFeedback("Could not copy the pairing link."),
								)
							}
						>
							Copy pairing link
						</Button>
						<Button
							variant="ghost"
							icon={<RefreshCw size={14} aria-hidden="true" />}
							disabled={locked}
							onClick={() => actOnCompanion("pair")}
						>
							New code
						</Button>
					</div>
				</section>
			)}
			{feedback && <p role="status">{feedback}</p>}
			{status?.enabled && (
				<section
					aria-labelledby="companion-management-heading"
					className="flex flex-col gap-2 border-t border-border pt-4 @min-[40rem]:flex-row @min-[40rem]:items-center @min-[40rem]:justify-between @min-[40rem]:gap-6"
				>
					<div className="min-w-0">
						<h3 id="companion-management-heading" className="font-medium">
							Manage access
						</h3>
						<p className="mt-1 text-text-secondary">
							Remove phone access or turn off the companion. Running tasks aren’t stopped.
						</p>
					</div>
					<div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
						<Button variant="ghost" disabled={locked} onClick={() => actOnCompanion("revoke")}>
							Revoke access
						</Button>
						<Button
							variant="ghost"
							className="text-readable-danger!"
							disabled={locked}
							onClick={() => actOnCompanion("disable")}
						>
							Disable companion
						</Button>
					</div>
				</section>
			)}
		</div>
	);
}
