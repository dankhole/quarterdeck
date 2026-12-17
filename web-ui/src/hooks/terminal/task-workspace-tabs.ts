import { getTaskWorkspaceCommandDigestInput } from "@runtime-contract";
import { normalizeProjectShortcutLabel } from "@runtime-shortcuts";
import { z } from "zod";
import type { RuntimeProjectShortcut, RuntimeTaskSessionSummary } from "@/runtime/types";
import {
	getOptionalLocalStorage,
	subscribePreferenceStorage,
	writeLocalStorageItem,
} from "@/storage/local-storage-store";

const STORAGE_KEY = "quarterdeck.task-workspace-shell-tabs.v1";
const MAX_SAVED_TASKS = 256;
export const MAX_TASK_SHELL_TABS = 8;
export const MAX_TASK_SHELL_NAME_LENGTH = 60;
export const AGENT_TAB = "agent";
export const LEGACY_SHELL_TAB = "shell";

const shellDefinitionSchema = z.object({
	id: z.string().uuid(),
	name: z.string().trim().min(1).max(MAX_TASK_SHELL_NAME_LENGTH),
});
const savedTaskSchema = z.object({
	scope: z.string().min(1).max(1024),
	tabs: z.array(shellDefinitionSchema).max(MAX_TASK_SHELL_TABS),
});

export type TaskShellDefinition = z.infer<typeof shellDefinitionSchema>;
export type TaskWorkspaceTabKind = "shell" | "command";
export type WorkspaceTerminalPending = "starting" | "stopping";

export interface TaskWorkspaceTab {
	id: string;
	terminalId: string;
	kind: TaskWorkspaceTabKind;
	label: string;
	shortcut?: RuntimeProjectShortcut;
	orphaned?: boolean;
	summary: RuntimeTaskSessionSummary | null;
	pending: WorkspaceTerminalPending | null;
	error: string | null;
}

export interface TaskWorkspaceCommand {
	id: string;
	label: string;
	kind: "run" | "test";
	commandPreview?: string;
}

export function getTaskWorkspaceCommands(shortcuts: readonly RuntimeProjectShortcut[]): TaskWorkspaceCommand[] {
	const counts = new Map<string, number>();
	const commands = shortcuts.flatMap(({ id, label, kind = "run", command }) => {
		if (!id) return [];
		const key = `${kind}:${normalizeProjectShortcutLabel(label)}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
		return [{ id, label, kind, command, key }];
	});
	return commands.map(({ id, label, kind, command, key }) => ({
		id,
		label,
		kind,
		...((counts.get(key) ?? 0) > 1 ? { commandPreview: command } : {}),
	}));
}

export async function getTaskWorkspaceCommandDigest(shortcut: RuntimeProjectShortcut): Promise<string> {
	const input = new TextEncoder().encode(getTaskWorkspaceCommandDigestInput(shortcut));
	const bytes = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", input));
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function taskWorkspaceScopeKey(projectId: string, taskId: string, taskCreatedAt: number): string {
	return JSON.stringify([projectId, taskId, taskCreatedAt]);
}

export function taskWorkspaceTabKey(kind: TaskWorkspaceTabKind, id: string): string {
	return `${kind}:${id}`;
}

export function getTaskShellTabsSnapshot(): string | null {
	try {
		return getOptionalLocalStorage()?.getItem(STORAGE_KEY) ?? null;
	} catch {
		return null;
	}
}

export function subscribeTaskShellTabs(listener: () => void): () => void {
	const unsubscribe = subscribePreferenceStorage(listener);
	const onStorage = (event: StorageEvent) => {
		if (event.key === STORAGE_KEY || event.key === null) listener();
	};
	window.addEventListener("storage", onStorage);
	return () => {
		unsubscribe();
		window.removeEventListener("storage", onStorage);
	};
}

function parseTaskShellTabs(snapshot: string | null): z.infer<typeof savedTaskSchema>[] {
	if (snapshot === null) return [];
	try {
		const records: unknown = JSON.parse(snapshot);
		if (!Array.isArray(records)) return [];
		return records.slice(0, MAX_SAVED_TASKS).flatMap((record) => {
			const validated = savedTaskSchema.safeParse(record);
			return validated.success ? [validated.data] : [];
		});
	} catch {
		return [];
	}
}

export function readTaskShellTabs(snapshot: string | null, scope: string): TaskShellDefinition[] {
	return parseTaskShellTabs(snapshot).find((entry) => entry.scope === scope)?.tabs ?? [];
}

/** Save definitions only. PIDs, command text, launch identities and output stay with the runtime. */
export function editTaskShellTabs(scope: string, edit: (tabs: TaskShellDefinition[]) => TaskShellDefinition[]): void {
	const snapshot = getTaskShellTabsSnapshot();
	const records = parseTaskShellTabs(snapshot);
	const tabs = edit(records.find((entry) => entry.scope === scope)?.tabs ?? []);
	const remaining = records.filter((entry) => entry.scope !== scope);
	if (tabs.length > 0) remaining.unshift(savedTaskSchema.parse({ scope, tabs }));
	const next = JSON.stringify(remaining.slice(0, MAX_SAVED_TASKS));
	writeLocalStorageItem(STORAGE_KEY, next);
	if (getTaskShellTabsSnapshot() !== next) throw new Error("Could not save shell tabs to this desktop profile.");
}

export function validateTaskShellName(name: string, tabs: TaskShellDefinition[], exceptId?: string): string {
	const trimmed = name.trim();
	if (!trimmed) throw new Error("Enter a shell name.");
	if (trimmed.length > MAX_TASK_SHELL_NAME_LENGTH) {
		throw new Error(`Use ${MAX_TASK_SHELL_NAME_LENGTH} characters or fewer.`);
	}
	const comparable = trimmed.toLowerCase();
	if (comparable === "shell" || tabs.some((tab) => tab.id !== exceptId && tab.name.toLowerCase() === comparable)) {
		throw new Error("A shell already uses that name.");
	}
	return trimmed;
}
