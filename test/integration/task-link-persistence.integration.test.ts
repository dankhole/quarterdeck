import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	findCardInBoard,
	RUNTIME_INTEGRATION_URL_MAX_LENGTH,
	type RuntimeProjectBoardCommand,
	type RuntimeTaskJiraLink,
	type RuntimeTaskPullRequestLink,
} from "../../src/core";
import { createProjectIntegrationSettingsStore } from "../../src/integrations/settings-store.js";
import {
	loadProjectContext,
	loadProjectState,
	ProjectBoardCommandService,
	type RuntimeProjectContext,
} from "../../src/state";
import { ProjectBoardTaskLinkPreconditionError } from "../../src/state/project-board-command-service.js";
import { initGitRepository } from "../utilities/git-env";
import { createTempDir, withTemporaryHome } from "../utilities/temp-dir";

type LinkCommand = Extract<RuntimeProjectBoardCommand, { kind: "set_task_links" }>;

const pullRequestLink: RuntimeTaskPullRequestLink = {
	linkId: "pr-first",
	url: "https://git.example.test/org/repo/pull/3",
	provider: "github",
	host: "git.example.test",
	namespace: "org",
	repo: "repo",
	number: 3,
	linkedAt: 2,
};
const jiraLink: RuntimeTaskJiraLink = {
	linkId: "jira-first",
	url: "https://jira.example.test/browse/TEST-1",
	host: "jira.example.test",
	key: "TEST-1",
	linkedAt: 2,
};

async function withProject(test: (context: RuntimeProjectContext) => Promise<void>): Promise<void> {
	await withTemporaryHome(async () => {
		const { path, cleanup } = createTempDir("quarterdeck-task-link-persistence-");
		try {
			initGitRepository(path);
			await test(await loadProjectContext(path));
		} finally {
			cleanup();
		}
	});
}

