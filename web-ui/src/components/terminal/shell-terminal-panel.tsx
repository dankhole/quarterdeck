import type { ReactElement, ReactNode } from "react";

import {
	PersistentTerminalPanelLayout,
	type PersistentTerminalSessionControls,
} from "@/components/terminal/persistent-terminal-panel-layout";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { usePersistentTerminalSession } from "@/terminal/use-persistent-terminal-session";

export interface ShellTerminalPanelProps {
	taskId: string;
	projectId: string | null;
	taskCreatedAt?: number;
	terminalEnabled?: boolean;
	summary: RuntimeTaskSessionSummary | null;
	onSummary?: (projectId: string, summary: RuntimeTaskSessionSummary) => void;
	/** Workspace panels supply their shared status row while retaining the viewer's Clear action. */
	renderHeader?: (clearTerminal: PersistentTerminalSessionControls["clearTerminal"]) => ReactNode;
	/** Hide the viewer without terminating the shell process. */
	onClose?: () => void;
	onTerminate?: () => void;
	autoFocus?: boolean;
	headerTitle?: string;
	headerSubtitle?: string | null;
	panelBackgroundColor?: string;
	terminalBackgroundColor?: string;
	cursorColor?: string;
	isVisible?: boolean;
	launchCommand?: string | null;
	onLaunchCommand?: () => void;
	isExpanded?: boolean;
	onToggleExpand?: () => void;
	onRestart?: () => void;
	onExit?: (taskId: string, exitCode: number | null) => void;
}

export function ShellTerminalPanel(props: ShellTerminalPanelProps): ReactElement {
	const sessionControls: PersistentTerminalSessionControls = usePersistentTerminalSession({
		taskId: props.taskId,
		projectId: props.projectId,
		taskCreatedAt: props.taskCreatedAt,
		enabled: props.terminalEnabled ?? true,
		onSummary: props.onSummary,
		onExit: props.onExit,
		autoFocus: props.autoFocus,
		isVisible: props.isVisible,
		sessionStartedAt: props.summary?.startedAt ?? null,
		sessionInstanceId: props.summary?.sessionInstanceId ?? null,
		terminalBackgroundColor: props.terminalBackgroundColor ?? "var(--color-surface-1)",
		cursorColor: props.cursorColor ?? "var(--color-text-primary)",
	});

	return (
		<PersistentTerminalPanelLayout
			taskId={props.taskId}
			sessionControls={sessionControls}
			header={props.renderHeader?.(sessionControls.clearTerminal)}
			onClose={props.onClose}
			closeLabel="Hide shell"
			onTerminate={props.onTerminate}
			headerTitle={props.headerTitle ?? "Shell"}
			headerSubtitle={props.headerSubtitle ?? null}
			panelBackgroundColor={props.panelBackgroundColor}
			terminalBackgroundColor={props.terminalBackgroundColor}
			commandAction={
				props.launchCommand && props.onLaunchCommand
					? {
							command: props.launchCommand,
							onRun: props.onLaunchCommand,
						}
					: undefined
			}
			isExpanded={props.isExpanded}
			onToggleExpand={props.onToggleExpand}
			onRestart={props.onRestart}
		/>
	);
}
