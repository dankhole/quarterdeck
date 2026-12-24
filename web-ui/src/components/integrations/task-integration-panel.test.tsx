import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { useTaskIntegrationStatus } from "@/hooks/integrations/task-integration-status-provider";
import type { BoardCard } from "@/types";
import { TaskIntegrationPanel, type TaskLinksLayout } from "./task-integration-panel";

const useStatus = vi.hoisted(() => vi.fn<typeof useTaskIntegrationStatus>());
vi.mock("@/hooks/integrations/task-integration-status-provider", () => ({ useTaskIntegrationStatus: useStatus }));

const card = {
	id: "task",
	title: "Fix checkout retries",
	prompt: "",
	baseRef: "main",
	createdAt: 1,
	updatedAt: 1,
	pullRequestLink: {
		linkId: "pr",
		url: "https://github.com/org/repo/pull/482",
		provider: "github",
		host: "github.com",
		namespace: "org",
		repo: "repo",
		number: 482,
		linkedAt: 1,
	},
	jiraLink: {
		linkId: "jira",
		key: "SDP-5455",
		url: "https://jira.example/browse/SDP-5455",
		host: "jira.example",
		linkedAt: 1,
	},
} satisfies BoardCard;

const now = 900_000;
const entry = { taskId: card.id, stale: false, tracked: true, refreshing: false, lastAttempt: null };
const prEntry = {
	...entry,
	linkId: card.pullRequestLink.linkId,
	lastSuccess: {
		fetchedAt: now - 120_000,
		data: {
			state: "open",
			number: 482,
			title: "Keep cart on retry",
			url: card.pullRequestLink.url,
			headCommitSha: "head",
			headBranch: null,
			baseBranch: null,
			checks: {
				summary: "failed",
				commitSha: "head",
				items: [{ name: "Test", state: "failed", url: null }],
				truncated: false,
			},
			review: "review_required",
		},
	},
} satisfies NonNullable<NonNullable<ReturnType<typeof useTaskIntegrationStatus>["pullRequest"]>["entry"]>;

const jiraEntry = {
	...entry,
	linkId: card.jiraLink.linkId,
	lastSuccess: {
		fetchedAt: now - 30_000,
		data: {
			key: card.jiraLink.key,
			summary: "Checkout retry loses cart",
			statusName: "In Review",
			statusCategory: "in_progress",
			issueType: null,
			assignee: null,
			url: card.jiraLink.url,
		},
	},
} satisfies NonNullable<NonNullable<ReturnType<typeof useTaskIntegrationStatus>["jira"]>["entry"]>;

const refreshTask = vi.fn(async () => true);
const inlineLayout: TaskLinksLayout = (trigger, details) => (
	<>
		<div data-toolbar>{trigger}</div>
		{details}
	</>
);