describe("task link persistence", { concurrent: false }, () => {
	it("discards malformed and oversized links without dropping any cards, warning only once", async () => {
		await withProject(async ({ repoPath, projectId, statePath }) => {
			const task = { title: "Task", prompt: "Do the task", baseRef: "main", createdAt: 1, updatedAt: 2 };
			const oversized = { ...jiraLink, url: `${jiraLink.url}?s=${"x".repeat(RUNTIME_INTEGRATION_URL_MAX_LENGTH)}` };
			mkdirSync(statePath, { recursive: true });
			writeFileSync(
				join(statePath, "board.json"),
				JSON.stringify({
					columns: [
						{
							id: "review",
							title: "Review",
							cards: [
								{ ...task, id: "malformed", pullRequestLink: { url: "bad url" }, jiraLink },
								{ ...task, id: "oversized", pullRequestLink, jiraLink: oversized },
								{
									...task,
									id: "future-provider",
									pullRequestLink: { ...pullRequestLink, provider: "future" },
									jiraLink: null,
								},
								{ ...task, id: "unlinked" },
							],
						},
					],
				}),
			);

			const log = vi.spyOn(console, "warn").mockImplementation(() => undefined);
			try {
				const { board } = await loadProjectState(repoPath);
				expect(board.columns[0]?.cards.map(({ id, prompt }) => [id, prompt])).toEqual(
					["malformed", "oversized", "future-provider", "unlinked"].map((id) => [id, task.prompt]),
				);
				expect(findCardInBoard(board, "malformed")).toMatchObject({ pullRequestLink: undefined, jiraLink });
				expect(findCardInBoard(board, "oversized")).toMatchObject({ pullRequestLink, jiraLink: undefined });
				expect(findCardInBoard(board, "future-provider")).toMatchObject({
					pullRequestLink: { ...pullRequestLink, provider: "unknown" },
					jiraLink: null,
				});
				expect(findCardInBoard(board, "unlinked")).not.toHaveProperty("pullRequestLink");
				await loadProjectState(repoPath);
				const warnings = log.mock.calls.filter(
					([, message]) => message === "Ignored invalid task links in board.json.",
				);
				expect(warnings).toEqual([
					[expect.any(String), "Ignored invalid task links in board.json.", { projectId }],
				]);
			} finally {
				log.mockRestore();
			}
		});
	});

	it("refuses a durable link whose URL and metadata disagree without committing the batch", async () => {
		await withProject(async ({ repoPath, projectId }) => {
			const scope = { projectPath: repoPath, projectId };
			const initial = await loadProjectState(repoPath);
			const service = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
			const create: RuntimeProjectBoardCommand = {
				kind: "create_task",
				taskId: "test",
				columnId: "review",
				prompt: "Task",
				baseRef: "main",
				createdAt: 1,
			};
			const link: LinkCommand = {
				kind: "set_task_links",
				taskId: "test",
				expectedTaskCreatedAt: 1,
				updatedAt: 2,
				pullRequestLink: { expectedLinkId: null, value: pullRequestLink },
				jiraLink: { expectedLinkId: null, value: jiraLink },
			};
			const invalid: Partial<LinkCommand>[] = [
				...[
					{ host: "different.example.test" },
					{ namespace: "other" },
					{ repo: "other" },
					{ number: 11 },
					{ url: "https://git.example.test/not-a-pull-request" },
					{ url: "https://user:pass@git.example.test/org/repo/pull/3" },
				].map((fields) => ({
					pullRequestLink: { expectedLinkId: null, value: { ...pullRequestLink, ...fields } },
				})),
				...[
					{ host: "different.example.test" },
					{ key: "OTHER-9" },
					{ url: "https://jira.example.test/no-issue" },
				].map((fields) => ({ jiraLink: { expectedLinkId: null, value: { ...jiraLink, ...fields } } })),
			];
			const batch = { commandId: "link-task", expectedRevision: initial.revision };
			for (const change of invalid) {
				await expect(
					service.executeClientBatch(scope, { ...batch, commands: [create, { ...link, ...change }] }),
				).rejects.toBeInstanceOf(ProjectBoardTaskLinkPreconditionError);
			}
			const before = await loadProjectState(repoPath);
			expect(before.revision).toBe(initial.revision);
			expect(findCardInBoard(before.board, "test")).toBeNull();

			// Provider classification is not inferred from a custom HTTPS hostname. A stale part does not affect its sibling.
			const result = await service.executeClientBatch(scope, {
				...batch,
				commands: [
					create,
					{
						...link,
						jiraLink: { expectedLinkId: "stale", value: { ...jiraLink, key: "OTHER-9" } },
					},
				],
			});
			expect(findCardInBoard(result.state.board, "test")).toMatchObject({ pullRequestLink });
			expect(findCardInBoard(result.state.board, "test")).not.toHaveProperty("jiraLink");
		});
	});

	it("allows HTTP link URLs only on the explicitly configured origin", async () => {
		await withProject(async ({ repoPath, projectId }) => {
			const scope = { projectPath: repoPath, projectId };
			const initial = await loadProjectState(repoPath);
			const service = new ProjectBoardCommandService({ getAuthoritativeSessions: () => ({}) });
			const insecure = { ...jiraLink, url: "http://jira.example.test/browse/TEST-1" };
			const batch: Parameters<typeof service.executeClientBatch>[1] = {
				commandId: "link-task",
				expectedRevision: initial.revision,
				commands: [
					{
						kind: "create_task",
						taskId: "test",
						columnId: "review",
						prompt: "Task",
						baseRef: "main",
						createdAt: 1,
					},
					{
						kind: "set_task_links",
						taskId: "test",
						jiraLink: { expectedLinkId: null, value: insecure },
						updatedAt: 2,
					},
				],
			};
			await expect(service.executeClientBatch(scope, batch)).rejects.toBeInstanceOf(
				ProjectBoardTaskLinkPreconditionError,
			);
			await createProjectIntegrationSettingsStore().save(projectId, {
				repoHost: null,
				jira: { baseUrl: "http://jira.example.test", authMode: "bearer", username: null },
			});
			const result = await service.executeClientBatch(scope, batch);
			expect(findCardInBoard(result.state.board, "test")).toMatchObject({ jiraLink: insecure });
		});
	});
});
