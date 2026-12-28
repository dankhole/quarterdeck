import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { showAppToast } from "@/components/app-toaster";
import {
	closeFileEditorTab,
	FILE_EDITOR_AUTOSAVE_DELAY_MS,
	type FileEditorAutosaveMode,
	type FileEditorTab,
	getCachedFileEditorTabs,
	hasDirtyCachedFileEditorTabs,
	isFileEditorTabDirty,
	isFileEditorTabEditable,
	markFileEditorTabSaved,
	markFileEditorTabSaving,
	matchesFileEditorRevision,
	updateFileEditorTabError,
	updateFileEditorTabValue,
	upsertLoadedFileEditorTab,
} from "@/hooks/git/file-editor-workspace";
import type { RuntimeFileContentResponse } from "@/runtime/types";
import { useDebouncedEffect, useDocumentEvent, useWindowEvent } from "@/utils/react-use";
import { flushDesktopFileEditorRecovery } from "./desktop-file-editor-recovery";
import {
	type FileEditorScopeIdentity,
	getFileEditorCacheRevision,
	getFileEditorScopeGeneration,
	registerFileEditorScope,
	subscribeFileEditorCache,
	updateCachedFileEditorTabs,
} from "./file-editor-cache";

export interface UseFileEditorWorkspaceInput {
	scopeKey: string;
	scope?: FileEditorScopeIdentity;
	selectedPath: string | null;
	fileContent: RuntimeFileContentResponse | null;
	isContentLoading: boolean;
	isContentError: boolean;
	isReadOnly: boolean;
	autosaveMode: FileEditorAutosaveMode;
	onSelectPath: (path: string | null) => void;
	onCloseFile: () => void;
	reloadFileContent: (path: string) => Promise<RuntimeFileContentResponse | null>;
	saveFileContent: (path: string, content: string, expectedContentHash: string) => Promise<RuntimeFileContentResponse>;
}

export type FileEditorDiscardPrompt =
	| { readonly action: "close" | "reload"; readonly path: string }
	| { readonly action: "close_all"; readonly dirtyCount: number };

export interface UseFileEditorWorkspaceResult {
	readonly tabs: readonly FileEditorTab[];
	readonly activeTab: FileEditorTab | null;
	readonly activePath: string | null;
	readonly canEditActiveTab: boolean;
	readonly isActiveTabDirty: boolean;
	readonly hasDirtyTabs: boolean;
	readonly discardPrompt: FileEditorDiscardPrompt | null;
	handleSelectTab: (path: string) => void;
	handleCloseTab: (path: string) => void;
	handleChangeActiveContent: (value: string) => void;
	handleSaveActiveTab: () => Promise<void>;
	handleSaveAllTabs: () => Promise<void>;
	handleCloseAllTabs: () => void;
	handleAutosaveFocusChange: () => void;
	handleReloadActiveTab: () => Promise<void>;
	handleCancelDiscardPrompt: () => void;
	handleConfirmDiscardPrompt: () => Promise<void>;
}

type SaveFileEditorTabResult = "saved" | "saved_recovery_failed" | "skipped" | "failed";

const SAVED_RECOVERY_WARNING =
	"File saved, but its recovery update could not be confirmed. Choose Retry recovery, or save a copy of your drafts.";

function toErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function useFileEditorDirtyUnloadGuard(): void {
	const handleBeforeUnload = useCallback((event: BeforeUnloadEvent) => {
		if (!hasDirtyCachedFileEditorTabs()) {
			return;
		}
		event.preventDefault();
		event.returnValue = "";
	}, []);

	useWindowEvent("beforeunload", handleBeforeUnload);
}

