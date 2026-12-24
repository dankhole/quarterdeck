import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	MAX_INBOX_SEEN_REVIEWS,
	MAX_UI_PREFERENCES_BYTES,
	type RuntimeUiPreferences,
	type RuntimeUiPreferencesPatch,
	runtimeUiPreferencesPatchSchema,
	runtimeUiPreferencesSchema,
} from "../core/api/ui-preferences.js";
import { getRuntimeHomePath } from "../core/runtime-state-home.js";
import { isNodeError, lockedFileSystem } from "../fs/index.js";

export function getRuntimeUiPreferencesPath(): string {
	return join(getRuntimeHomePath(), "ui-preferences.json");
}

function mergeInboxSeenReviews(
	previous: RuntimeUiPreferences["inboxSeenReviews"],
	patch: RuntimeUiPreferencesPatch,
): RuntimeUiPreferences["inboxSeenReviews"] {
	if (patch.inboxSeenReviews === undefined) return previous;
	const marks = new Map(Object.entries(previous ?? {}));
	for (const [key, mark] of Object.entries(patch.inboxSeenReviews)) {
		const existing = marks.get(key);
		if (patch.mode === "seed" && existing) continue;
		if (mark === null) marks.delete(key);
		else if (!existing || mark.seenAt >= existing.seenAt) marks.set(key, mark);
	}
	return marks.size === 0 && previous === undefined ? undefined : Object.fromEntries(marks);
}

/** Make room for the full document by dropping only Inbox marks. */
function evictOverflowingInboxSeenReviews(preferences: RuntimeUiPreferences): void {
	if (!preferences.inboxSeenReviews) return;
	const marks = { ...preferences.inboxSeenReviews };
	const entries = Object.entries(marks);
	let count = entries.length;
	let bytes = Buffer.byteLength(JSON.stringify(preferences));
	if (count <= MAX_INBOX_SEEN_REVIEWS && bytes <= MAX_UI_PREFERENCES_BYTES) return;

	entries.sort(([, left], [, right]) => left.seenAt - right.seenAt);
	for (const [key, mark] of entries) {
		// Same encoded bytes as the persisted entry, excluding braces and including its separator.
		bytes -= Buffer.byteLength(JSON.stringify({ [key]: mark })) - 2 + (count > 1 ? 1 : 0);
		delete marks[key];
		count -= 1;
		if (count <= MAX_INBOX_SEEN_REVIEWS && bytes <= MAX_UI_PREFERENCES_BYTES) break;
	}
	if (count === 0) delete preferences.inboxSeenReviews;
	else preferences.inboxSeenReviews = marks;
}

/** Disk is authoritative; every patch reads and merges under the same file lock. */
export class UiPreferencesStore {
	constructor(private readonly path = getRuntimeUiPreferencesPath()) {}

	async read(): Promise<RuntimeUiPreferences> {
		let raw: string;
		try {
			if ((await stat(this.path)).size > MAX_UI_PREFERENCES_BYTES)
				throw new Error("Shared UI preferences exceed the storage limit.");
			raw = await readFile(this.path, "utf8");
		} catch (error) {
			if (isNodeError(error, "ENOENT")) return { revision: 0, values: {}, collapsedProjectGroups: {} };
			throw error;
		}
		// Invalid persisted state must not be mistaken for a fresh profile.
		return runtimeUiPreferencesSchema.parse(JSON.parse(raw));
	}

	async patch(input: RuntimeUiPreferencesPatch): Promise<RuntimeUiPreferences> {
		const patch = runtimeUiPreferencesPatchSchema.parse(input);
		return await lockedFileSystem.withLock({ path: this.path }, async () => {
			const previous = await this.read();
			const values = { ...previous.values };
			const collapsedProjectGroups = { ...previous.collapsedProjectGroups };
			let gitViews = previous.gitViews;
			for (const [key, value] of Object.entries(patch.values)) {
				if (patch.mode === "seed" && Object.hasOwn(values, key)) continue;
				Object.assign(values, { [key]: value });
			}
			for (const [scope, ids] of Object.entries(patch.collapsedProjectGroups ?? {})) {
				if (patch.mode === "seed" && Object.hasOwn(collapsedProjectGroups, scope)) continue;
				collapsedProjectGroups[scope] = ids;
			}
			for (const [scope, update] of Object.entries(patch.gitViews ?? {})) {
				const preference = { ...(gitViews && Object.hasOwn(gitViews, scope) ? gitViews[scope] : {}) };
				for (const [field, value] of Object.entries(update)) {
					if (value === undefined || (patch.mode === "seed" && Object.hasOwn(preference, field))) continue;
					Object.assign(preference, { [field]: value });
				}
				if (Object.keys(preference).length) gitViews = { ...gitViews, [scope]: preference };
			}
			const shortcutIds = new Map(Object.entries(previous.projectShortcutIds ?? {}));
			for (const [projectId, id] of Object.entries(patch.projectShortcutIds ?? {})) {
				if (patch.mode !== "seed" || !shortcutIds.has(projectId)) shortcutIds.set(projectId, id);
			}
			const projectShortcutIds = shortcutIds.size ? Object.fromEntries(shortcutIds) : previous.projectShortcutIds;
			const inboxSeenReviews = mergeInboxSeenReviews(previous.inboxSeenReviews, patch);
			const next: RuntimeUiPreferences = {
				revision: previous.revision,
				values,
				collapsedProjectGroups,
				...(gitViews === undefined ? {} : { gitViews }),
				...(projectShortcutIds === undefined ? {} : { projectShortcutIds }),
				...(inboxSeenReviews === undefined ? {} : { inboxSeenReviews }),
			};
			const previousJson = JSON.stringify(previous);
			if (JSON.stringify(next) === previousJson) return previous;
			evictOverflowingInboxSeenReviews(next);
			if (JSON.stringify(next) === previousJson) return previous;

			next.revision += 1;
			// A wider revision number can itself push an otherwise exact fit over the byte limit.
			if (String(next.revision).length > String(previous.revision).length) {
				evictOverflowingInboxSeenReviews(next);
				if (JSON.stringify({ ...next, revision: previous.revision }) === previousJson) return previous;
			}
			const validated = runtimeUiPreferencesSchema.parse(next);
			await lockedFileSystem.writeTextFileAtomic(this.path, JSON.stringify(validated), { lock: null });
			return validated;
		});
	}
}
