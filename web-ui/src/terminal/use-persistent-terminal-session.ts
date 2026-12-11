import type { MutableRefObject } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { registerTerminalController } from "@/terminal/terminal-controller-registry";
import { disposeDedicatedTerminal, ensureDedicatedTerminal, isDedicatedTerminalTaskId } from "@/terminal/terminal-pool";
import {
	acquireTaskTerminal,
	releaseTaskTerminal,
	stageTaskTerminalContainer,
	type TaskTerminalHandle,
} from "@/terminal/terminal-reuse-manager";
import { createClientLogger } from "@/utils/client-logger";

const log = createClientLogger("persistent-terminal-session");

interface UsePersistentTerminalSessionInput {
	taskId: string;
	projectId: string | null;
	taskCreatedAt?: number;
	enabled?: boolean;
	onSummary?: (projectId: string, summary: RuntimeTaskSessionSummary) => void;
	onConnectionReady?: (taskId: string) => void;
	onExit?: (taskId: string, exitCode: number | null) => void;
	autoFocus?: boolean;
	isVisible?: boolean;
	sessionStartedAt?: number | null;
	sessionInstanceId?: string | null;
	terminalBackgroundColor: string;
	cursorColor: string;
}

export interface UsePersistentTerminalSessionResult {
	containerRef: MutableRefObject<HTMLDivElement | null>;
	lastError: string | null;
	isLoading: boolean;
	isContentPending: boolean;
	isStopping: boolean;
	clearTerminal: () => void;
	stopTerminal: () => Promise<void>;
}

