import { describe, expect, it } from "vitest";

import { isWindowsSafePathComponent } from "../../src/core";
import { ensureProjectEntry, findProjectEntry } from "../../src/state/project-state-index";

describe("Windows project index identity", () => {
	it("reuses one project entry for case and separator aliases", () => {
		const existingEntry = { projectId: "repo", repoPath: "C:\\Projects\\Repo" };
		const index: Parameters<typeof ensureProjectEntry>[0] = {
			version: 1,
			entries: { repo: existingEntry },
			repoPathToId: { [existingEntry.repoPath]: existingEntry.projectId },
			projectOrder: [existingEntry.projectId],
		};

		const ensured = ensureProjectEntry(index, "c:/projects/repo/", "win32");

		expect(ensured).toEqual({ index, entry: existingEntry, changed: false });
		expect(findProjectEntry(index, "c:/PROJECTS/REPO", "win32")).toBe(existingEntry);
	});

	it("reserves case variants of indexed IDs even before state files exist", () => {
		const original = { projectId: "RePo", repoPath: "C:\\First\\Repo" };
		const { entry } = ensureProjectEntry(
			{
				version: 1,
				entries: { [original.projectId]: original },
				repoPathToId: { [original.repoPath]: original.projectId },
				projectOrder: [original.projectId],
			},
			"C:\\Second\\Repo",
			"win32",
		);
		expect(entry.projectId).toMatch(/^repo-[a-z0-9]{4}$/);
	});

	it("generates bounded non-reserved state directory names", () => {
		const emptyIndex: Parameters<typeof ensureProjectEntry>[0] = {
			version: 1,
			entries: {},
			repoPathToId: {},
			projectOrder: [],
		};
		const reserved = ensureProjectEntry(emptyIndex, "C:\\Repos\\con-", "win32");
		expect(reserved.entry.projectId).toBe("project-con");
		expect(isWindowsSafePathComponent(reserved.entry.projectId)).toBe(true);
		const inherited = ensureProjectEntry(emptyIndex, "C:\\Repos\\constructor", "win32");
		expect(inherited.entry.projectId).toBe("project-constructor");

		const longName = "a".repeat(300);
		const bounded = ensureProjectEntry(emptyIndex, `C:\\Repos\\${longName}`, "win32");
		expect(bounded.entry.projectId.length).toBeLessThanOrEqual(80);
		expect(isWindowsSafePathComponent(bounded.entry.projectId)).toBe(true);
	});
});
