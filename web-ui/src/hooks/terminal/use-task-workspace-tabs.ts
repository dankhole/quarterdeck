import { getRuntimeTaskWorkspaceTerminalId, parseRuntimeTaskWorkspaceTerminalId } from "@runtime-contract";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { notifyError } from "@/components/app-toaster";
import {
	AGENT_TAB,
	editTaskShellTabs,
	getTaskShellTabsSnapshot,
	getTaskWorkspaceCommandDigest,
	getTaskWorkspaceCommands,
	LEGACY_SHELL_TAB,
	MAX_TASK_SHELL_TABS,
	readTaskShellTabs,
	subscribeTaskShellTabs,
	type TaskWorkspaceCommand,
	type TaskWorkspaceTab,
	taskWorkspaceScopeKey,
	taskWorkspaceTabKey,
	validateTaskShellName,
	type WorkspaceTerminalPending,
} from "@/hooks/terminal/task-workspace-tabs";
import { estimateShellTerminalCols, HOME_TERMINAL_ROWS } from "@/hooks/terminal/terminal-panels";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { RuntimeProjectShortcut, RuntimeTaskSessionSummary } from "@/runtime/types";
import { getTerminalGeometry } from "@/terminal/terminal-geometry-registry";
import type { CardSelection } from "@/types";
import { toErrorMessage } from "@/utils/to-error-message";

interface UseTaskWorkspaceTabsInput {
	projectId: string | null;
	selectedCard: CardSelection | null;
	shortcuts: RuntimeProjectShortcut[];
	sessions: Record<string, RuntimeTaskSessionSummary>;
	onSummary: (projectId: string, summary: RuntimeTaskSessionSummary) => void;
	showWorkspace: () => void;
	hideWorkspace: () => void;
	isWorkspaceOpen: boolean;
	openLegacyShell: () => void;
}

export interface UseTaskWorkspaceTabsResult {
	activeTab: string;
	lastAuxiliaryTab: string;
	tabs: TaskWorkspaceTab[];
	configuredCommands: readonly TaskWorkspaceCommand[];
	canAddShell: boolean;
	selectTab: (tab: string) => void;
	saveShell: (name: string, id?: string) => string | null;
	removeShell: (id: string) => void;
	startTab: (tab: string) => void;
	stopTab: (tab: string, sessionInstanceId: string) => void;
	runShortcut: (shortcutId: string) => Promise<void>;
}

interface WorkspaceView {
	scopeKey: string | null;
	activeTab: string;
	openedCommands: string[];
}

const emptyView = (scopeKey: string | null): WorkspaceView => ({
	scopeKey,
	activeTab: LEGACY_SHELL_TAB,
	openedCommands: [],
});

