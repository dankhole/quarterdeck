import type { RuntimeFileContentResponse, RuntimeWorkdirEntryKind } from "@/runtime/types";

export const FILE_EDITOR_AUTOSAVE_DELAY_MS = 1500;
export const FILE_EDITOR_AUTOSAVE_MODES = ["off", "delay", "focus"] as const;

export type FileEditorAutosaveMode = (typeof FILE_EDITOR_AUTOSAVE_MODES)[number];

export interface FileEditorTab {
	/** Local to one open tab, never restored from durable recovery data. */
	readonly instanceId: string;
	readonly revision: number;
	readonly isReloading?: boolean;
	/** A failed discard-and-reload keeps the draft, not permission to write it automatically. */
	readonly autosaveSuspended?: boolean;
	path: string;
	value: string;
	savedValue: string;
	contentHash: string | null;
	language: string;
	binary: boolean;
	truncated: boolean;
	editable: boolean;
	editBlockedReason: string | null;
	size: number;
	isSaving: boolean;
	error: string | null;
	/** Recovered text is never submitted by either autosave policy. */
	recoveryRequiresSave?: boolean;
	recoveryId?: string;
}

export function normalizeFileEditorAutosaveMode(value: string | null | undefined): FileEditorAutosaveMode {
	return FILE_EDITOR_AUTOSAVE_MODES.includes(value as FileEditorAutosaveMode)
		? (value as FileEditorAutosaveMode)
		: "off";
}

export function matchesFileEditorRevision(tab: FileEditorTab | undefined, expected: FileEditorTab): boolean {
	return tab?.instanceId === expected.instanceId && tab.path === expected.path && tab.revision === expected.revision;
}

export function isFileEditorTabDirty(tab: FileEditorTab): boolean {
	return tab.value !== tab.savedValue;
}

export {
	clearCachedFileEditorTabs,
	getCachedFileEditorTabs,
	hasDirtyCachedFileEditorTabs,
	setCachedFileEditorTabs,
} from "./file-editor-cache";

export function isFileEditorTabEditable(tab: FileEditorTab, readOnly: boolean): boolean {
	return !readOnly && tab.editable && !tab.binary && !tab.truncated && tab.contentHash !== null;
}

export function createFileEditorTab(
	path: string,
	content: RuntimeFileContentResponse,
	existing?: FileEditorTab,
): FileEditorTab {
	const editable = content.editable ?? (!content.binary && !content.truncated && content.contentHash !== undefined);
	return {
		instanceId: existing?.instanceId ?? crypto.randomUUID(),
		revision: existing ? existing.revision + 1 : 0,
		path,
		value: content.content,
		savedValue: content.content,
		contentHash: content.contentHash ?? null,
		language: content.language,
		binary: content.binary,
		truncated: content.truncated,
		editable,
		editBlockedReason: content.editBlockedReason ?? null,
		size: content.size,
		isSaving: false,
		error: null,
		recoveryRequiresSave: false,
	};
}

export function upsertLoadedFileEditorTab(
	tabs: readonly FileEditorTab[],
	path: string,
	content: RuntimeFileContentResponse,
	options: { force?: boolean } = {},
): FileEditorTab[] {
	const index = tabs.findIndex((tab) => tab.path === path);
	if (index < 0) {
		return [...tabs, createFileEditorTab(path, content)];
	}
	const existing = tabs[index]!;
	// An undo can make the draft appear clean while a write of different text is in flight.
	if (existing.isSaving || (!options.force && existing.isReloading)) return [...tabs];
	const next = [...tabs];
	if (!options.force && isFileEditorTabDirty(existing)) {
		// Classification, size and baseline describe the draft, not the new bytes on disk.
		// Keep it visible and eligible for recovery even if the disk file is now binary.
		const editable = !content.binary && !content.truncated && (content.editable ?? content.contentHash !== undefined);
		next[index] = {
			...existing,
			editable,
			editBlockedReason: editable
				? null
				: `Draft kept. Saving is blocked. ${content.editBlockedReason ?? "The file on disk is not editable."}`,
		};
	} else {
		next[index] = createFileEditorTab(path, content, existing);
	}
	return next;
}

export function updateFileEditorTabValue(
	tabs: readonly FileEditorTab[],
	target: FileEditorTab,
	value: string,
): FileEditorTab[] {
	return tabs.map((tab) =>
		tab.instanceId === target.instanceId && tab.path === target.path && tab.value !== value
			? { ...tab, value, revision: tab.revision + 1, isReloading: false, autosaveSuspended: false, error: null }
			: tab,
	);
}

export function markFileEditorTabSaving(tabs: readonly FileEditorTab[], target: FileEditorTab): FileEditorTab[] {
	return tabs.map((tab) => (matchesFileEditorRevision(tab, target) ? { ...tab, isSaving: true } : tab));
}

export function updateFileEditorTabError(
	tabs: readonly FileEditorTab[],
	request: FileEditorTab,
	error: string,
): FileEditorTab[] {
	return tabs.map((tab) => {
		if (tab.instanceId !== request.instanceId) return tab;
		if (matchesFileEditorRevision(tab, request)) {
			return {
				...tab,
				error,
				isSaving: false,
				isReloading: false,
				autosaveSuspended: tab.autosaveSuspended || (request.isReloading && isFileEditorTabDirty(tab)),
			};
		}
		return tab.isSaving ? { ...tab, isSaving: false } : tab;
	});
}

