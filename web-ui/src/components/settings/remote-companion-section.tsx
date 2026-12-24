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
	// Relay authority belongs to the desktop, not the selected project.
	return <CompanionSettings {...props} />;
}

function CompanionSettings({ projectId, projectName }: ProjectScope) {
	const { data: status, refetch, isError, isLoading } = useTrpcQuery({ enabled: true, queryFn: queryStatus });
	const [originDraft, setOrigin] = useState<string | null>(null);
	const [portDraft, setPort] = useState<string | null>(null);
	const [ticket, setTicket] = useState<{
		url: string;
		expires: number;
		generation: string;
		projectId: string | null;
	} | null>(null);
	const [busy, setBusy] = useState(false);
	const [advanced, setAdvanced] = useState(false);
	const [online, setOnline] = useState(() => navigator.onLine);
	const relayEnabled = status?.enabled === true && status.transport === "relay";
	const useRelay = status?.enabled ? relayEnabled : status?.relayAvailable === true && !advanced;
	const relayOffline = useRelay && !online;
	const epoch = useRef(0);
	// Serve invitations and pending actions remain scoped to the selection. Relay ones survive navigation.
	const previousProject = useRef(projectId);
	useLayoutEffect(() => {
		if (previousProject.current !== projectId && !useRelay) {
			epoch.current++;
			setTicket(null);
		}
		previousProject.current = projectId;
	}, [projectId, useRelay]);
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
	const current = Boolean(status?.enabled && (relayEnabled || (projectId && status.projectId === projectId)));
	const companionState = !status?.enabled ? "Off" : status.paired ? "Phone paired" : "Ready to pair";
	const showTicket =
		!relayOffline &&
		current &&
		!status?.paired &&
		ticket &&
		ticket.generation === status?.generation &&
		ticket.projectId === (relayEnabled ? null : projectId);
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
				if ((!useRelay && !projectId) || relayOffline) return;
				let listener = status;
				if (action === "enableAndPair") {
					if (status.enabled || !status.relayAvailable) return;
					listener = await runtime().companionEnable.mutate({ ...observed, transport: "relay" });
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
					after.origin === listener.origin &&
					after.transport === listener.transport &&
					after.generation === generation &&
					(listener.transport === "relay" ? after.projectId == null : after.projectId === projectId) &&
					!after.paired &&
					expires > Date.now()
				) {
					setTicket({ url, expires, generation, projectId: listener.transport === "relay" ? null : projectId });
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
			<section
				aria-labelledby="companion-access-heading"
				className="space-y-2 rounded-lg border border-border bg-surface-1 p-4"
			>
				<div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
					<h3 id="companion-access-heading" className="font-medium">
						Mobile access for this desktop
					</h3>
					{status && (
						<span className="text-text-secondary" role="status">
							{companionState}
						</span>
					)}
				</div>
				{useRelay ? (
					<p>
						Pair this desktop through the configured relay. Keep it awake and online: the desktop remains the
						authority for every available project, task, and command.
					</p>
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
							to forward HTTPS to the companion at{" "}
							<code>http://127.0.0.1:{status?.port ?? (port || "43921")}</code>, never to the desktop runtime.
							Use Serve, not Funnel, which exposes the address publicly. Keep Tailscale connected on your phone;
							there’s no separate browser sign-in.
						</p>
					)
				)}
				<p className="text-text-secondary">
					The relay is the recommended route. Tailscale Serve remains an explicit private alternative while durable
					relay pairing is being validated on real phones.
				</p>
			</section>
			{relayOffline && <p role="status">Computer is offline. Reconnect to pair a phone.</p>}
			<section
				aria-labelledby="companion-authority-heading"
				className="space-y-2 rounded-lg border border-status-orange/50 bg-surface-2 p-4"
			>
				<h3 id="companion-authority-heading" className="font-medium">
					Authority and access
				</h3>
				{useRelay ? (
					<>
						<p>
							A paired phone can browse <strong>all available saved projects</strong>, including projects added
							later. It can create tasks, view task titles, response previews and live output, start eligible
							agents, send agent input, and stop current sessions. No project selection is required to pair.
						</p>
						<p>
							Phone input, Stop, and agent launches act with your local account permissions. Agents may run
							tools, setup scripts and other actions indirectly on your computer and connected services. Review
							sensitive projects, prompts and agent permissions before pairing. The phone cannot directly open a
							shell, browse files, approve permissions or edit desktop settings.
						</p>
					</>
				) : (
					<>
						<p>
							Serve shares only {projectId ? projectName : "a selected project"}. A paired phone can view task
							summaries and start or stop eligible agents in that project; it cannot switch projects, create
							tasks, send input, or view live output. It cannot directly open a shell, browse files, approve
							permissions or edit settings.
						</p>
						<p>
							Starting an agent may run tools and setup scripts with your local account permissions. Task titles
							and up to 500 characters of progress or assistant reply text can be visible. Review the selected
							project and agent permissions before pairing.
						</p>
					</>
				)}
			</section>
			{!projectId && !useRelay && (
				<p>Select an available saved project, then reopen Settings to enable or pair through Serve.</p>
			)}
			{isError && <p role="alert">Could not read companion status.</p>}
			{status && (
				<>
					<p role="status">
						{status.enabled
							? `${relayEnabled ? "Relay access is enabled for this desktop" : `Serve access is enabled for ${current ? projectName : `project ${status.projectId}`}`}. ${status.paired ? "A phone is paired." : "No phone is paired."}`
							: "Mobile access is off."}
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
							disabled={locked || (!useRelay && !projectId) || relayOffline}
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
			{status?.enabled && (
				<p className="rounded-md border border-border bg-surface-2 p-3 text-text-secondary">
					{status.paired
						? relayEnabled
							? "Phone access is temporary. A paired phone can reconnect until access expires, you revoke it, or the runtime restarts. The desktop stays authoritative; revoke access here to end it. Disabling ends the relay connection. Neither action stops a task that is already running."
							: "Phone access is temporary. The desktop stays authoritative; revoke access here to end it. Disabling also closes the companion listener. Neither action stops a task that is already running."
						: "A pairing code works once and expires after two minutes. A runtime restart ends phone access and requires a new pairing."}
				</p>
			)}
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