export function useTaskWorkspaceTabs({
	projectId,
	selectedCard,
	shortcuts,
	sessions,
	onSummary,
	showWorkspace,
	hideWorkspace,
	isWorkspaceOpen,
	openLegacyShell,
}: UseTaskWorkspaceTabsInput): UseTaskWorkspaceTabsResult {
	const taskId = selectedCard?.card.id;
	const taskCreatedAt = selectedCard?.card.createdAt;
	const taskAvailable = selectedCard !== null && selectedCard.column.id !== "trash";
	const scope = useMemo(
		() =>
			projectId && taskAvailable && taskId && taskCreatedAt !== undefined
				? { projectId, taskId, taskCreatedAt, key: taskWorkspaceScopeKey(projectId, taskId, taskCreatedAt) }
				: null,
		[projectId, taskAvailable, taskId, taskCreatedAt],
	);
	const scopeKey = scope?.key ?? null;
	const currentScope = useRef(scope);
	useLayoutEffect(() => {
		currentScope.current = scope;
		return () => {
			currentScope.current = null;
		};
	}, [scope]);

	const [storedView, setView] = useState(() => emptyView(scopeKey));
	if (storedView.scopeKey !== scopeKey) setView(emptyView(scopeKey));
	const view = storedView.scopeKey === scopeKey ? storedView : emptyView(scopeKey);
	const snapshot = useSyncExternalStore(subscribeTaskShellTabs, getTaskShellTabsSnapshot, () => null);
	const definitions = useMemo(() => (scopeKey ? readTaskShellTabs(snapshot, scopeKey) : []), [scopeKey, snapshot]);
	// A pending process action is not a live claim. Hold a local lock just until
	// its RPC settles; the runtime independently arbitrates concurrent clients.
	const actions = useRef(new Map<string, WorkspaceTerminalPending>());
	const [pending, setPending] = useState<ReadonlyMap<string, WorkspaceTerminalPending>>(() => new Map());
	const [errors, setErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
	const tabs = useMemo<TaskWorkspaceTab[]>(() => {
		if (!scope) return [];
		const { taskId, taskCreatedAt, key } = scope;
		function makeTab(kind: TaskWorkspaceTab["kind"], id: string, label: string, shortcut?: RuntimeProjectShortcut) {
			const terminalId = getRuntimeTaskWorkspaceTerminalId(taskId, kind, id);
			const summary = sessions[terminalId];
			return {
				kind,
				id,
				label,
				terminalId,
				shortcut,
				summary: summary?.taskCreatedAt === taskCreatedAt ? summary : null,
				pending: pending.get(`${key}:${terminalId}`) ?? null,
				error: errors.get(`${key}:${terminalId}`) ?? null,
			} satisfies TaskWorkspaceTab;
		}
		const shells = definitions.map(({ id, name }) => makeTab("shell", id, name));
		const commands = shortcuts.flatMap((shortcut) => {
			if (!shortcut.id) return [];
			const tab = makeTab("command", shortcut.id, shortcut.label, shortcut);
			return tab.summary || tab.pending || tab.error || view.openedCommands.includes(shortcut.id) ? [tab] : [];
		});
		const knownTerminalIds = new Set([...shells, ...commands].map((tab) => tab.terminalId));
		// A definition removed in another window does not hide control of an existing process.
		const orphaned = Object.values(sessions).flatMap((summary) => {
			if (summary.pid == null || summary.taskCreatedAt !== taskCreatedAt || knownTerminalIds.has(summary.taskId))
				return [];
			const identity = parseRuntimeTaskWorkspaceTerminalId(summary.taskId);
			if (!identity || identity.taskId !== taskId) return [];
			return [
				{
					...makeTab(
						identity.kind,
						identity.tabId,
						identity.kind === "shell" ? "Removed shell" : "Removed command",
					),
					orphaned: true,
				},
			];
		});
		return [...shells, ...commands, ...orphaned];
	}, [definitions, errors, pending, scope, sessions, shortcuts, view.openedCommands]);
	const lastAuxiliaryTab = tabs.some((tab) => taskWorkspaceTabKey(tab.kind, tab.id) === view.activeTab)
		? view.activeTab
		: LEGACY_SHELL_TAB;
	const activeTab = isWorkspaceOpen ? lastAuxiliaryTab : AGENT_TAB;

	const runAction = useCallback(
		async (
			tab: Pick<TaskWorkspaceTab, "id" | "kind" | "terminalId" | "shortcut">,
			stopInstanceId?: string,
		): Promise<void> => {
			if (!scope || scope !== currentScope.current) return;
			const key = `${scope.key}:${tab.terminalId}`;
			if (actions.current.has(key)) return;
			actions.current.set(key, stopInstanceId ? "stopping" : "starting");
			setPending(new Map(actions.current));
			setErrors((previous) => {
				if (!previous.has(key)) return previous;
				const next = new Map(previous);
				next.delete(key);
				return next;
			});
			try {
				const { runtime } = getRuntimeTrpcClient(scope.projectId);
				if (stopInstanceId) {
					const result = await runtime.stopTaskSession.mutate({
						taskId: tab.terminalId,
						sessionInstanceId: stopInstanceId,
						waitForExit: true,
					});
					if (!result.ok || result.didExit !== true) {
						throw new Error(result.error ?? "Could not confirm that the terminal stopped.");
					}
					if (result.summary) onSummary(scope.projectId, result.summary);
				} else {
					let expectedCommandDigest: string | undefined;
					if (tab.kind === "command") {
						if (!tab.shortcut) throw new Error("This saved command is no longer available.");
						expectedCommandDigest = await getTaskWorkspaceCommandDigest(tab.shortcut);
						if (scope !== currentScope.current) return;
					}
					const geometry = getTerminalGeometry(tab.terminalId);
					const result = await runtime.startShellSession.mutate({
						taskId: tab.terminalId,
						projectTaskId: scope.taskId,
						cols: geometry?.cols ?? estimateShellTerminalCols(),
						rows: geometry?.rows ?? HOME_TERMINAL_ROWS,
						workspace: {
							kind: tab.kind,
							tabId: tab.id,
							taskCreatedAt: scope.taskCreatedAt,
							...(expectedCommandDigest === undefined ? {} : { expectedCommandDigest }),
						},
					});
					if (!result.ok || !result.summary) throw new Error(result.error ?? "Could not start the terminal.");
					onSummary(scope.projectId, result.summary);
				}
			} catch (error) {
				const message = toErrorMessage(error);
				setErrors((previous) => new Map([[key, message] as const, ...previous].slice(0, 64)));
			} finally {
				actions.current.delete(key);
				setPending(new Map(actions.current));
			}
		},
		[onSummary, scope],
	);

	const selectTab = useCallback(
		(tabKey: string) => {
			if (!scope || scope !== currentScope.current || tabKey === activeTab) return;
			if (tabKey === AGENT_TAB) {
				hideWorkspace();
				return;
			}
			setView((previous) => ({ ...previous, activeTab: tabKey }));
			showWorkspace();
		},
		[activeTab, hideWorkspace, scope, showWorkspace],
	);
	const saveShell = useCallback(
		(name: string, id?: string): string | null => {
			if (!scope || scope !== currentScope.current) return "This task is no longer selected.";
			try {
				const nextId = id ?? globalThis.crypto.randomUUID();
				editTaskShellTabs(scope.key, (previous) => {
					const label = validateTaskShellName(name, previous, id);
					if (id) {
						if (!previous.some((tab) => tab.id === id)) throw new Error("This shell tab no longer exists.");
						return previous.map((tab) => (tab.id === id ? { ...tab, name: label } : tab));
					}
					if (previous.length >= MAX_TASK_SHELL_TABS) throw new Error("Remove a stopped shell tab first.");
					return [...previous, { id: nextId, name: label }];
				});
				setView((previous) => ({ ...previous, activeTab: taskWorkspaceTabKey("shell", nextId) }));
				showWorkspace();
				return null;
			} catch (error) {
				return toErrorMessage(error);
			}
		},
		[scope, showWorkspace],
	);
	const removeShell = useCallback(
		(id: string) => {
			if (!scope || scope !== currentScope.current) return;
			const tab = tabs.find((tab) => tab.kind === "shell" && tab.id === id);
			if (!tab || tab.summary?.pid != null || actions.current.has(`${scope.key}:${tab.terminalId}`)) return;
			try {
				editTaskShellTabs(scope.key, (previous) => previous.filter((definition) => definition.id !== id));
				setView((previous) => ({ ...previous, activeTab: LEGACY_SHELL_TAB }));
			} catch (error) {
				notifyError(toErrorMessage(error));
			}
		},
		[scope, tabs],
	);
	const startTab = useCallback(
		(key: string) => {
			if (!scope || scope !== currentScope.current) return;
			if (key === LEGACY_SHELL_TAB) {
				openLegacyShell();
				return;
			}
			const tab = tabs.find((tab) => taskWorkspaceTabKey(tab.kind, tab.id) === key);
			if (tab && !tab.orphaned && tab.summary?.pid == null) void runAction(tab);
		},
		[openLegacyShell, runAction, scope, tabs],
	);
	const stopTab = useCallback(
		(key: string, sessionInstanceId: string) => {
			const tab = tabs.find((tab) => taskWorkspaceTabKey(tab.kind, tab.id) === key);
			if (tab?.summary?.pid != null && tab.summary.sessionInstanceId === sessionInstanceId) {
				void runAction(tab, sessionInstanceId);
			}
		},
		[runAction, tabs],
	);
	const runShortcut = useCallback(
		async (shortcutId: string) => {
			const shortcut = shortcuts.find((shortcut) => shortcut.id === shortcutId);
			if (!scope || scope !== currentScope.current || !shortcut) {
				throw new Error("This task or saved command is no longer available.");
			}
			setView((previous) => ({
				...previous,
				activeTab: taskWorkspaceTabKey("command", shortcutId),
				openedCommands: previous.openedCommands.includes(shortcutId)
					? previous.openedCommands
					: [...previous.openedCommands, shortcutId],
			}));
			showWorkspace();
			const terminalId = getRuntimeTaskWorkspaceTerminalId(scope.taskId, "command", shortcutId);
			const summary = sessions[terminalId];
			if (summary?.taskCreatedAt === scope.taskCreatedAt && summary.pid !== null) return;
			await runAction({ id: shortcutId, kind: "command", terminalId, shortcut });
		},
		[runAction, scope, sessions, shortcuts, showWorkspace],
	);

	const canAddShell = scope !== null && definitions.length < MAX_TASK_SHELL_TABS;
	const configuredCommands = useMemo(() => (scope ? getTaskWorkspaceCommands(shortcuts) : []), [scope, shortcuts]);
	return useMemo(
		() => ({
			activeTab,
			lastAuxiliaryTab,
			tabs,
			configuredCommands,
			canAddShell,
			selectTab,
			saveShell,
			removeShell,
			startTab,
			stopTab,
			runShortcut,
		}),
		[
			activeTab,
			lastAuxiliaryTab,
			tabs,
			configuredCommands,
			canAddShell,
			selectTab,
			saveShell,
			removeShell,
			startTab,
			stopTab,
			runShortcut,
		],
	);
}
