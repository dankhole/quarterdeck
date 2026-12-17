import type { RuntimeProjectShortcut } from "../core";

export const PROJECT_SHORTCUT_LABEL_MAX_LENGTH = 30;

export function normalizeProjectShortcutLabel(label: string): string {
	return label.trim().toLowerCase();
}

export function getProjectShortcutLabelError(label: string, otherLabels: readonly string[]): string | null {
	const trimmed = label.trim();
	if (!trimmed) return "Enter a button label.";
	if (trimmed.length > PROJECT_SHORTCUT_LABEL_MAX_LENGTH) {
		return `Use ${PROJECT_SHORTCUT_LABEL_MAX_LENGTH} characters or fewer.`;
	}
	const normalized = normalizeProjectShortcutLabel(trimmed);
	if (otherLabels.some((other) => normalizeProjectShortcutLabel(other) === normalized)) {
		return "Choose a label not already used by a Run or Test command in this project.";
	}
	return null;
}

/** An unchanged legacy label may remain while other commands or settings are edited. */
export function getChangedProjectShortcutLabelError(
	shortcuts: readonly RuntimeProjectShortcut[],
	previous: readonly RuntimeProjectShortcut[],
): string | null {
	const savedLabelsById = new Map(previous.flatMap(({ id, label }) => (id ? [[id, label.trim()]] : [])));
	for (const [index, shortcut] of shortcuts.entries()) {
		if (shortcut.id && savedLabelsById.get(shortcut.id) === shortcut.label.trim()) continue;
		const error = getProjectShortcutLabelError(
			shortcut.label,
			shortcuts.filter((_, otherIndex) => otherIndex !== index).map(({ label }) => label),
		);
		if (error) return `Command shortcut ${index + 1}: ${error}`;
	}
	return null;
}

export function areRuntimeProjectShortcutsEqual(
	left: RuntimeProjectShortcut[],
	right: RuntimeProjectShortcut[],
): boolean {
	if (left.length !== right.length) {
		return false;
	}
	for (let index = 0; index < left.length; index += 1) {
		const leftItem = left[index];
		const rightItem = right[index];
		if (!leftItem || !rightItem) {
			return false;
		}
		if (
			leftItem.id !== rightItem.id ||
			leftItem.label !== rightItem.label ||
			leftItem.command !== rightItem.command ||
			(leftItem.icon ?? "") !== (rightItem.icon ?? "") ||
			leftItem.kind !== rightItem.kind ||
			leftItem.preview?.port !== rightItem.preview?.port ||
			leftItem.preview?.path !== rightItem.preview?.path ||
			leftItem.preview?.taskPort !== rightItem.preview?.taskPort
		) {
			return false;
		}
	}
	return true;
}
