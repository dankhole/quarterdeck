import { QRCodeSVG } from "qrcode.react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { browserHostIntegrations } from "@/runtime/browser-host-integrations";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import { useTrpcQuery } from "@/runtime/use-trpc-query";

const runtime = () => getRuntimeTrpcClient(null).runtime;
const queryStatus = () => runtime().companionStatus.query();
const fieldClass = "block w-full rounded-md border border-border-bright bg-surface-2 px-2 py-1.5 text-sm";

function httpsOrigin(value: string): string | null {
	try {
		const url = new URL(value);
		return /^https:\/\/[^/?#\\\s]+\/?$/i.test(value) && !url.username && !url.password ? url.origin : null;
	} catch {
		return null;
	}
}

type ProjectScope = { projectId: string | null; projectName: string };

export function RemoteCompanionSection(props: ProjectScope) {
	// Tickets, in-flight actions and status observations belong to this selection only.
	return <ProjectCompanionSettings key={props.projectId} {...props} />;
}

function ProjectCompanionSettings({ projectId, projectName }: ProjectScope) {
	const { data: status, refetch, isError, isLoading } = useTrpcQuery({ enabled: true, queryFn: queryStatus });
	const [originDraft, setOrigin] = useState<string | null>(null);
	const [portDraft, setPort] = useState<string | null>(null);
	const [ticket, setTicket] = useState<{ url: string; expires: number; generation: string; projectId: string } | null>(
		null,
	);
	const [busy, setBusy] = useState(false);
	const [advanced, setAdvanced] = useState(false);
	const [online, setOnline] = useState(() => navigator.onLine);
	const relayEnabled = status?.enabled === true && status.transport === "relay";
	const useRelay = status?.enabled ? relayEnabled : status?.relayAvailable === true && !advanced;
	const relayOffline = useRelay && !online;
	const epoch = useRef(0);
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
		if (useRelay) {
			setOnline(navigator.onLine);
			window.addEventListener("offline", offline);
			window.addEventListener("online", reconnect);
		}
		return () => {
			epoch.current++;
			window.removeEventListener("offline", offline);
			window.removeEventListener("online", reconnect);
		};
	}, [refetch, useRelay]);
	const [needsRefresh, setNeedsRefresh] = useState(false);
	const [feedback, setFeedback] = useState("");
	const origin = originDraft ?? status?.origin ?? "";
	const port = portDraft ?? String(status?.port ?? 43921);
	const current = Boolean(projectId && status?.enabled && status.projectId === projectId);
	const showTicket =
		!relayOffline &&
		current &&
		!status?.paired &&
		ticket &&
		ticket.generation === status?.generation &&
		ticket.projectId === projectId;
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

	async function actOnCompanion(action: "enable" | "pair" | "enableAndPair" | "disable" | "revoke") {
		if (!status || busy || isLoading || needsRefresh) return;
		const requestEpoch = epoch.current;
		const observed = { generation: status.generation };
		setFeedback("");
		setTicket(null);
		setBusy(true);
		try {
			if (action === "enable") {
				if (!projectId || status.enabled) return;
				const normalized = httpsOrigin(origin.trim());
				if (!normalized || !/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535) {
					setFeedback(
						"Enter an HTTPS origin without credentials, a path, query or fragment, and a port from 1024 to 65535.",
					);
					return;
				}
				await runtime().companionEnable.mutate({ ...observed, origin: normalized, port: Number(port), projectId });
			} else if (action === "pair" || action === "enableAndPair") {
				if (!projectId || relayOffline) return;
				let listener = status;
				if (action === "enableAndPair") {
					if (status.enabled || !status.relayAvailable) return;
					listener = await runtime().companionEnable.mutate({
						...observed,
						projectId,
						transport: "relay",
						origin: "https://relay.invalid",
						port: 0,
					});
					if (epoch.current !== requestEpoch) return;
					if (
						!listener.enabled ||
						listener.transport !== "relay" ||
						listener.projectId !== projectId ||
						listener.paired
					)
						throw new Error();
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
					after.origin === listener.origin &&
					after.transport === listener.transport &&
					after.generation === generation &&
					after.projectId === projectId &&
					!after.paired &&
					expires > Date.now()
				) {
					setTicket({ url, expires, generation, projectId });
				} else {
					setFeedback("Pairing status changed. Check the current status before generating another link.");
				}
				return;
			} else if (action === "disable") await runtime().companionDisable.mutate(observed);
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
		<div className="space-y-4 text-sm text-text-primary">
			{useRelay ? (
				<p>Pair your phone through the configured relay. Keep this computer online while using your phone.</p>
			) : (
				status && (
					<p>
						Connect your computer and phone to the same private Tailscale network. Use{" "}
						<a
							href="https://tailscale.com/kb/1312/serve"
							target="_blank"
							rel="noreferrer noopener"
							className="text-accent underline"
						>
							Tailscale Serve
						</a>{" "}
						to forward HTTPS to the companion at <code>http://127.0.0.1:{status?.port ?? (port || "43921")}</code>
						, never to the desktop runtime. Use Serve, not Funnel, which exposes the address publicly. Keep
						Tailscale connected on your phone; there’s no separate browser sign-in.
					</p>
				)
			)}
			{relayOffline && <p role="status">Computer is offline. Reconnect to pair a phone.</p>}
			<p>
				{projectId ? `Selected project: ${projectName}. ` : ""}A paired phone can view tasks and start or stop
				agents in the shared project. Starting an existing task runs its configured provider and may run its setup
				script with your local user permissions. Task titles and up to 500 characters of progress or assistant reply
				text are shared with your phone. These excerpts can contain sensitive project information.
			</p>
			{!projectId && <p>Select an available saved project, then reopen Settings to enable or pair.</p>}
			{isError && <p role="alert">Could not read companion status.</p>}
			{status && (
				<>
					<p role="status">
						{status.enabled
							? `Enabled for ${current ? projectName : `project ${status.projectId}`}. ${status.paired ? "Phone paired." : "No phone paired."}`
							: "Companion disabled."}
					</p>
					{useRelay ? null : status.enabled ? (
						<p>
							{status.origin} → 127.0.0.1:{status.port}
						</p>
					) : (
						<>
							<label className="block">
								Tailscale Serve HTTPS URL
								<input
									className={fieldClass}
									type="url"
									placeholder="https://your-pc.your-tailnet.ts.net"
									value={origin}
									disabled={locked || !projectId}
									onChange={(e) => setOrigin(e.target.value)}
								/>
							</label>
							<label className="block">
								Loopback port
								<input
									className={fieldClass}
									inputMode="numeric"
									value={port}
									disabled={locked || !projectId}
									onChange={(e) => setPort(e.target.value)}
								/>
							</label>
						</>
					)}
				</>
			)}
			<div className="flex flex-wrap gap-2">
				{status &&
					(status.enabled ? (
						<>
							<Button
								variant={relayEnabled ? "primary" : "default"}
								disabled={locked || relayOffline || !current || status.paired}
								onClick={() => actOnCompanion("pair")}
							>
								{relayEnabled ? "Pair Phone" : "Generate pairing link"}
							</Button>
							<Button disabled={locked} onClick={() => actOnCompanion("revoke")}>
								Revoke access
							</Button>
							<Button disabled={locked} onClick={() => actOnCompanion("disable")}>
								Disable companion
							</Button>
						</>
					) : (
						<Button
							variant={useRelay ? "primary" : "default"}
							disabled={locked || !projectId || relayOffline}
							onClick={() => actOnCompanion(useRelay ? "enableAndPair" : "enable")}
						>
							{useRelay ? "Pair Phone" : "Enable companion"}
						</Button>
					))}
				{status && !status.enabled && status.relayAvailable && (
					<Button disabled={locked} onClick={() => setAdvanced(!advanced)}>
						{advanced ? "Use relay pairing" : "Advanced: use Tailscale Serve"}
					</Button>
				)}
				<Button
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
			{showTicket && (
				<div className="space-y-2">
					<p>Scan with your phone within two minutes. Anyone with this link can pair; keep it private.</p>
					<QRCodeSVG title="Phone pairing QR code" value={ticket.url} marginSize={4} size={224} level="M" />
					<div className="flex flex-wrap items-center gap-3">
						<Button
							onClick={() =>
								void browserHostIntegrations.writeClipboardText(ticket.url).then(
									() => setFeedback("Pairing link copied."),
									() => setFeedback("Could not copy the pairing link."),
								)
							}
						>
							Copy pairing link
						</Button>
					</div>
				</div>
			)}
			{feedback && <p role="status">{feedback}</p>}
		</div>
	);
}
