import { Globe } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { TASK_TERMINAL_COMPACT_BUTTON } from "@/components/terminal/task-terminal-tab-chrome";
import { Button } from "@/components/ui/button";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

const PREVIEW_POLL_MS = 3_000;

interface TaskWorkspacePreviewActionProps {
	projectId: string;
	terminalId: string;
	sessionInstanceId: string;
}

/** Mount only for the visible live command and key by the exact launch. */
export function TaskWorkspacePreviewAction({
	projectId,
	terminalId,
	sessionInstanceId,
}: TaskWorkspacePreviewActionProps): React.ReactElement | null {
	const getRuntime = () => getRuntimeTrpcClient(projectId).runtime;
	type PreviewStatus = Awaited<ReturnType<ReturnType<typeof getRuntime>["getTaskWorkspacePreview"]["query"]>>;
	const [status, setStatus] = useState<PreviewStatus | null>(null);
	const [openError, setOpenError] = useState<string | null>(null);
	const [opening, setOpening] = useState(false);
	const openInFlight = useRef(false);

	useEffect(() => {
		let active = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const poll = async () => {
			try {
				const next = await getRuntimeTrpcClient(projectId).runtime.getTaskWorkspacePreview.query({
					taskId: terminalId,
					sessionInstanceId,
				});
				if (!active) return;
				setStatus(next);
				if (next.status === "unconfigured") return;
			} catch {
				if (!active) return;
				setStatus({
					status: "unavailable",
					error: "Could not check the preview. Keep this tab open to try again.",
				});
			}
			timer = setTimeout(poll, PREVIEW_POLL_MS);
		};
		void poll();
		return () => {
			active = false;
			clearTimeout(timer);
		};
	}, [projectId, sessionInstanceId, terminalId]);

	if (!status || status.status === "unconfigured") return null;
	const openPreview = async () => {
		if (status.status !== "ready" || openInFlight.current) return;
		openInFlight.current = true;
		setOpening(true);
		setOpenError(null);
		try {
			const result = await getRuntime().openTaskWorkspacePreview.mutate({ taskId: terminalId, sessionInstanceId });
			if (!result.ok) setOpenError(result.error);
		} catch {
			setOpenError("Could not open the preview. Try again when it is ready.");
		} finally {
			openInFlight.current = false;
			setOpening(false);
		}
	};

	return (
		<div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11.5px]/[1.5]">
			{status.status === "ready" ? (
				<Button
					variant="ghost"
					size="sm"
					className={TASK_TERMINAL_COMPACT_BUTTON}
					icon={<Globe size={14} />}
					disabled={opening}
					onClick={openPreview}
				>
					{opening ? "Opening…" : "Open preview"}
				</Button>
			) : (
				<span className={status.status === "unavailable" ? "text-status-orange" : "text-text-secondary"}>
					{status.status === "waiting" ? "Waiting for preview" : status.error}
				</span>
			)}
			{status.url ? (
				<span className="max-w-40 min-w-0 truncate font-mono text-text-secondary" title={status.url}>
					{status.url}
				</span>
			) : null}
			{openError ? (
				<span role="alert" className="wrap-anywhere text-status-orange">
					{openError}
				</span>
			) : null}
		</div>
	);
}
