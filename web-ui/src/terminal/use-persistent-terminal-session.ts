import type { MutableRefObject } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { registerTerminalController } from "@/terminal/terminal-controller-registry";
import { disposeDedicatedTerminal, ensureDedicatedTerminal, isDedicatedTerminalTaskId } from "@/terminal/terminal-pool";
import { acquireTaskTerminal, type TaskTerminalHandle } from "@/terminal/terminal-reuse-manager";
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
	sessionPid?: number | null;
	sessionInstanceId?: string | null;
	terminalBackgroundColor: string;
	cursorColor: string;
}

export interface UsePersistentTerminalSessionResult {
	containerRef: MutableRefObject<HTMLDivElement | null>;
	lastError: string | null;
	isLoading: boolean;
	isContentPending: boolean;
	clearTerminal: () => void;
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
	sessionPid,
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
	const previousAgentStartRef = useRef<{ sessionStartedAt: number | null; sessionInstanceId: string | null } | null>(
		null,
	);
	const [lastError, setLastError] = useState<string | null>(null);
	const [isLoading, setIsLoading] = useState(true);
	const [isContentPending, setIsContentPending] = useState(false);
	callbackRef.current = {
		onSummary,
		onConnectionReady,
		onExit,
	};

	const handleLastError = useCallback((message: string | null) => {
		// The handle replays null before readiness on subscribe, and clears a
		// failure only when starting a fresh connection attempt.
		setLastError(message);
		setIsLoading(message === null);
	}, []);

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
		const unsubscribe = terminal.subscribe({
			onConnectionReady: (connectedTaskId: string) => {
				setIsLoading(false);
				callbackRef.current.onConnectionReady?.(connectedTaskId);
			},
			onLastError: handleLastError,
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
	}, [enabled, handleLastError, isVisible, projectId, taskCreatedAt, taskId]);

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

		// A hidden renderer must not remain a terminal listener for the runtime.
		if (!enabled || !isVisible || !projectId) {
			setLastError(enabled && isVisible && !projectId ? "No project selected." : null);
			setIsLoading(false);
			return;
		}
		const container = containerRef.current;
		if (!container) {
			return;
		}

		const { terminal, release } = acquireTaskTerminal(taskId, projectId, taskCreatedAt, container);
		terminalRef.current = terminal;
		setLastError(null);
		setIsLoading(true);
		const unsubscribe = terminal.subscribe({
			onContentPending: setIsContentPending,
			onConnectionReady: (connectedTaskId: string) => {
				setIsLoading(false);
				callbackRef.current.onConnectionReady?.(connectedTaskId);
			},
			onLastError: handleLastError,
			onSummary: (summary: RuntimeTaskSessionSummary) => {
				callbackRef.current.onSummary?.(projectId, summary);
			},
			onExit: (exitTaskId: string, exitCode: number | null) => {
				callbackRef.current.onExit?.(exitTaskId, exitCode);
			},
		});
		return () => {
			unsubscribe();
			release();
			previousAgentStartRef.current = null;
			if (terminalRef.current === terminal) {
				terminalRef.current = null;
			}
		};
	}, [enabled, handleLastError, isVisible, projectId, taskCreatedAt, taskId]);

	useEffect(() => {
		if (!isDedicatedTerminalTaskId(taskId)) {
			terminalRef.current?.show(appearanceRef.current, { autoFocus, isVisible });
		}
	}, [autoFocus, enabled, isVisible, projectId, taskCreatedAt, taskId]);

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
		previousAgentStartRef.current = { sessionStartedAt, sessionInstanceId };
		if (
			previousStart &&
			(previousStart.sessionStartedAt !== sessionStartedAt ||
				(sessionInstanceId !== null && previousStart.sessionInstanceId !== sessionInstanceId))
		) {
			// The socket may already have restored the replacement PTY. Follow a
			// late React reset with an authoritative restore, without hiding the
			// viewer or replaying its activation autofocus.
			terminal.reset();
			terminal.requestRestore();
		}
	}, [enabled, isVisible, projectId, sessionInstanceId, sessionStartedAt, taskCreatedAt, taskId]);

	useEffect(() => {
		if (!projectId || !sessionInstanceId || !enabled || !isVisible) {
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
						ready =
							summary?.taskId === taskId &&
							summary.sessionInstanceId === sessionInstanceId &&
							summary.startedAt === sessionStartedAt &&
							(sessionPid === undefined || summary.pid === sessionPid) &&
							(taskCreatedAt === undefined || summary.taskCreatedAt === taskCreatedAt);
						onReadyChange(ready);
					},
				}),
		);
		return () => {
			active = false;
			unregister();
		};
	}, [enabled, isVisible, projectId, sessionInstanceId, sessionPid, sessionStartedAt, taskCreatedAt, taskId]);

	const clearTerminal = useCallback(() => {
		terminalRef.current?.clear();
	}, []);

	return {
		containerRef,
		lastError,
		isLoading,
		isContentPending: lastError === null && isContentPending,
		clearTerminal,
	};
}