export function usePersistentTerminalSession({
	taskId,
	projectId,
	taskCreatedAt,
	enabled = true,
	onSummary,
	onConnectionReady,
	onExit,
	autoFocus = false,
	isVisible = true,
	sessionStartedAt = null,
	sessionInstanceId = null,
	terminalBackgroundColor,
	cursorColor,
}: UsePersistentTerminalSessionInput): UsePersistentTerminalSessionResult {
	const containerRef = useRef<HTMLDivElement | null>(null);
	const terminalRef = useRef<TaskTerminalHandle | null>(null);
	const callbackRef = useRef<{
		onSummary?: (projectId: string, summary: RuntimeTaskSessionSummary) => void;
		onConnectionReady?: (taskId: string) => void;
		onExit?: (taskId: string, exitCode: number | null) => void;
	}>({
		onSummary,
		onConnectionReady,
		onExit,
	});
	const previousAgentStartRef = useRef<number | null | undefined>(undefined);
	const [lastError, setLastError] = useState<string | null>(null);
	const [isLoading, setIsLoading] = useState(true);
	const [isContentPending, setIsContentPending] = useState(false);
	const [isStopping, setIsStopping] = useState(false);
	callbackRef.current = {
		onSummary,
		onConnectionReady,
		onExit,
	};

	// Appearance changes update the mounted viewer without replacing its sockets.
	const appearanceRef = useRef({ cursorColor, terminalBackgroundColor });
	appearanceRef.current = { cursorColor, terminalBackgroundColor };

	// The attachment controller reconnects on native PTY identity changes.
	// Replacing the viewer here races initial shell startup and replays autofocus.
	useEffect(() => {
		if (!isDedicatedTerminalTaskId(taskId)) {
			return;
		}
		setIsContentPending(false);
		if (!enabled || !isVisible || !projectId) {
			setLastError(enabled && isVisible && !projectId ? "No project selected." : null);
			setIsLoading(false);
			setIsStopping(false);
			return;
		}
		const container = containerRef.current;
		if (!container) {
			return;
		}
		const { cursorColor, terminalBackgroundColor } = appearanceRef.current;
		const terminal = ensureDedicatedTerminal({
			taskId,
			projectId,
			taskCreatedAt,
			cursorColor,
			terminalBackgroundColor,
		});
		terminalRef.current = terminal;
		setLastError(null);
		setIsLoading(true);
		setIsStopping(false);
		const unsubscribe = terminal.subscribe({
			onConnectionReady: (connectedTaskId: string) => {
				setIsLoading(false);
				callbackRef.current.onConnectionReady?.(connectedTaskId);
			},
			onLastError: setLastError,
			onSummary: (summary: RuntimeTaskSessionSummary) => {
				callbackRef.current.onSummary?.(projectId, summary);
			},
			onExit: (exitTaskId: string, exitCode: number | null) => {
				callbackRef.current.onExit?.(exitTaskId, exitCode);
			},
		});
		terminal.attachToStageContainer(container);
		return () => {
			log.debug("disposing dedicated shell viewer", { taskId, projectId });
			unsubscribe();
			if (terminalRef.current === terminal) {
				terminalRef.current = null;
			}
			// Only browser resources are released. The runtime retains the shell
			// process and output; a fresh viewer restores them on reattachment.
			disposeDedicatedTerminal(projectId, taskId);
		};
	}, [enabled, isVisible, projectId, taskCreatedAt, taskId]);

	useEffect(() => {
		if (isDedicatedTerminalTaskId(taskId)) {
			terminalRef.current?.show({ cursorColor, terminalBackgroundColor }, { autoFocus, isVisible });
		}
	}, [autoFocus, cursorColor, enabled, isVisible, projectId, taskCreatedAt, taskId, terminalBackgroundColor]);

	useEffect(() => {
		if (isDedicatedTerminalTaskId(taskId)) {
			return;
		}
		setIsContentPending(false);

		// Shared task terminals are the pooled agent-terminal path.
		if (!enabled || !projectId) {
			releaseTaskTerminal(taskId);
			setLastError(enabled ? "No project selected." : null);
			setIsLoading(false);
			setIsStopping(false);
			return;
		}
		const container = containerRef.current;
		if (!container) {
			return;
		}

		// Ensure pooled task terminals are staged in this container.
		stageTaskTerminalContainer(container);

		const terminal = acquireTaskTerminal(taskId, projectId);
		terminalRef.current = terminal;
		setLastError(null);
		setIsLoading(true);
		setIsStopping(false);
		const unsubscribe = terminal.subscribe({
			onContentPending: setIsContentPending,
			onConnectionReady: (connectedTaskId: string) => {
				setIsLoading(false);
				callbackRef.current.onConnectionReady?.(connectedTaskId);
			},
			onLastError: setLastError,
			onSummary: (summary: RuntimeTaskSessionSummary) => {
				callbackRef.current.onSummary?.(projectId, summary);
			},
			onExit: (exitTaskId: string, exitCode: number | null) => {
				callbackRef.current.onExit?.(exitTaskId, exitCode);
			},
		});
		return () => {
			unsubscribe();
			terminal.hide();
			previousAgentStartRef.current = undefined;
			if (terminalRef.current === terminal) {
				terminalRef.current = null;
			}
		};
	}, [enabled, projectId, taskId]);

	useEffect(() => {
		if (!isDedicatedTerminalTaskId(taskId)) {
			terminalRef.current?.show(appearanceRef.current, { autoFocus, isVisible });
		}
	}, [autoFocus, enabled, isVisible, projectId, taskId]);

	useEffect(() => {
		if (!isDedicatedTerminalTaskId(taskId)) {
			terminalRef.current?.setAppearance({ cursorColor, terminalBackgroundColor });
		}
	}, [cursorColor, taskId, terminalBackgroundColor]);

	useEffect(() => {
		const terminal = terminalRef.current;
		if (!terminal || isDedicatedTerminalTaskId(taskId)) {
			return;
		}
		const previousStart = previousAgentStartRef.current;
		previousAgentStartRef.current = sessionStartedAt;
		if (previousStart !== undefined && previousStart !== sessionStartedAt) {
			// The socket may already have restored the replacement PTY. Follow a
			// late React reset with an authoritative restore, without hiding the
			// viewer or replaying its activation autofocus.
			terminal.reset();
			terminal.requestRestore();
		}
	}, [enabled, projectId, sessionStartedAt, taskId]);

	useEffect(() => {
		if (!projectId || !sessionInstanceId || !enabled || (isDedicatedTerminalTaskId(taskId) && !isVisible)) {
			return;
		}
		const terminal = terminalRef.current;
		if (!terminal) {
			return;
		}
		let active = true;
		let ready = false;
		const unregister = registerTerminalController(
			taskId,
			{
				input: (text) => (active && ready ? terminal.input(text) : false),
				paste: (text, options) => active && ready && terminal.paste(text, options),
				focus: () => {
					if (active) terminal.focus();
				},
				waitForLikelyPrompt: async (timeoutMs) =>
					active && ready && (await terminal.waitForLikelyPrompt(timeoutMs)) && active && ready,
			},
			{ projectId, sessionInstanceId, sessionStartedAt },
			(onReadyChange) =>
				terminal.subscribe({
					onInputSessionChange: (summary) => {
						ready = summary?.sessionInstanceId === sessionInstanceId && summary.startedAt === sessionStartedAt;
						onReadyChange(ready);
					},
				}),
		);
		return () => {
			active = false;
			unregister();
		};
	}, [enabled, isVisible, projectId, sessionInstanceId, sessionStartedAt, taskCreatedAt, taskId]);

	const stopTerminal = useCallback(async () => {
		const terminal = terminalRef.current;
		if (!terminal) {
			return;
		}
		setIsStopping(true);
		try {
			await terminal.stop();
		} catch {
			// Keep terminal usable even if stop API fails.
		} finally {
			setIsStopping(false);
		}
	}, []);

	const clearTerminal = useCallback(() => {
		terminalRef.current?.clear();
	}, []);

	return {
		containerRef,
		lastError,
		isLoading,
		isContentPending,
		isStopping,
		clearTerminal,
		stopTerminal,
	};
}
