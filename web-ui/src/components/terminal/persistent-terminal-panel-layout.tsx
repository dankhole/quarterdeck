import "@xterm/xterm/css/xterm.css";

import { Command, Eraser, Maximize2, MessageSquare, Minimize2, RotateCw, Square, X } from "lucide-react";
import type { MutableRefObject, ReactElement, ReactNode } from "react";
import { useMemo } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { HOME_TERMINAL_TASK_ID } from "@/terminal/terminal-constants";
import { getTerminalController } from "@/terminal/terminal-controller-registry";
import { isMacPlatform } from "@/utils/platform";

export interface PersistentTerminalSessionControls {
	clearTerminal: () => void;
	containerRef: MutableRefObject<HTMLDivElement | null>;
	isLoading: boolean;
	isContentPending?: boolean;
	lastError: string | null;
}

export interface PersistentTerminalPanelLayoutProps {
	taskId: string;
	sessionControls: PersistentTerminalSessionControls;
	header?: ReactNode;
	onClose?: () => void;
	closeLabel?: string;
	onTerminate?: () => void;
	headerTitle?: string;
	headerSubtitle?: string | null;
	panelBackgroundColor?: string;
	terminalBackgroundColor?: string;
	commandAction?: {
		command: string | null;
		onRun: () => void;
	};
	isExpanded?: boolean;
	onToggleExpand?: () => void;
	onRestart?: () => void;
}

export function PersistentTerminalPanelLayout({
	taskId,
	sessionControls,
	header,
	onClose,
	closeLabel = "Close terminal",
	onTerminate,
	headerTitle = "Terminal",
	headerSubtitle = null,
	panelBackgroundColor = "var(--color-surface-1)",
	terminalBackgroundColor = "var(--color-surface-1)",
	commandAction,
	isExpanded = false,
	onToggleExpand,
	onRestart,
}: PersistentTerminalPanelLayoutProps): ReactElement {
	const { containerRef, isLoading, isContentPending, lastError, clearTerminal } = sessionControls;
	const commandLabel = useMemo(() => {
		const normalizedCommand = commandAction?.command?.trim();
		if (!normalizedCommand) {
			return null;
		}
		return normalizedCommand.split(/\s+/)[0] ?? null;
	}, [commandAction?.command]);

	const isHomeTerminal = taskId === HOME_TERMINAL_TASK_ID;
	return (
		<section
			aria-label={isHomeTerminal ? "Home terminal" : undefined}
			style={{
				display: "flex",
				flex: "1 1 0",
				flexDirection: "column",
				minWidth: 0,
				minHeight: 0,
				background: panelBackgroundColor,
			}}
		>
			{header != null ? (
				header
			) : onClose ? (
				<div
					style={{
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
						gap: 8,
						padding: "6px 0 0 3px",
					}}
				>
					<div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
						<span className="text-text-secondary" style={{ fontSize: 12 }}>
							{headerTitle}
						</span>
						{headerSubtitle ? (
							<span
								className="truncate font-mono text-text-secondary"
								style={{ fontSize: 10 }}
								title={headerSubtitle}
							>
								{headerSubtitle}
							</span>
						) : null}
					</div>
					<div style={{ display: "flex", alignItems: "center", gap: 2, marginRight: "-6px" }}>
						{commandLabel && commandAction ? (
							<Tooltip side="top" content={`Run ${commandLabel}`}>
								<Button
									icon={<MessageSquare size={12} />}
									variant="ghost"
									size="sm"
									onClick={commandAction.onRun}
									aria-label={`Run ${commandLabel}`}
								/>
							</Tooltip>
						) : null}
						<Tooltip side="top" content="Clear">
							<Button
								icon={<Eraser size={12} />}
								variant="ghost"
								size="sm"
								onClick={clearTerminal}
								aria-label="Clear terminal"
							/>
						</Tooltip>
						{onRestart ? (
							<Tooltip side="top" content="Restart terminal">
								<Button
									icon={<RotateCw size={12} />}
									variant="ghost"
									size="sm"
									onClick={onRestart}
									aria-label="Restart terminal"
								/>
							</Tooltip>
						) : null}
						{onTerminate ? (
							<Tooltip side="top" content="Terminate shell">
								<Button
									icon={<Square size={12} />}
									variant="ghost"
									size="sm"
									onClick={onTerminate}
									aria-label="Terminate shell"
								/>
							</Tooltip>
						) : null}
						{onToggleExpand ? (
							<Tooltip
								side="top"
								content={
									<span style={{ display: "inline-flex", alignItems: "center", gap: 6, whiteSpace: "nowrap" }}>
										<span>{isExpanded ? "Collapse" : "Expand"}</span>
										<span
											style={{ display: "inline-flex", alignItems: "center", gap: 2, whiteSpace: "nowrap" }}
										>
											<span>(</span>
											{isMacPlatform ? <Command size={11} /> : <span style={{ fontSize: 11 }}>Ctrl</span>}
											<span>+ M)</span>
										</span>
									</span>
								}
							>
								<Button
									icon={isExpanded ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
									variant="ghost"
									size="sm"
									onClick={onToggleExpand}
									aria-label={isExpanded ? "Collapse terminal" : "Expand terminal"}
								/>
							</Tooltip>
						) : null}
						<Tooltip side="top" content={closeLabel}>
							<Button
								icon={<X size={14} />}
								variant="ghost"
								size="sm"
								onClick={onClose}
								aria-label={closeLabel}
							/>
						</Tooltip>
					</div>
				</div>
			) : null}
			<div
				className={cn(
					"flex min-h-0 flex-1 flex-col overflow-hidden",
					isHomeTerminal ? "py-[3px] pr-[1.5px] pl-[3px]" : "px-4 py-3",
				)}
				style={isHomeTerminal ? undefined : { background: terminalBackgroundColor }}
				onClick={() => getTerminalController(taskId)?.focus?.()}
			>
				<div
					ref={containerRef}
					className="kb-terminal-container"
					style={{
						height: "100%",
						width: "100%",
						position: "relative",
						background: terminalBackgroundColor,
						overflow: "hidden",
					}}
				>
					{isLoading || isContentPending ? (
						<div
							role="status"
							className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-2 bg-surface-1 text-sm text-text-secondary"
							style={isHomeTerminal ? undefined : { background: terminalBackgroundColor }}
						>
							<Spinner size={24} />
							<span>{isContentPending ? "Starting agent…" : "Connecting terminal…"}</span>
						</div>
					) : null}
				</div>
			</div>
			{lastError ? (
				<div className="flex gap-2 rounded-none border-t border-status-red/30 bg-status-red/10 p-3 text-[13px] text-readable-status-red">
					{lastError}
				</div>
			) : null}
		</section>
	);
}
