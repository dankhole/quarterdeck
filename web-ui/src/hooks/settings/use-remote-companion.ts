import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { browserHostIntegrations } from "@/runtime/browser-host-integrations";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import { useTrpcQuery } from "@/runtime/use-trpc-query";

const runtime = () => getRuntimeTrpcClient(null).runtime;
const queryStatus = () => runtime().companionStatus.query();
type Action = "enable" | "disable" | "revoke" | "pair";

export function useRemoteCompanion() {
	const { data: status, refetch, isError, isLoading } = useTrpcQuery({ enabled: true, queryFn: queryStatus });
	const [ticket, setTicket] = useState<{ url: string; expires: number; generation: string } | null>(null);
	const [busy, setBusy] = useState<"preference" | "access" | null>(null);
	const [needsRefresh, setNeedsRefresh] = useState(false);
	const [feedback, setFeedback] = useState("");
	const [copyNotice, setCopyNotice] = useState<{ generation: string; text: string } | null>(null);
	const epoch = useRef(0);
	useLayoutEffect(
		() => () => {
			epoch.current++;
		},
		[],
	);
	const currentTicket =
		status?.enabled && status.relayAvailable && !status.paired && ticket?.generation === status.generation
			? ticket
			: null;
	const visibleTicket = useRef(currentTicket);
	useLayoutEffect(() => {
		visibleTicket.current = currentTicket;
	}, [currentTicket]);
	async function copyLink() {
		const target = visibleTicket.current;
		if (!target || target.expires <= Date.now()) return;
		const request = epoch.current;
		const text = await browserHostIntegrations.writeClipboardText(target.url).then(
			() => "Pairing link copied.",
			() => "Could not copy the pairing link.",
		);
		if (epoch.current === request && visibleTicket.current === target && target.expires > Date.now()) {
			setCopyNotice({ generation: target.generation, text });
		}
	}
	useEffect(() => {
		if (!ticket) return;
		if (!currentTicket) {
			setTicket(null);
			return;
		}
		const timeout = window.setTimeout(() => setTicket(null), Math.max(0, ticket.expires - Date.now()));
		return () => window.clearTimeout(timeout);
	}, [ticket, currentTicket]);

	// Poll only the local runtime's snapshot, never the relay or the invitation.
	useEffect(() => {
		if (busy) return;
		let cancelled = false;
		async function poll() {
			await refetch();
			if (!cancelled) timer = window.setTimeout(poll, 3000);
		}
		let timer = window.setTimeout(poll, 3000);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [busy, refetch]);

	const locked = busy !== null || isLoading || needsRefresh;
	const preferenceLocked = !status || (status.enabled ? busy === "preference" : locked);
	async function act(action: Action) {
		if (!status || (action === "disable" ? busy === "preference" : locked)) return;
		const request = ++epoch.current;
		const current = () => epoch.current === request;
		setFeedback("");
		setTicket(null);
		setBusy(action === "disable" || action === "enable" ? "preference" : "access");
		try {
			if (action === "pair") {
				if (!status.enabled || !status.relayAvailable || status.paired) return;
				const expires = Date.now() + 120_000;
				const { url, generation } = await runtime().companionPair.mutate({ generation: status.generation });
				if (!current()) return;
				const parsed = new URL(url);
				if (parsed.protocol !== "https:" || parsed.origin !== status.origin || parsed.username || parsed.password)
					throw new Error();
				const after = await refetch();
				if (!current()) return;
				if (
					after?.enabled &&
					after.relayAvailable &&
					after.origin === status.origin &&
					after.generation === generation &&
					!after.paired &&
					expires > Date.now()
				)
					setTicket({ url, expires, generation });
				else setFeedback("Pairing status changed. Check the current status before generating another link.");
				return;
			}
			if (action === "disable") await runtime().companionDisable.mutate({ generation: status.preferenceGeneration });
			else if (action === "enable")
				await runtime().companionEnable.mutate({ generation: status.preferenceGeneration, transport: "relay" });
			else await runtime().companionRevoke.mutate({ generation: status.generation });
			if (current()) {
				setNeedsRefresh(false);
				await refetch();
			}
		} catch {
			if (!current()) return;
			const after = await refetch();
			if (!current()) return;
			// The runtime confirmed that this room was not admitted. The specific
			// status offers an explicit retry; an ambiguous failure still needs review.
			if (action === "pair" && after?.pairingRoomUnavailable) return;
			setNeedsRefresh(true);
			setFeedback("Companion status may have changed. Refresh status and review it before trying again.");
		} finally {
			if (current()) setBusy(null);
		}
	}
	async function refresh() {
		if (await refetch()) {
			setNeedsRefresh(false);
			setFeedback("");
		}
	}
	return {
		status,
		ticket: currentTicket,
		feedback: copyNotice && copyNotice.generation === currentTicket?.generation ? copyNotice.text : feedback,
		copyLink,
		isError,
		locked,
		preferenceLocked,
		loading: busy !== null || isLoading,
		act,
		refresh,
	};
}
