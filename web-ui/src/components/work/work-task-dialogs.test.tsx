import { applyProjectBoardCommands } from "@runtime-board-commands";
import {
	type RuntimeGitRefsResponse,
	type RuntimeProjectSummary,
	type WorkTaskDraft,
	workTaskDraftSchema,
} from "@runtime-contract";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { PreparedWorkTaskHandoff } from "@/hooks/work/work-task-handoff";
import { createTestRuntimeConfigResponse } from "@/test-utils/runtime-config-factory";
import { createTestProjectStateResponse } from "@/test-utils/task-session-factory";
import { WorkStartTaskDialog } from "./work-task-dialogs";

const mocks = vi.hoisted(() => ({
	state: vi.fn(),
	config: vi.fn(),
	refs: vi.fn(),
	save: vi.fn(),
	start: vi.fn(),
	link: vi.fn(),
}));
vi.mock("@/runtime/project-state-query", () => ({ fetchProjectState: mocks.state }));
vi.mock("@/runtime/runtime-config-query", () => ({ fetchRuntimeConfig: mocks.config }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: (id: string) => ({ project: { getGitRefs: { query: () => mocks.refs(id) } } }),
}));
vi.mock("@/hooks/work/use-work-task-handoff", () => ({ useWorkTaskHandoff: () => mocks }));
vi.mock("@/components/task/task-prompt-composer", () => ({ TaskPromptComposer: () => null }));

const SHA = "abcd1234".repeat(5);
const draft = workTaskDraftSchema.parse({
	itemId: "work-pr",
	templateId: null,
	projectId: null,
	title: "Review pull request",
	prompt: "Review the change",
	baseRef: null,
	branch: null,
	useWorktree: true,
	agent: null,
	startAgent: false,
	openEditor: true,
	fetchRequired: true,
	projectNote: "Choose the Quarterdeck project where this task belongs.",
	pullRequestLink: {
		linkId: "draft-pr",
		url: "https://git.example.com/projects/TEAM/repos/widgets/pull-requests/12",
		provider: "bitbucket_server",
		host: "git.example.com",
		namespace: "TEAM",
		repo: "widgets",
		number: 12,
		linkedAt: 123,
	},
	jiraLink: null,
});
const project: RuntimeProjectSummary = {
	id: "project-b",
	path: "/example/other",
	name: "Other project",
	boardRevision: 0,
	taskCounts: { in_progress: 0, review: 0, trash: 0 },
};
const state = createTestProjectStateResponse({ git: { currentBranch: null, defaultBranch: null, branches: [] } });
const refs: RuntimeGitRefsResponse = {
	ok: true,
	refs: [
		{ name: "other-main", type: "branch", hash: SHA, isHead: true },
		{ name: "origin/feature", type: "remote", hash: SHA, isHead: false },
	],
};
const onSelectProject = vi.fn();
const onCreated = vi.fn();
let root: Root;
let container: HTMLDivElement;

function renderDraft(value: WorkTaskDraft, currentProjectId: string, isPullRequest = true) {
	return act(async () => {
		root.render(
			<TooltipProvider>
				<WorkStartTaskDialog
					draft={value}
					projects={[project]}
					currentProjectId={currentProjectId}
					isPullRequest={isPullRequest}
					onSelectProject={onSelectProject}
					onClose={() => {}}
					onCreated={onCreated}
				/>
			</TooltipProvider>,
		);
	});
}

function button(text: string) {
	const match = Array.from(document.querySelectorAll("button")).find((node) => node.textContent?.trim() === text);
	if (!match) throw new Error(`No button labeled ${text}`);
	return match;
}

function baseRefButton() {
	const control = Array.from(document.querySelectorAll("label")).find(
		(label) => label.textContent === "Base ref",
	)?.control;
	if (!(control instanceof HTMLButtonElement)) throw new Error("Missing base ref picker");
	return control;
}

beforeEach(() => {
	vi.resetAllMocks();
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	mocks.state.mockResolvedValue(state);
	mocks.config.mockResolvedValue(createTestRuntimeConfigResponse());
	mocks.refs.mockResolvedValue(refs);
	mocks.save.mockImplementation(async ({ batch }: PreparedWorkTaskHandoff) => ({
		...state,
		board: applyProjectBoardCommands(state.board, batch.commands).board,
	}));
	mocks.link.mockResolvedValue(undefined);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
});

describe("Work PR task editor", () => {
	it("loads refs for the chosen project and saves the PR link after manual branch selection", async () => {
		await renderDraft(draft, "project-a");
		expect(document.body.textContent).toContain(draft.projectNote);
		const select = document.querySelector("select");
		if (!select) throw new Error("Missing project selector");
		await act(async () => {
			select.value = project.id;
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await act(async () => button("Review task").click());
		expect(onSelectProject).toHaveBeenCalledWith(project.id);
		expect(mocks.refs).toHaveBeenCalledExactlyOnceWith(project.id);
		expect(mocks.state).toHaveBeenCalledExactlyOnceWith(project.id);
		await renderDraft(draft, project.id);
		expect(document.body.textContent).not.toContain(draft.projectNote);
		expect(document.body.textContent).toContain("could not prepare the pull request’s exact commit");
		expect(baseRefButton().textContent).toBe("Choose a base ref");
		const create = [...document.querySelectorAll("button")].find(
			(node) => node.firstElementChild?.firstChild?.textContent === "Create",
		);
		expect(create?.disabled).toBe(true);
		await act(async () => baseRefButton().click());
		await act(async () => button("origin/feature").click());
		expect(baseRefButton().textContent).toBe("origin/feature");
		await act(async () => create?.click());
		expect(mocks.save).toHaveBeenCalledWith(
			expect.objectContaining({
				batch: expect.objectContaining({
					commands: [
						expect.objectContaining({ kind: "create_task", baseRef: "origin/feature" }),
						expect.objectContaining({
							kind: "set_task_links",
							pullRequestLink: {
								expectedLinkId: null,
								value: expect.objectContaining({ url: draft.pullRequestLink?.url }),
							},
						}),
					],
				}),
			}),
		);
		expect(onCreated).toHaveBeenCalledWith({
			tasks: [expect.objectContaining({ projectId: project.id })],
			warnings: [],
		});
	});

	it.each([
		[SHA, "PR head abcd123"],
		["origin/pr-only", "origin/pr-only"],
	])("preselects the draft ref %s and keeps it available after changing branches", async (baseRef, label) => {
		await renderDraft(
			{ ...draft, projectId: project.id, baseRef, fetchRequired: false, projectNote: null },
			project.id,
		);
		expect(document.body.textContent).not.toContain("could not prepare");
		expect(baseRefButton().textContent).toBe(label);
		await act(async () => baseRefButton().click());
		await act(async () => button("other-main (current)").click());
		expect(baseRefButton().textContent).toBe("other-main (current)");
		await act(async () => baseRefButton().click());
		await act(async () => button(label).click());
		expect(baseRefButton().textContent).toBe(label);
	});

	it("requires an explicit base and explains why when a build commit is missing locally", async () => {
		const note = "Build commit aaaaaaa isn’t in this project’s local repository.";
		await renderDraft(
			{
				...draft,
				itemId: "work-build",
				projectId: project.id,
				projectNote: null,
				pullRequestLink: null,
				baseRefNote: note,
			},
			project.id,
			false,
		);
		expect(document.body.textContent).toContain(note);
		expect(baseRefButton().textContent).toBe("Choose a base ref");
		const create = [...document.querySelectorAll("button")].find(
			(node) => node.firstElementChild?.firstChild?.textContent === "Create",
		);
		expect(create?.disabled).toBe(true);
	});
});