function applySavedContentToFileEditorTab(
	tab: FileEditorTab,
	content: RuntimeFileContentResponse,
	submitted: FileEditorTab,
): FileEditorTab {
	const savedValue = content.content;
	return {
		...tab,
		revision: tab.revision + 1,
		value: matchesFileEditorRevision(tab, submitted) ? savedValue : tab.value,
		autosaveSuspended: false,
		savedValue,
		recoveryRequiresSave: false,
		contentHash: content.contentHash ?? null,
		language: content.language,
		binary: content.binary,
		truncated: content.truncated,
		editable: content.editable ?? (!content.binary && !content.truncated && content.contentHash !== undefined),
		editBlockedReason: content.editBlockedReason ?? null,
		size: content.size,
		isSaving: false,
		error: null,
	};
}

export function markFileEditorTabSaved(
	tabs: readonly FileEditorTab[],
	submitted: FileEditorTab,
	content: RuntimeFileContentResponse,
): FileEditorTab[] {
	return tabs.map((tab) => {
		if (tab.instanceId !== submitted.instanceId) return tab;
		if (tab.path !== submitted.path) return { ...tab, isSaving: false };
		return applySavedContentToFileEditorTab(tab, content, submitted);
	});
}

export function closeFileEditorTab(
	tabs: readonly FileEditorTab[],
	target: FileEditorTab,
	activePath: string | null,
): { tabs: FileEditorTab[]; nextActivePath: string | null } {
	const index = tabs.findIndex((tab) => matchesFileEditorRevision(tab, target));
	if (index < 0) {
		return { tabs: [...tabs], nextActivePath: activePath };
	}
	const nextTabs = tabs.filter((_, position) => position !== index);
	if (activePath !== target.path) {
		return { tabs: nextTabs, nextActivePath: activePath };
	}
	return {
		tabs: nextTabs,
		nextActivePath: nextTabs[Math.min(index, nextTabs.length - 1)]?.path ?? null,
	};
}

export function pathMatchesFileEditorEntry(path: string, entryPath: string, kind: RuntimeWorkdirEntryKind): boolean {
	return path === entryPath || (kind === "directory" && path.startsWith(`${entryPath}/`));
}

function isProtectedEntryTab(tab: FileEditorTab): boolean {
	return tab.isSaving || isFileEditorTabDirty(tab);
}

export function hasProtectedFileEditorEntryPath(
	tabs: readonly FileEditorTab[],
	path: string,
	kind: RuntimeWorkdirEntryKind,
): boolean {
	// The rename dialog accepts relative paths. Compare the same segments as the runtime,
	// without changing the request or replacing its filesystem validation.
	const parts: string[] = [];
	for (const part of path.replaceAll("\\", "/").split("/")) {
		if (part === "..") parts.pop();
		else if (part && part !== ".") parts.push(part);
	}
	const entry = parts.join("/");
	return tabs.some((tab) => pathMatchesFileEditorEntry(tab.path, entry, kind) && isProtectedEntryTab(tab));
}

export function renameFileEditorEntryPath(
	tabs: readonly FileEditorTab[],
	path: string,
	nextPath: string,
	kind: RuntimeWorkdirEntryKind,
	observed: readonly FileEditorTab[] = tabs,
): FileEditorTab[] {
	if (path === nextPath) return [...tabs];
	const sourceIds = new Set(
		observed.filter((tab) => pathMatchesFileEditorEntry(tab.path, path, kind)).map((tab) => tab.instanceId),
	);
	const destinations = new Map(tabs.map((tab) => [tab.path, tab]));
	const replaced = new Set<FileEditorTab>();
	const result: FileEditorTab[] = [];
	for (const tab of tabs) {
		if (!sourceIds.has(tab.instanceId) || !pathMatchesFileEditorEntry(tab.path, path, kind)) {
			result.push(tab);
			continue;
		}
		const renamedPath = nextPath + tab.path.slice(path.length);
		const destination = destinations.get(renamedPath);
		// A destination may have opened or acquired edits during the RPC. Never replace
		// those edits, even if this means keeping a second draft at its original path.
		if (destination && isProtectedEntryTab(destination)) {
			if (isProtectedEntryTab(tab)) result.push(tab);
			continue;
		}
		if (destination) replaced.add(destination);
		result.push({ ...tab, revision: tab.revision + 1, isReloading: false, path: renamedPath });
	}
	return result.filter((tab) => !replaced.has(tab));
}

export function deleteFileEditorEntryPath(
	tabs: readonly FileEditorTab[],
	path: string,
	kind: RuntimeWorkdirEntryKind,
	observed: readonly FileEditorTab[] = tabs,
): FileEditorTab[] {
	return tabs.filter(
		(tab) => !pathMatchesFileEditorEntry(tab.path, path, kind) || isProtectedEntryTab(tab) || !observed.includes(tab),
	);
}