export function useFileEditorWorkspace(input: UseFileEditorWorkspaceInput): UseFileEditorWorkspaceResult {
	const {
		scopeKey,
		scope,
		selectedPath,
		fileContent,
		isContentLoading,
		isContentError,
		isReadOnly,
		autosaveMode,
		onSelectPath,
		onCloseFile,
		reloadFileContent,
		saveFileContent,
	} = input;
	const [discardPrompt, setDiscardPrompt] = useState<FileEditorDiscardPrompt | null>(null);
	const discardTargetsRef = useRef<readonly FileEditorTab[]>([]);
	const savingPathsRef = useRef(new Set<string>());
	useSyncExternalStore(subscribeFileEditorCache, getFileEditorCacheRevision);
	const tabs = getCachedFileEditorTabs(scopeKey);
	const scopeGeneration = getFileEditorScopeGeneration(scopeKey);
	const currentTab = useCallback(
		(expected: FileEditorTab) => {
			if (scopeGeneration !== getFileEditorScopeGeneration(scopeKey)) return undefined;
			const live = getCachedFileEditorTabs(scopeKey).find((tab) => tab.instanceId === expected.instanceId);
			return matchesFileEditorRevision(live, expected) ? live : undefined;
		},
		[scopeGeneration, scopeKey],
	);
	const isTabSaving = useCallback(
		(tab: FileEditorTab): boolean => {
			return tab.isSaving || savingPathsRef.current.has(JSON.stringify([scopeKey, tab.path]));
		},
		[scopeKey],
	);
	const setScopedTabs = useCallback(
		(updater: (currentTabs: FileEditorTab[]) => FileEditorTab[]) => {
			updateCachedFileEditorTabs(scopeKey, updater, scopeGeneration);
		},
		[scopeKey, scopeGeneration],
	);
	useEffect(() => {
		registerFileEditorScope(scopeKey, scope ?? { projectId: null, taskId: null });
		discardTargetsRef.current = [];
		setDiscardPrompt(null);
	}, [scopeKey, scope]);

	useEffect(() => {
		if (!selectedPath || !fileContent || isContentLoading || isContentError) {
			return;
		}
		setScopedTabs((currentTabs) => upsertLoadedFileEditorTab(currentTabs, selectedPath, fileContent));
	}, [fileContent, isContentError, isContentLoading, selectedPath, setScopedTabs]);

	const activeTab = useMemo(() => tabs.find((tab) => tab.path === selectedPath) ?? null, [selectedPath, tabs]);
	const isActiveTabDirty = activeTab ? isFileEditorTabDirty(activeTab) : false;
	const canEditActiveTab = activeTab ? isFileEditorTabEditable(activeTab, isReadOnly) : false;
	const dirtyTabs = useMemo(() => tabs.filter(isFileEditorTabDirty), [tabs]);
	const hasDirtyTabs = dirtyTabs.length > 0;

	const closeTab = useCallback(
		(target: FileEditorTab) => {
			const live = currentTab(target);
			if (!live || isTabSaving(live)) return;
			const result = closeFileEditorTab(getCachedFileEditorTabs(scopeKey), live, selectedPath);
			setScopedTabs(() => result.tabs);
			if (result.nextActivePath) {
				onSelectPath(result.nextActivePath);
			} else {
				onCloseFile();
			}
		},
		[currentTab, isTabSaving, onCloseFile, onSelectPath, scopeKey, selectedPath, setScopedTabs],
	);

	const closeAllTabs = useCallback(
		(targets: readonly FileEditorTab[]) => {
			const live = getCachedFileEditorTabs(scopeKey);
			if (targets.length !== live.length || live.some(isTabSaving) || !targets.every(currentTab)) return;
			setScopedTabs(() => []);
			onCloseFile();
		},
		[currentTab, isTabSaving, onCloseFile, scopeKey, setScopedTabs],
	);

	const handleCloseTab = useCallback(
		(path: string) => {
			const tab = tabs.find((candidate) => candidate.path === path);
			if (!tab) return;
			if (isTabSaving(tab)) {
				showAppToast({
					intent: "warning",
					message: "Wait for the file save to finish before closing it.",
					timeout: 4000,
				});
				return;
			}
			if (isFileEditorTabDirty(tab)) {
				discardTargetsRef.current = [tab];
				setDiscardPrompt({ action: "close", path });
				return;
			}
			closeTab(tab);
		},
		[closeTab, isTabSaving, tabs],
	);

	const handleCloseAllTabs = useCallback(() => {
		if (tabs.some(isTabSaving)) {
			showAppToast({
				intent: "warning",
				message: "Wait for file saves to finish before closing all files.",
				timeout: 4000,
			});
			return;
		}
		if (dirtyTabs.length > 0) {
			discardTargetsRef.current = tabs;
			setDiscardPrompt({ action: "close_all", dirtyCount: dirtyTabs.length });
			return;
		}
		closeAllTabs(tabs);
	}, [closeAllTabs, dirtyTabs.length, isTabSaving, tabs]);

	const handleChangeActiveContent = useCallback(
		(value: string) => {
			if (!activeTab) return;
			setScopedTabs((currentTabs) => updateFileEditorTabValue(currentTabs, activeTab, value));
		},
		[activeTab, setScopedTabs],
	);

	const saveTab = useCallback(
		async (target: FileEditorTab, intent: "active" | "all" | "autosave"): Promise<SaveFileEditorTabResult> => {
			// Save All and delayed autosave may have awaited other tabs since this list was captured.
			const tab = currentTab(target);
			if (
				!tab ||
				tab.isReloading ||
				(intent === "autosave" && (tab.recoveryRequiresSave || tab.autosaveSuspended)) ||
				discardTargetsRef.current.some((pending) => pending.instanceId === tab.instanceId) ||
				!isFileEditorTabEditable(tab, isReadOnly) ||
				isTabSaving(tab) ||
				!isFileEditorTabDirty(tab)
			) {
				return "skipped";
			}
			const expectedContentHash = tab.contentHash;
			const submittedValue = tab.value;
			if (!expectedContentHash) {
				showAppToast({ intent: "danger", message: "Cannot save without a loaded file revision." });
				return "failed";
			}
			savingPathsRef.current.add(JSON.stringify([scopeKey, tab.path]));
			setScopedTabs((currentTabs) => markFileEditorTabSaving(currentTabs, tab));
			try {
				let saved: RuntimeFileContentResponse;
				try {
					saved = await saveFileContent(tab.path, submittedValue, expectedContentHash);
				} catch (error) {
					const message = toErrorMessage(error);
					setScopedTabs((currentTabs) => updateFileEditorTabError(currentTabs, tab, message));
					showAppToast({ intent: "danger", message, timeout: 7000 });
					return "failed";
				}
				setScopedTabs((currentTabs) => markFileEditorTabSaved(currentTabs, tab, saved));
				// Source truth is already saved. Recovery failure must never reclassify or retry that write.
				const recoveryCommitted = await flushDesktopFileEditorRecovery().catch(() => false);
				if (!recoveryCommitted) {
					if (intent === "active")
						showAppToast({ intent: "warning", message: SAVED_RECOVERY_WARNING, timeout: 7000 });
					return "saved_recovery_failed";
				}
				if (intent === "active") {
					showAppToast({ intent: "success", message: "File saved.", timeout: 2500 });
				}
				return "saved";
			} finally {
				savingPathsRef.current.delete(JSON.stringify([scopeKey, tab.path]));
			}
		},
		[currentTab, isReadOnly, isTabSaving, saveFileContent, scopeKey, setScopedTabs],
	);

	const handleSaveActiveTab = useCallback(async () => {
		if (!activeTab) {
			return;
		}
		await saveTab(activeTab, "active");
	}, [activeTab, saveTab]);

	const handleSaveAllTabs = useCallback(async () => {
		let savedCount = 0;
		let skippedDirtyCount = 0;
		let failedCount = 0;
		let recoveryFailedCount = 0;

		for (const tab of dirtyTabs) {
			const result = await saveTab(tab, "all");
			if (result === "saved") {
				savedCount++;
			} else if (result === "saved_recovery_failed") {
				savedCount++;
				recoveryFailedCount++;
			} else if (result === "failed") {
				failedCount++;
			} else {
				const live = getCachedFileEditorTabs(scopeKey).find((candidate) => candidate.instanceId === tab.instanceId);
				if (live && isFileEditorTabDirty(live)) skippedDirtyCount++;
			}
		}

		if (recoveryFailedCount > 0) {
			const sourceFailures = failedCount + skippedDirtyCount;
			showAppToast({
				intent: "warning",
				message: `${savedCount} file${savedCount === 1 ? "" : "s"} saved, but recovery updates could not all be confirmed.${sourceFailures > 0 ? ` ${sourceFailures} file${sourceFailures === 1 ? "" : "s"} could not be saved.` : ""} Choose Retry recovery, or save a copy of your drafts.`,
				timeout: 7000,
			});
		} else if (savedCount > 0 && failedCount === 0 && skippedDirtyCount === 0) {
			showAppToast({
				intent: "success",
				message: `${savedCount} file${savedCount === 1 ? "" : "s"} saved.`,
				timeout: 2500,
			});
		} else if (skippedDirtyCount > 0) {
			showAppToast({
				intent: "warning",
				message: `${skippedDirtyCount} dirty file${skippedDirtyCount === 1 ? "" : "s"} could not be saved.`,
				timeout: 5000,
			});
		}
	}, [dirtyTabs, saveTab, scopeKey]);

	const handleAutosaveFocusChange = useCallback(() => {
		if (autosaveMode !== "focus" || !activeTab || discardPrompt !== null) {
			return;
		}
		void saveTab(activeTab, "autosave");
	}, [activeTab, autosaveMode, discardPrompt, saveTab]);

	const handleDocumentVisibilityChange = useCallback(() => {
		if (typeof document !== "undefined" && document.visibilityState === "hidden") {
			handleAutosaveFocusChange();
		}
	}, [handleAutosaveFocusChange]);

	const handleSelectTab = useCallback(
		(path: string) => {
			if (path !== selectedPath) {
				handleAutosaveFocusChange();
			}
			onSelectPath(path);
		},
		[handleAutosaveFocusChange, onSelectPath, selectedPath],
	);

	useDebouncedEffect(
		() => {
			if (autosaveMode !== "delay" || dirtyTabs.length === 0 || discardPrompt !== null) {
				return;
			}
			void (async () => {
				for (const tab of dirtyTabs) {
					await saveTab(tab, "autosave");
				}
			})();
		},
		FILE_EDITOR_AUTOSAVE_DELAY_MS,
		[autosaveMode, dirtyTabs, discardPrompt, saveTab],
	);

	useWindowEvent("blur", autosaveMode === "focus" ? handleAutosaveFocusChange : null);
	useDocumentEvent("visibilitychange", autosaveMode === "focus" ? handleDocumentVisibilityChange : null);

	const reloadTab = useCallback(
		async (target: FileEditorTab) => {
			const live = currentTab(target);
			if (!live || isTabSaving(live)) return;
			// Invalidate queued saves of the discarded revision. Typing cancels this reload.
			const request = { ...live, revision: live.revision + 1, isReloading: true };
			setScopedTabs((currentTabs) => currentTabs.map((tab) => (tab === live ? request : tab)));
			try {
				const reloaded = await reloadFileContent(request.path);
				if (!currentTab(request)) return;
				if (!reloaded) {
					throw new Error("Failed to reload file.");
				}
				setScopedTabs((currentTabs) =>
					upsertLoadedFileEditorTab(currentTabs, request.path, reloaded, { force: true }),
				);
				showAppToast({ intent: "success", message: "File reloaded.", timeout: 2500 });
			} catch (error) {
				if (!currentTab(request)) return;
				const message = isFileEditorTabDirty(request)
					? `${toErrorMessage(error)} Draft kept. Autosave paused until you edit, save or reload.`
					: toErrorMessage(error);
				setScopedTabs((currentTabs) => updateFileEditorTabError(currentTabs, request, message));
				showAppToast({ intent: "danger", message, timeout: 7000 });
			}
		},
		[currentTab, isTabSaving, reloadFileContent, setScopedTabs],
	);

	const handleReloadActiveTab = useCallback(async () => {
		if (!activeTab) {
			return;
		}
		if (isTabSaving(activeTab)) {
			showAppToast({
				intent: "warning",
				message: "Wait for the file save to finish before reloading it.",
				timeout: 4000,
			});
			return;
		}
		if (isFileEditorTabDirty(activeTab)) {
			discardTargetsRef.current = [activeTab];
			setDiscardPrompt({ action: "reload", path: activeTab.path });
			return;
		}
		await reloadTab(activeTab);
	}, [activeTab, isTabSaving, reloadTab]);

	const handleCancelDiscardPrompt = useCallback(() => {
		discardTargetsRef.current = [];
		setDiscardPrompt(null);
	}, []);

	const handleConfirmDiscardPrompt = useCallback(async () => {
		const prompt = discardPrompt;
		if (!prompt) return;
		const targets = discardTargetsRef.current;
		handleCancelDiscardPrompt();
		if (prompt.action === "close_all") {
			closeAllTabs(targets);
			return;
		}
		const target = targets[0];
		if (!target || target.path !== prompt.path) return;
		if (prompt.action === "close") closeTab(target);
		else await reloadTab(target);
	}, [closeAllTabs, closeTab, discardPrompt, handleCancelDiscardPrompt, reloadTab]);

	return {
		tabs,
		activeTab,
		activePath: selectedPath,
		canEditActiveTab,
		isActiveTabDirty,
		hasDirtyTabs,
		discardPrompt,
		handleSelectTab,
		handleCloseTab,
		handleChangeActiveContent,
		handleSaveActiveTab,
		handleSaveAllTabs,
		handleCloseAllTabs,
		handleAutosaveFocusChange,
		handleReloadActiveTab,
		handleCancelDiscardPrompt,
		handleConfirmDiscardPrompt,
	};
}
