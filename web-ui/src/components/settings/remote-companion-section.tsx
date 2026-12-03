import { QRCodeSVG } from "qrcode.react";
import { useEffect, useState } from "react";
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

export function RemoteCompanionSection({ projectId, projectName }: { projectId: string | null; projectName: string }) {
	const { data: status, refetch, isError, isLoading } = useTrpcQuery({ enabled: true, queryFn: queryStatus });
	const [originDraft, setOrigin] = useState<string | null>(null);
	const [portDraft, setPort] = useState<string | null>(null);
	const [ticket, setTicket] = useState<{ url: string; expires: number; generation: string; projectId: string } | null>(
		null,
	);
	const [busy, setBusy] = useState(false);
	const [needsRefresh, setNeedsRefresh] = useState(false);
	const [feedback, setFeedback] = useState("");
	const origin = originDraft ?? status?.origin ?? "";
	const port = portDraft ?? String(status?.port ?? 43921);
	const current = Boolean(projectId && status?.enabled && status.projectId === projectId);
	const showTicket =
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

	// Poll only while waiting for this invitation to be redeemed. The query carries no ticket.
	useEffect(() => {
		if (!ticket || busy || isLoading) return;
		if (!showTicket) {
			setTicket(null);
			return;
		}
		const next = window.setTimeout(() => void refetch(), 3000);
		return () => window.clearTimeout(next);
	}, [ticket, busy, isLoading, showTicket, status, refetch]);

	async function actOnCompanion(action: "enable" | "pair" | "disable" | "revoke") {
		if (!status || busy || isLoading || needsRefresh) return;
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
			} else if (action === "pair") {
				if (!current || !projectId) return;
				const expires = Date.now() + 120_000;
				const { url, generation } = await runtime().companionPair.mutate(observed);
				const parsed = new URL(url);
				if (parsed.protocol !== "https:" || parsed.origin !== status.origin || parsed.username || parsed.password)
					throw new Error();
				const after = await refetch();
				if (
					after?.enabled &&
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
			<p>
				Protect a dedicated hostname with a Cloudflare Access Allow policy restricted to your identity. Sign in on
				your phone before pairing. Route the tunnel to the companion listener at{" "}
				<code>http://127.0.0.1:{status?.port ?? (port || "43921")}</code>, never to the desktop runtime. See the{" "}
				<a
					href="https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/"
					target="_blank"
					rel="noreferrer noopener"
					className="text-accent underline"
				>
					Cloudflare Tunnel setup guide
				</a>{" "}
				and Quarterdeck’s <code>docs/mobile-companion.md</code> for the Access policy and verification steps.
			</p>
			<p>
				{projectId ? `Selected project: ${projectName}. ` : ""}A paired phone can view tasks and start or stop
				agents in the shared project. Starting an existing task runs its configured provider and may run its setup
				script with your local user permissions. Task titles and up to 500 characters of progress or assistant reply
				text pass through Cloudflare to your phone. These excerpts can contain sensitive project information.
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
					{status.enabled ? (
						<p>
							{status.origin} → 127.0.0.1:{status.port}
						</p>
					) : (
						<>
							<label className="block">
								External HTTPS origin
								<input
									className={fieldClass}
									type="url"
									placeholder="https://phone.example.com"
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
							<Button disabled={locked || !current || status.paired} onClick={() => actOnCompanion("pair")}>
								Generate pairing link
							</Button>
							<Button disabled={locked} onClick={() => actOnCompanion("revoke")}>
								Revoke access
							</Button>
							<Button disabled={locked} onClick={() => actOnCompanion("disable")}>
								Disable companion
							</Button>
						</>
					) : (
						<Button disabled={locked || !projectId} onClick={() => actOnCompanion("enable")}>
							Enable companion
						</Button>
					))}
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