describe("TaskIntegrationPanel", () => {
	let container: HTMLDivElement;
	let root: Root;
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		refreshTask.mockClear();
		useStatus.mockReturnValue({
			projectId: "project",
			pullRequest: { entry: prEntry, now },
			jira: { entry: jiraEntry, now },
			refreshTask,
		});
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	});

	async function render(linkedCard: BoardCard = card, renderLayout?: TaskLinksLayout) {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<TaskIntegrationPanel
						projectId="project"
						card={linkedCard}
						setBoard={vi.fn()}
						localWorktree={{ headCommit: "head", changedFiles: 3 }}
						renderLayout={renderLayout}
					/>
				</TooltipProvider>,
			),
		);
	}

	it("shows the failing checks summary without opening task links; puts both check times and refresh below the detail", async () => {
		await render();
		const details = container.querySelector("details")!;
		const summary = details.querySelector("summary")!;
		expect(details.open).toBe(false);
		expect(summary.textContent).toContain("PR #482 · SDP-5455");
		expect(summary.textContent).toContain("Checks failed");
		await act(async () => summary.click());
		expect(details.open).toBe(true);
		const sections = details.querySelectorAll("section");
		expect(sections[0]?.querySelector('ul[aria-label="Checks"]')?.textContent).toContain("TestFailed");
		expect(sections[0]?.textContent).toContain("Review required");
		expect(sections[0]?.textContent).toContain("Uncommitted local changes not included in these checks");
		expect(sections[1]?.textContent).toContain("In Review");
		const footer = sections[0]?.parentElement?.nextElementSibling;
		expect(footer?.textContent).toContain("PR: Last checked 2 minutes ago · Jira: Last checked just now");
		const refresh = footer?.querySelector("button");
		expect(refresh?.textContent).toBe("Refresh statuses");
		await act(async () => refresh?.click());
		expect(refreshTask).toHaveBeenCalledWith(card.id);
	});

	it("keeps the compact toolbar trigger labeled and expands details in the separate region", async () => {
		await render(card, inlineLayout);
		const trigger = container.querySelector<HTMLButtonElement>('[data-toolbar] button[aria-label="Task links"]')!;
		const details = container.querySelector<HTMLElement>('[role="region"][aria-label="Task link details"]')!;
		expect(trigger.getAttribute("aria-controls")).toBe(details.id);
		expect(trigger.getAttribute("aria-description")).toBe("PR #482 · SDP-5455 — Checks failed");
		expect(trigger.getAttribute("aria-expanded")).toBe("false");
		expect(details.hidden).toBe(true);
		expect(trigger.parentElement?.nextElementSibling).toBe(details);
		await act(async () => {
			trigger.focus();
			trigger.click();
		});
		expect(trigger.getAttribute("aria-expanded")).toBe("true");
		expect(trigger.getAttribute("aria-description")).toBe("Checks failed");
		expect(trigger.textContent).not.toContain("PR #482");
		expect(trigger.textContent).not.toContain("SDP-5455");
		expect(details.hidden).toBe(false);
		expect(details.querySelector('ul[aria-label="Checks"]')?.textContent).toContain("TestFailed");
		expect(details.textContent).toContain("In Review");
		expect(details.textContent).toContain("Last checked just now");
		expect(document.activeElement).toBe(trigger);
		const refresh = Array.from(details.querySelectorAll("button")).find(
			(button) => button.textContent === "Refresh statuses",
		);
		await act(async () => refresh?.click());
		expect(refreshTask).toHaveBeenCalledWith(card.id);
		await act(async () => trigger.click());
		expect(details.hidden).toBe(true);
		expect(trigger.getAttribute("aria-description")).toBe("PR #482 · SDP-5455 — Checks failed");
	});

	it("groups plain links with Refresh on the same row and expands for a transport failure without losing focus", async () => {
		const simple = {
			projectId: "project",
			pullRequest: { entry: { ...prEntry, tracked: false, lastSuccess: null }, now },
			jira: { entry: { ...jiraEntry, tracked: false, lastSuccess: null }, now },
			refreshTask,
		};
		useStatus.mockReturnValue(simple);
		await render(card, inlineLayout);
		const trigger = container.querySelector<HTMLButtonElement>('[data-toolbar] button[aria-label="Task links"]')!;
		await act(async () => trigger.click());
		const details = container.querySelector<HTMLElement>('[role="region"][aria-label="Task link details"]')!;
		const [pr, jira] = details.querySelectorAll("section");
		const group = pr?.parentElement;
		const refresh = Array.from(details.querySelectorAll("button")).find(
			(button) => button.textContent === "Refresh statuses",
		);
		expect(group).toBe(jira?.parentElement);
		expect(group?.classList.contains("flex-wrap")).toBe(true);
		expect(group?.parentElement?.classList.contains("flex-wrap")).toBe(true);
		expect(group?.nextElementSibling).toBe(refresh?.parentElement);
		expect(refresh?.parentElement?.classList.contains("ml-auto")).toBe(true);
		expect(pr?.querySelector("a")?.textContent).toBe("PR #482");
		expect(pr?.querySelector("a")?.getAttribute("href")).toBe(card.pullRequestLink.url);
		const jiraLink = jira?.querySelector("a");
		expect(jiraLink?.textContent).toBe("SDP-5455");
		expect(jiraLink?.getAttribute("href")).toBe(card.jiraLink.url);
		await act(async () => jiraLink?.focus());

		useStatus.mockReturnValue({ ...simple, pullRequest: { now, transportFailed: true } });
		await render(card, inlineLayout);
		expect(details.hidden).toBe(false);
		expect(pr?.textContent).toContain("Unavailable");
		expect(details.textContent).not.toContain("Last checked");
		expect(group?.classList.contains("grid")).toBe(true);
		expect(document.activeElement).toBe(jiraLink);
	});

	it("uses the same narrow-width action row for the PR and Jira sections", async () => {
		await render();
		const summary = container.querySelector("summary");
		await act(async () => summary?.click());
		const sections = container.querySelectorAll("section");
		expect(sections).toHaveLength(2);
		const rows = ["PR #482", "SDP-5455"].map((name, index) => {
			const menu = sections[index]?.querySelector(`button[aria-label="More actions for ${name}"]`);
			const row = menu?.parentElement;
			expect(menu?.getAttribute("aria-haspopup")).toBe("menu");
			expect(menu?.getAttribute("title")).toBe(`More actions for ${name}`);
			expect(menu?.classList.contains("size-6!")).toBe(true);
			expect(menu?.classList.contains("shrink-0")).toBe(true);
			expect(menu?.classList.contains("hover:bg-surface-3")).toBe(true);
			expect(menu?.querySelector("svg")?.getAttribute("width")).toBe("16");
			expect(menu?.querySelectorAll("svg circle")).toHaveLength(3);
			// The title, the Open link, and the menu share one wrapping row in both sections.
			expect(row?.querySelector("h3")).not.toBeNull();
			expect(row?.querySelector("a")).not.toBeNull();
			expect(row?.querySelectorAll("button")).toHaveLength(1);
			return row;
		});
		expect(rows[0]?.className).toBe(rows[1]?.className);
		expect(rows[0]?.classList.contains("flex-wrap")).toBe(true);
	});

	it("does not show failed checks from a replaced pull request", async () => {
		await render({ ...card, pullRequestLink: { ...card.pullRequestLink, linkId: "replacement", number: 483 } });
		const summary = container.querySelector("summary");
		expect(summary?.textContent).toContain("PR #483 · SDP-5455");
		expect(summary?.textContent).not.toContain("Checks failed");
	});
});
