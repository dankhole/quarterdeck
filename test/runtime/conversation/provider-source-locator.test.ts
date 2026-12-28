import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONVERSATION_READ_LIMITS } from "../../../src/conversation/index.js";
import {
	ProviderConversationSourceLocator,
	resolveConversationSourceOpenFlags,
	resolveDefaultConversationHistoryRoots,
} from "../../../src/conversation/provider-source-locator.js";
import { createTempDir } from "../../utilities/temp-dir.js";

const SESSION_ID = "session-123";

describe("ProviderConversationSourceLocator", () => {
	const cleanups: Array<() => void> = [];

	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
	});

	async function createRoots() {
		const temporary = createTempDir("conversation-source-locator-");
		cleanups.push(temporary.cleanup);
		const allowedRoot = join(temporary.path, "allowed");
		const outsideRoot = join(temporary.path, "outside");
		await Promise.all([mkdir(allowedRoot), mkdir(outsideRoot)]);
		return { allowedRoot, outsideRoot };
	}

	it("resolves copied Windows environment keys case-insensitively", () => {
		expect(
			resolveDefaultConversationHistoryRoots({
				homeDirectory: "C:\\Users\\tester",
				environment: {
					claude_config_dir: "C:\\Profiles\\claude",
					Codex_Home: "C:\\Profiles\\codex",
				},
				platform: "win32",
			}),
		).toEqual({
			claude: [win32.join("C:\\Profiles\\claude", "projects")],
			codex: [win32.join("C:\\Profiles\\codex", "sessions"), win32.join("C:\\Profiles\\codex", "archived_sessions")],
		});
	});

	it("does not replace empty provider roots with a different profile", () => {
		expect(
			resolveDefaultConversationHistoryRoots({
				homeDirectory: "/synthetic/home",
				environment: { CLAUDE_CONFIG_DIR: "", CODEX_HOME: "" },
			}),
		).toEqual({ claude: [], codex: [] });
		expect(resolveDefaultConversationHistoryRoots({ homeDirectory: "", environment: {} })).toEqual({
			claude: [],
			codex: [],
		});
	});

	it("omits the unsupported no-follow open flag on Windows", () => {
		expect(
			resolveConversationSourceOpenFlags("win32", {
				O_RDONLY: 4,
				O_NOFOLLOW: 256,
			}),
		).toBe(4);
		expect(
			resolveConversationSourceOpenFlags("linux", {
				O_RDONLY: 4,
				O_NOFOLLOW: 256,
			}),
		).toBe(260);
	});

	function locate(
		locator: ProviderConversationSourceLocator,
		hint: { providerId: "claude"; providerSessionId: string; sourcePath: string } | null = null,
	) {
		return locator.locate({
			projectId: "project-1",
			taskId: "task-1",
			providerSessionId: SESSION_ID,
			deadlineAt: Date.now() + 2_000,
			hint,
		});
	}

	it("requires an exact hint and never searches directories when lookup is disabled", async () => {
		const { allowedRoot } = await createRoots();
		const sourcePath = join(allowedRoot, `${SESSION_ID}.jsonl`);
		await writeFile(sourcePath, "{}\n", "utf8");
		const locator = new ProviderConversationSourceLocator("claude", [allowedRoot], {
			...DEFAULT_CONVERSATION_READ_LIMITS,
			maxLookupEntries: 0,
		});
		expect(await locate(locator)).toMatchObject({
			status: "unavailable",
			reason: "source_lookup_limit",
			accounting: { lookupEntriesExamined: 0 },
		});
		const result = await locate(locator, { providerId: "claude", providerSessionId: SESSION_ID, sourcePath });
		expect(result.status).toBe("available");
		if (result.status === "available") await result.source.fileHandle.close();
	});

	it("opens a regular exact-session source inside an approved canonical root", async () => {
		const { allowedRoot } = await createRoots();
		const sourcePath = join(allowedRoot, "project", `${SESSION_ID}.jsonl`);
		await mkdir(join(allowedRoot, "project"));
		await writeFile(sourcePath, "{}\n", "utf8");
		const locator = new ProviderConversationSourceLocator("claude", [allowedRoot], DEFAULT_CONVERSATION_READ_LIMITS);
		const result = await locate(locator);
		expect(result).toMatchObject({ status: "available" });
		if (result.status === "available") {
			expect(result.source.canonicalPath).toBe(await realpath(sourcePath));
			await result.source.fileHandle.close();
		}
	});

	it("treats a hook transcript path as a validated hint and avoids directory traversal when it is valid", async () => {
		const { allowedRoot } = await createRoots();
		const sourcePath = join(allowedRoot, "project", `${SESSION_ID}.jsonl`);
		await mkdir(join(allowedRoot, "project"));
		await writeFile(sourcePath, "{}\n", "utf8");
		const locator = new ProviderConversationSourceLocator("claude", [allowedRoot], DEFAULT_CONVERSATION_READ_LIMITS);
		const result = await locate(locator, {
			providerId: "claude",
			providerSessionId: SESSION_ID,
			sourcePath,
		});
		expect(result).toMatchObject({ status: "available", accounting: { lookupEntriesExamined: 0 } });
		if (result.status === "available") await result.source.fileHandle.close();
	});

	it("rejects dot-dot traversal outside the provider root", async () => {
		const { allowedRoot, outsideRoot } = await createRoots();
		const outsidePath = join(outsideRoot, `${SESSION_ID}.jsonl`);
		await writeFile(outsidePath, "{}\n", "utf8");
		const locator = new ProviderConversationSourceLocator("claude", [allowedRoot], DEFAULT_CONVERSATION_READ_LIMITS);
		const result = await locate(locator, {
			providerId: "claude",
			providerSessionId: SESSION_ID,
			sourcePath: join(allowedRoot, "..", "outside", `${SESSION_ID}.jsonl`),
		});
		expect(result).toEqual({
			status: "invalid_source",
			reason: "source_outside_allowed_roots",
			accounting: expect.objectContaining({ lookupEntriesExamined: 0 }),
		});
	});

	it("rejects a symlink whose canonical target escapes the approved root", async () => {
		const { allowedRoot, outsideRoot } = await createRoots();
		const outsidePath = join(outsideRoot, `${SESSION_ID}.jsonl`);
		const linkedDirectory = join(allowedRoot, "linked");
		const linkedPath = join(linkedDirectory, `${SESSION_ID}.jsonl`);
		await writeFile(outsidePath, "{}\n", "utf8");
		await symlink(outsideRoot, linkedDirectory, process.platform === "win32" ? "junction" : "dir");
		const locator = new ProviderConversationSourceLocator("claude", [allowedRoot], DEFAULT_CONVERSATION_READ_LIMITS);
		const result = await locate(locator, {
			providerId: "claude",
			providerSessionId: SESSION_ID,
			sourcePath: linkedPath,
		});
		expect(result).toMatchObject({ status: "invalid_source", reason: "source_outside_allowed_roots" });
		expect(JSON.stringify(result)).not.toContain(outsidePath);
	});

	it("rejects a matching directory because provider sources must be regular files", async () => {
		const { allowedRoot } = await createRoots();
		const directoryPath = join(allowedRoot, `${SESSION_ID}.jsonl`);
		await mkdir(directoryPath);
		const locator = new ProviderConversationSourceLocator("claude", [allowedRoot], DEFAULT_CONVERSATION_READ_LIMITS);
		const result = await locate(locator, {
			providerId: "claude",
			providerSessionId: SESSION_ID,
			sourcePath: directoryPath,
		});
		expect(result).toMatchObject({ status: "invalid_source", reason: "source_not_regular_file" });
	});

	it("stops source discovery at the directory-entry bound", async () => {
		const { allowedRoot } = await createRoots();
		await Promise.all(
			Array.from({ length: 10 }, (_, index) => writeFile(join(allowedRoot, `unrelated-${index}.jsonl`), "{}\n")),
		);
		const locator = new ProviderConversationSourceLocator("claude", [allowedRoot], {
			...DEFAULT_CONVERSATION_READ_LIMITS,
			maxLookupEntries: 3,
		});
		await expect(locate(locator)).resolves.toMatchObject({
			status: "unavailable",
			reason: "source_lookup_limit",
			accounting: { lookupEntriesExamined: 3 },
		});
	});
});
