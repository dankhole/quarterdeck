import { readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { UiPreferencesStore } from "../../src/config/ui-preferences-store.js";
import {
	MAX_INBOX_SEEN_REVIEWS,
	MAX_UI_PREFERENCES_BYTES,
	runtimeUiPreferencesPatchSchema,
} from "../../src/core/api/ui-preferences.js";
import { createTempDir } from "../utilities/temp-dir.js";

function inboxKey(project: string, task: string): string {
	return JSON.stringify([project, task]);
}

function reviewMark(seenAt: number, marker = `turn:${seenAt}`) {
	return { taskCreatedAt: 1, marker, seenAt };
}

describe("shared UI preference persistence", () => {
	it("persists each Activity section independently across restarts", async () => {
		const temp = createTempDir();
		try {
			const path = join(temp.path, "ui-preferences.json");
			const store = new UiPreferencesStore(path);
			await store.patch({ mode: "patch", values: { "quarterdeck.activity-in-progress-expanded": false } });
			await store.patch({ mode: "patch", values: { "quarterdeck.activity-review-expanded": true } });
			expect((await new UiPreferencesStore(path).read()).values).toEqual({
				"quarterdeck.activity-in-progress-expanded": false,
				"quarterdeck.activity-review-expanded": true,
			});
		} finally {
			await temp.cleanupAsync();
		}
	});

	it("can read a near-limit accepted file after saving it", async () => {
		const temp = createTempDir();
		try {
			const path = join(temp.path, "ui-preferences.json");
			const store = new UiPreferencesStore(path);
			const ids = Array.from(
				{ length: 1_000 },
				(_, index) => `group-${String(index).padStart(4, "0")}-${"a".repeat(48)}`,
			);
			const saved = await store.patch({ mode: "patch", values: {}, collapsedProjectGroups: { "org-1": ids } });
			expect(Buffer.byteLength(await readFile(path, "utf8"))).toBeLessThanOrEqual(64 * 1_024);
			expect(await new UiPreferencesStore(path).read()).toEqual(saved);
		} finally {
			await temp.cleanupAsync();
		}
	});

	it("merges two concurrent clients and preserves seed precedence and reset tombstones after restart", async () => {
		const temp = createTempDir();
		try {
			const path = join(temp.path, "ui-preferences.json");
			const browser = new UiPreferencesStore(path);
			const desktop = new UiPreferencesStore(path);
			expect(await browser.read()).toEqual({ revision: 0, values: {}, collapsedProjectGroups: {} });
			await Promise.all([
				browser.patch({ mode: "patch", values: { "quarterdeck.file-browser-word-wrap": false } }),
				desktop.patch({ mode: "patch", values: { "quarterdeck.git-history-refs-panel-width": 320 } }),
			]);
			await desktop.patch({
				mode: "seed",
				values: {
					"quarterdeck.file-browser-word-wrap": true,
					"quarterdeck.onboarding.tips.dismissed": true,
				},
			});
			await browser.patch({ mode: "patch", values: { "quarterdeck.git-history-refs-panel-width": null } });
			const restarted = new UiPreferencesStore(path);
			const saved = await restarted.patch({
				mode: "seed",
				values: { "quarterdeck.git-history-refs-panel-width": 500 },
			});
			expect(saved).toEqual({
				revision: 4,
				values: {
					"quarterdeck.file-browser-word-wrap": false,
					"quarterdeck.git-history-refs-panel-width": null,
					"quarterdeck.onboarding.tips.dismissed": true,
				},
				collapsedProjectGroups: {},
			});
		} finally {
			await temp.cleanupAsync();
		}
	});

	it("merges project command IDs without clobbering other projects and keeps them after reopening", async () => {
		const temp = createTempDir();
		try {
			const path = join(temp.path, "ui-preferences.json");
			const desktop = new UiPreferencesStore(path);
			await Promise.all([
				desktop.patch({ mode: "patch", values: {}, projectShortcutIds: { first: "ship-1" } }),
				new UiPreferencesStore(path).patch({ mode: "patch", values: {}, projectShortcutIds: { second: "ship-2" } }),
			]);
			const reopened = new UiPreferencesStore(path);
			await reopened.patch({ mode: "seed", values: {}, projectShortcutIds: { first: "stale", third: "ship-3" } });
			expect((await reopened.read()).projectShortcutIds).toEqual({
				first: "ship-1",
				second: "ship-2",
				third: "ship-3",
			});
			await expect(
				reopened.patch({ mode: "patch", values: {}, projectShortcutIds: { first: "npm run deploy" } }),
			).rejects.toThrow();
		} finally {
			await temp.cleanupAsync();
		}
	});

	it("merges Git view fields and scopes across concurrent clients and a fresh disk store", async () => {
		const temp = createTempDir();
		try {
			const path = join(temp.path, "ui-preferences.json");
			const legacy = {
				revision: 7,
				values: { "quarterdeck.file-browser-word-wrap": false },
				collapsedProjectGroups: { "org-1": ["group-a"] },
			};
			await writeFile(path, JSON.stringify(legacy));
			const browser = new UiPreferencesStore(path);
			const desktop = new UiPreferencesStore(path);
			expect(await browser.read()).toEqual(legacy);
			await Promise.all([
				browser.patch({ mode: "patch", values: {}, gitViews: { "project/task-a": { activeTab: "compare" } } }),
				desktop.patch({
					mode: "patch",
					values: {},
					gitViews: { "project/task-a": { collapsedDirectories: ["src", "docs/guides"] } },
				}),
				desktop.patch({ mode: "patch", values: {}, gitViews: { "project/task-b": { activeTab: "uncommitted" } } }),
			]);
			const saved = await new UiPreferencesStore(path).read();
			expect(saved).toEqual({
				...legacy,
				revision: 10,
				gitViews: {
					"project/task-a": { activeTab: "compare", collapsedDirectories: ["src", "docs/guides"] },
					"project/task-b": { activeTab: "uncommitted" },
				},
			});
			await browser.patch({
				mode: "seed",
				values: {},
				gitViews: {
					"project/task-a": { activeTab: "uncommitted", collapsedDirectories: [] },
					"project/task-b": { activeTab: "compare", collapsedDirectories: ["test"] },
				},
			});
			expect((await desktop.read()).gitViews).toEqual({
				...saved.gitViews,
				"project/task-b": { activeTab: "uncommitted", collapsedDirectories: ["test"] },
			});
			await desktop.patch({
				mode: "patch",
				values: {},
				gitViews: { "project/task-a": { activeTab: "uncommitted", collapsedDirectories: [] } },
			});
			const beforeSeed = await browser.read();
			expect(
				await browser.patch({
					mode: "seed",
					values: {},
					gitViews: { "project/task-a": { activeTab: "compare", collapsedDirectories: ["src"] } },
				}),
			).toEqual(beforeSeed);
			expect((await new UiPreferencesStore(path).read()).gitViews?.["project/task-a"]).toEqual({
				activeTab: "uncommitted",
				collapsedDirectories: [],
			});
		} finally {
			await temp.cleanupAsync();
		}
	});

	it("bounds Git view scopes, paths, counts, and total encoded preference bytes", async () => {
		const invalidViews = [
			{ "": {} },
			{ ["s".repeat(1_025)]: {} },
			{ scope: { activeTab: "history" } },
			{ scope: { collapsedDirectories: [""] } },
			{ scope: { collapsedDirectories: ["p".repeat(4_097)] } },
			{ scope: { collapsedDirectories: Array.from({ length: 513 }, () => "src") } },
			Object.fromEntries(Array.from({ length: 257 }, (_, index) => [`scope-${index}`, {}])),
			{ scope: { collapsedDirectories: Array.from({ length: 20 }, () => "é".repeat(2_000)) } },
		];
		for (const gitViews of invalidViews) {
			expect(runtimeUiPreferencesPatchSchema.safeParse({ mode: "patch", values: {}, gitViews }).success).toBe(false);
		}
		const temp = createTempDir();
		try {
			const path = join(temp.path, "ui-preferences.json");
			const store = new UiPreferencesStore(path);
			const collapsedDirectories = Array.from({ length: 24 }, (_, index) => `${index}/${"p".repeat(2_000)}`);
			const saved = await store.patch({ mode: "patch", values: {}, gitViews: { first: { collapsedDirectories } } });
			await expect(
				store.patch({ mode: "patch", values: {}, gitViews: { second: { collapsedDirectories } } }),
			).rejects.toThrow("storage limit");
			expect(await new UiPreferencesStore(path).read()).toEqual(saved);
		} finally {
			await temp.cleanupAsync();
		}
	});

	it("merges concurrent Inbox Seen marks by project/task, honors seed precedence, and deletes with null", async () => {
		const temp = createTempDir();
		try {
			const path = join(temp.path, "ui-preferences.json");
			const browser = new UiPreferencesStore(path);
			const desktop = new UiPreferencesStore(path);
			const a = inboxKey("a", "task-1");
			const b = inboxKey("b", "task-1");
			const c = inboxKey("a", "task-2");
			const markA = reviewMark(10);
			const markB = reviewMark(20);
			const markC = reviewMark(30);
			await Promise.all([
				browser.patch({ mode: "patch", values: {}, inboxSeenReviews: { [a]: markA } }),
				desktop.patch({ mode: "patch", values: {}, inboxSeenReviews: { [b]: markB } }),
			]);
			expect(
				await desktop.patch({
					mode: "seed",
					values: {},
					inboxSeenReviews: { [a]: reviewMark(40), [b]: null, [c]: markC },
				}),
			).toMatchObject({ revision: 3, inboxSeenReviews: { [a]: markA, [b]: markB, [c]: markC } });

			const newerMark = { ...reviewMark(50), taskCreatedAt: 2 };
			await browser.patch({ mode: "patch", values: {}, inboxSeenReviews: { [a]: newerMark, [b]: null } });
			const restarted = new UiPreferencesStore(path);
			const saved = await restarted.read();
			expect(saved.revision).toBe(4);
			expect(saved.inboxSeenReviews).toEqual({ [a]: newerMark, [c]: markC });
			const lastModified = new Date(Date.now() - 60_000);
			await utimes(path, lastModified, lastModified);
			const modifiedBeforeNoop = (await stat(path)).mtimeMs;
			expect(
				await restarted.patch({
					mode: "patch",
					values: {},
					// Delayed delivery from another window must not turn an older review into the current mark.
					inboxSeenReviews: { [a]: markA, [b]: null },
				}),
			).toEqual(saved);
			expect((await stat(path)).mtimeMs).toBe(modifiedBeforeNoop);
		} finally {
			await temp.cleanupAsync();
		}
	});

	it("evicts the oldest Seen timestamps after merge and does not advance revision for an evicted insert", async () => {
		const temp = createTempDir();
		try {
			const store = new UiPreferencesStore(join(temp.path, "ui-preferences.json"));
			const taskKey = (age: number) => inboxKey("project", `task-${age}`);
			const initialMarks = Object.fromEntries(
				Array.from({ length: MAX_INBOX_SEEN_REVIEWS }, (_, index) => {
					const seenAt = MAX_INBOX_SEEN_REVIEWS - index;
					return [taskKey(seenAt), reviewMark(seenAt)];
				}),
			);
			await store.patch({ mode: "patch", values: {}, inboxSeenReviews: initialMarks });
			const a = MAX_INBOX_SEEN_REVIEWS + 1;
			const b = MAX_INBOX_SEEN_REVIEWS + 2;
			const saved = await store.patch({
				mode: "patch",
				values: {},
				inboxSeenReviews: { [taskKey(a)]: reviewMark(a), [taskKey(b)]: reviewMark(b) },
			});
			expect(saved.revision).toBe(2);
			expect(saved.inboxSeenReviews).toEqual(
				Object.fromEntries(
					Array.from({ length: MAX_INBOX_SEEN_REVIEWS }, (_, index) => [
						taskKey(index + 3),
						reviewMark(index + 3),
					]),
				),
			);
			expect(
				await store.patch({
					mode: "patch",
					values: {},
					inboxSeenReviews: { [taskKey(0)]: reviewMark(0) },
				}),
			).toEqual(saved);
		} finally {
			await temp.cleanupAsync();
		}
	});

	it("evicts oldest Seen marks by UTF-8 byte size and makes room when other preferences grow", async () => {
		const temp = createTempDir();
		try {
			const path = join(temp.path, "ui-preferences.json");
			const store = new UiPreferencesStore(path);
			const collapsedDirectories = Array.from({ length: 16 }, (_, index) => `${index}/${"p".repeat(3_950)}`);
			const gitViews = { scope: { collapsedDirectories } };
			await store.patch({ mode: "patch", values: {}, gitViews });
			const key = (id: string) => inboxKey("project", `${id}-${"é".repeat(600)}`);
			const saved = await store.patch({
				mode: "patch",
				values: {},
				inboxSeenReviews: {
					[key("newest")]: reviewMark(3),
					[key("oldest")]: reviewMark(1),
					[key("middle")]: reviewMark(2),
				},
			});
			expect(saved).toMatchObject({ revision: 2, gitViews });
			expect(saved.inboxSeenReviews).toEqual({ [key("newest")]: reviewMark(3) });
			expect((await stat(path)).size).toBeLessThanOrEqual(MAX_UI_PREFERENCES_BYTES);
			expect(
				await store.patch({ mode: "patch", values: {}, inboxSeenReviews: { [key("oldest")]: reviewMark(1) } }),
			).toEqual(saved);

			const moreGitViews = { anotherScope: { collapsedDirectories: ["p".repeat(1_200)] } };
			const expanded = await store.patch({ mode: "patch", values: {}, gitViews: moreGitViews });
			expect(expanded).toMatchObject({ revision: 3, gitViews: { ...gitViews, ...moreGitViews } });
			expect(expanded).not.toHaveProperty("inboxSeenReviews");
			expect((await stat(path)).size).toBeLessThanOrEqual(MAX_UI_PREFERENCES_BYTES);
			expect(await new UiPreferencesStore(path).read()).toEqual(expanded);
		} finally {
			await temp.cleanupAsync();
		}
	});

	it("keeps the revision unchanged when a new Seen mark fits only at the previous revision width", async () => {
		const temp = createTempDir();
		try {
			const path = join(temp.path, "ui-preferences.json");
			const store = new UiPreferencesStore(path);
			const collapsedDirectories = [...Array.from({ length: 16 }, () => "d".repeat(4_000)), ""];
			const previous = {
				revision: 9,
				values: {},
				collapsedProjectGroups: {},
				gitViews: { scope: { collapsedDirectories } },
			};
			const inboxSeenReviews = { [inboxKey("project", "task")]: reviewMark(1) };
			const unpaddedBytes = Buffer.byteLength(JSON.stringify({ ...previous, inboxSeenReviews }));
			collapsedDirectories[16] = "p".repeat(MAX_UI_PREFERENCES_BYTES - unpaddedBytes);
			await writeFile(path, JSON.stringify(previous));
			expect(await store.patch({ mode: "patch", values: {}, inboxSeenReviews })).toEqual(previous);
			expect(await store.read()).toEqual(previous);
		} finally {
			await temp.cleanupAsync();
		}
	});

	it("keeps independent organization seeds and rejects arbitrary storage and malformed disk data", async () => {
		const temp = createTempDir();
		try {
			const path = join(temp.path, "ui-preferences.json");
			const store = new UiPreferencesStore(path);
			await store.patch({ mode: "patch", values: {}, collapsedProjectGroups: { "org-1": ["ungrouped"] } });
			await store.patch({ mode: "seed", values: {}, collapsedProjectGroups: { "org-1": [], "org-2": ["group-a"] } });
			expect((await store.read()).collapsedProjectGroups).toEqual({ "org-1": ["ungrouped"], "org-2": ["group-a"] });
			expect(
				runtimeUiPreferencesPatchSchema.safeParse({ mode: "patch", values: { "auth-token": "secret" } }).success,
			).toBe(false);
			expect(
				runtimeUiPreferencesPatchSchema.safeParse({
					mode: "patch",
					values: { "quarterdeck.file-browser-word-wrap": "false" },
				}).success,
			).toBe(false);
			await writeFile(path, "invalid JSON");
			await expect(store.read()).rejects.toThrow();
			await expect(
				store.patch({ mode: "patch", values: { "quarterdeck.file-browser-word-wrap": true } }),
			).rejects.toThrow();
			expect(await readFile(path, "utf8")).toBe("invalid JSON");
		} finally {
			await temp.cleanupAsync();
		}
	});
});
