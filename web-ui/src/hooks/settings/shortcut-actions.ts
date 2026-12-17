import { getProjectShortcutLabelError, normalizeProjectShortcutLabel } from "@runtime-shortcuts";
import type { RuntimeProjectShortcut } from "@/runtime/types";

export const PROJECT_SHORTCUT_LABEL_GUIDANCE =
	"Aim for 12–20 characters (30 max). Labels must be unique in this project.";

export type ProjectShortcutTarget = { id: string };

export type ProjectShortcutSelection =
	| { kind: "natural" }
	| { kind: "saved"; id: string }
	| { kind: "legacy"; label: string };

export function getProjectShortcutSelection(
	savedId: string | null,
	legacyLabel: string | null | undefined,
): ProjectShortcutSelection {
	if (savedId) return { kind: "saved", id: savedId };
	if (legacyLabel?.trim()) return { kind: "legacy", label: legacyLabel };
	return { kind: "natural" };
}

export function resolveProjectShortcutSelection(
	shortcuts: readonly RuntimeProjectShortcut[],
	selection: ProjectShortcutSelection,
): { selected: RuntimeProjectShortcut | undefined; hint: RuntimeProjectShortcut | undefined } {
	if (selection.kind === "saved") {
		return { selected: resolveProjectShortcutTarget(shortcuts, { id: selection.id }), hint: undefined };
	}
	if (selection.kind === "legacy") {
		// The old preference was global, so even an exact name does not establish project ownership.
		const matches = findProjectShortcutsByLabel(shortcuts, selection.label);
		return { selected: undefined, hint: matches.length === 1 ? matches[0] : undefined };
	}
	return { selected: shortcuts[0], hint: undefined };
}

export function findProjectShortcutsByLabel(
	shortcuts: readonly RuntimeProjectShortcut[],
	label: string,
): RuntimeProjectShortcut[] {
	const normalized = normalizeProjectShortcutLabel(label);
	return shortcuts.filter((shortcut) => normalizeProjectShortcutLabel(shortcut.label) === normalized);
}

export function resolveProjectShortcutTarget(
	shortcuts: readonly RuntimeProjectShortcut[],
	target: ProjectShortcutTarget,
): RuntimeProjectShortcut | undefined {
	const matches = shortcuts.filter((shortcut) => shortcut.id === target.id);
	return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Find the next available shortcut label that doesn't collide with
 * existing labels. Appends a numeric suffix if needed.
 */
export function getNextShortcutLabel(baseLabel: string, existingLabels: string[]): string {
	const normalizedTaken = new Set(
		existingLabels.map(normalizeProjectShortcutLabel).filter((label) => label.length > 0),
	);
	const normalizedBase = normalizeProjectShortcutLabel(baseLabel);
	if (!normalizedTaken.has(normalizedBase)) {
		return baseLabel;
	}
	let suffix = 2;
	while (normalizedTaken.has(`${normalizedBase} ${suffix}`)) {
		suffix += 1;
	}
	return `${baseLabel} ${suffix}`;
}

/**
 * Validate and normalize a shortcut for creation.
 * Returns the validated shortcut or an error message.
 */
export function validateNewShortcut(
	command: string,
	label: string,
	existingLabels: string[],
): { ok: true; label: string; command: string } | { ok: false; message: string } {
	const normalizedCommand = command.trim();
	if (normalizedCommand.length === 0) {
		return { ok: false, message: "Command is required." };
	}
	const labelError = getProjectShortcutLabelError(label, existingLabels);
	if (labelError) return { ok: false, message: labelError };
	return { ok: true, label: label.trim(), command: normalizedCommand };
}
