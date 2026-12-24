import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	type CachedIntegrationStatus,
	createIntegrationStatusCacheStore,
} from "../../../src/integrations/status-cache-store.js";

const entry: CachedIntegrationStatus = {
	kind: "jira",
	taskId: "task-1",
	linkId: "link-1",
	configurationId: "e".repeat(64),
	lastAttempt: { at: 11, outcome: "unreachable", message: "The host could not be reached." },
	lastSuccess: {
		fetchedAt: 10,
		data: {
			key: "APP-12",
			summary: "Example",
			url: "https://jira.example/jira/browse/APP-12",
			statusName: "Done",
			statusCategory: "done",
			issueType: null,
			assignee: null,
		},
	},
};

it("round-trips last-known status, treats corrupt files as empty and never recreates a removed project", async () => {
	const root = await mkdtemp(join(tmpdir(), "quarterdeck-integration-status-"));
	const projectDirectory = (id: string) => join(root, id);
	const id = "test-project";
	const cache = createIntegrationStatusCacheStore(projectDirectory);
	try {
		await mkdir(projectDirectory(id));
		expect(await cache.load(id)).toEqual([]);
		await cache.save(id, [entry]);
		expect(await createIntegrationStatusCacheStore(projectDirectory).load(id)).toEqual([entry]);
		const path = join(projectDirectory(id), "integration-status-cache.json");
		await writeFile(path, "{not json");
		expect(await cache.load(id)).toEqual([]);
		await writeFile(path, JSON.stringify({ version: 1, entries: [{ ...entry, lastSuccess: { malformed: true } }] }));
		expect(await cache.load(id)).toEqual([]);
		await rm(projectDirectory(id), { recursive: true });
		await cache.save(id, [entry]);
		expect(await cache.load(id)).toEqual([]);
		await expect(mkdir(projectDirectory(id))).resolves.toBeUndefined();
	} finally {
		await rm(root, { force: true, recursive: true });
	}
});
