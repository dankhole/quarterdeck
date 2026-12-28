import {
	type WorkAction,
	type WorkItem,
	type WorkNotificationTarget,
	type WorkSourceHealth,
	type WorkSuggestion,
	workItemDetailResponseSchema,
	workItemSummarySchema,
	workProfileSettingsSchema,
} from "@runtime-contract";
import { TRPCClientError } from "@trpc/client";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DetailToolbar } from "@/components/terminal/detail-toolbar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useWorkState } from "@/hooks/work/work-queries";
import { WorkActionApproval } from "./work-actions";
import { WorkView } from "./work-view";

const api = vi.hoisted(() => ({
	getState: { query: vi.fn() },
	getProfile: { query: vi.fn() },
	setActiveProfile: { mutate: vi.fn() },
	setProfilePaused: { mutate: vi.fn() },
	listItems: { query: vi.fn() },
	getItem: { query: vi.fn() },
	markSeen: { mutate: vi.fn() },
	setVisibility: { mutate: vi.fn() },
	approveAction: { mutate: vi.fn() },
	unlinkTask: { mutate: vi.fn() },
	updateAction: { mutate: vi.fn() },
	proposeAction: { mutate: vi.fn() },
	requestSuggestion: { mutate: vi.fn() },
	listSuggestions: { query: vi.fn() },
	buildTaskDraft: { mutate: vi.fn() },
	feedback: { mutate: vi.fn() },
	refresh: { mutate: vi.fn() },
	actionHistory: { query: vi.fn() },
}));
vi.mock("@/runtime/trpc-client", () => ({ getRuntimeTrpcClient: () => ({ work: api }) }));

const state = {
	enabled: true,
	activeProfileId: "profile",
	profiles: [{ id: "profile", name: "Example", paused: false, needsYouCount: 2 }],
};
const item = {
	id: "acme-1",
	profileId: "profile",
	source: "manual",
	sourceKey: "example-1",
	kind: "manual",
	title: "Check the queue",
	reason: "Needs a decision from alice",
	state: "needs_you",
	stateSource: "rule",
	url: "https://example.com/items/1",
	firstSeenAt: 10,
	updatedAt: 11,
	sourceUpdatedAt: 11,
	sourceVersion: "v2",
	snoozedUntil: null,
	hiddenByRuleId: null,
	parentItemId: null,
	groupKeys: [],
	changeNote: null,
	sourceClosed: false,
	unread: false,
	messages: [],
	body: "<img src=x onerror=alert(1)> Check the queue details.",
	facet: { source: "manual" },
	taskLinks: [],
};
const exactText = `${"Long description ".repeat(150)}exact final line`;
const action: WorkAction = {
	id: "action-1",
	profileId: "profile",
	itemId: "acme-1",
	origin: "user",
	suggestionId: null,
	status: "proposed",
	basedOnVersion: "2".repeat(64),
	payloadHash: "1".repeat(64),
	preview: "Comment on ACME-1",
	practice: false,
	createdAt: 12,
	completedAt: null,
	approvedAt: null,
	resultUrl: null,
	message: null,
	payload: { kind: "jira_comment", key: "ACME-1", text: exactText },
};
const reviewedApproval = {
	actionId: action.id,
	payloadHash: action.payloadHash,
	reviewedPreview: action.preview,
	reviewedTargetId: item.id,
	reviewedSourceVersion: action.basedOnVersion,
};
const detail = workItemDetailResponseSchema.parse({
	item,
	actionReviewVersion: action.basedOnVersion,
	actions: [action],
	children: [],
	templates: [],
	why: [],
	suggestions: [
		{
			id: "summary-1",
			profileId: "profile",
			itemId: "acme-1",
			feature: "summary",
			status: "succeeded",
			trigger: "user",
			basedOnVersion: "v1",
			agent: { agentId: "pi" },
			createdAt: 10,
			startedAt: 10,
			completedAt: 11,
			costUsd: null,
			error: null,
			question: null,
			output: { feature: "summary", summary: "Earlier notes" },
		},
	],
});
const other = workItemDetailResponseSchema.parse({
	...detail,
	item: { ...item, id: "acme-2", title: "Contact bob", unread: true },
	suggestions: [],
	actions: [],
});

const dailySummary: WorkSuggestion = {
	...detail.suggestions[0]!,
	id: "daily-1",
	itemId: null,
	feature: "daily_summary",
	output: { feature: "daily_summary", markdown: "Review the release today" },
};

const zeroCost = { estimatedUsd: 0, totalRuns: 0, byFeature: {}, automaticStoppedReason: null };

const exampleHosts = [
	{ id: "host-a", provider: "bitbucket_server", baseUrl: "https://git-a.example.com", username: "reviewer" },
	{ id: "host-b", provider: "github", baseUrl: "https://git-b.example.com", username: "reviewer" },
];
const exampleRepositories = [
	{ hostId: "host-a", namespace: "EX", repo: "engine" },
	{ hostId: "host-b", namespace: "ex", repo: "engine" },
	{ hostId: "host-a", namespace: "EX", repo: "tools" },
];
const examplePrFacet = {
	source: "pull_request" as const,
	provider: "bitbucket_server" as const,
	...exampleRepositories[0],
	number: 42,
	author: "author",
	authorDisplayName: "Example Author",
	sourceBranch: "feature",
	targetBranch: "main",
	headCommit: "abcdef",
	draft: false,
	state: "open" as const,
	queues: ["excluded"],
	reviewers: [],
	blockers: [],
	changedLines: 12,
	threadsAwaitingYou: 0,
	threadsAwaitingOthers: 0,
	verificationNote: null,
	exclusionReason: "The title matches an excluded term: housekeeping.",
};

function mockPullRequestProfile() {
	api.getProfile.query.mockResolvedValue({
		profile: workProfileSettingsSchema.parse({
			id: "profile",
			name: "Example",
			createdAt: 1,
			updatedAt: 1,
			connections: { gitHosts: exampleHosts },
			watch: { pullRequests: { repositories: exampleRepositories } },
		}),
		credentials: [],
		health: [],
	});
}

function getSelect(label: string) {
	const select = [...container.querySelectorAll("select")].find((field) => field.labels[0]?.textContent === label);
	if (!select) throw new Error(`No select named ${label}`);
	return select;
}

async function selectOption(label: string, value: string) {
	const select = getSelect(label);
	await act(async () => {
		select.value = value;
		select.dispatchEvent(new Event("change", { bubbles: true }));
	});
}

function workList(...items: WorkItem[]) {
	return {
		items: items.map((entry) =>
			workItemSummarySchema.parse({
				...entry,
				latestSuggestionFeatures: [],
				pendingActionCount: 0,
				preview: entry.reason,
			}),
		),
		counts: { needs_you: items.length },
		health: [],
		revision: 1,
		cost: zeroCost,
	};
}

let root: Root;
let container: HTMLDivElement;

async function render(component: ReactNode) {
	await act(async () => root.render(<TooltipProvider>{component}</TooltipProvider>));
}

function findButton(label: string | RegExp, host: ParentNode = container) {
	return [...host.querySelectorAll("button")].find((button) => {
		const text = button.getAttribute("aria-label") ?? button.textContent?.trim() ?? "";
		return typeof label === "string" ? text === label : label.test(text);
	});
}

function renderWork(initialTarget?: WorkNotificationTarget, workState = state, onOpenSettings = vi.fn()) {
	return render(
		<WorkView
			state={workState}
			initialTarget={initialTarget}
			onState={vi.fn()}
			onChanged={vi.fn()}
			onOpenSettings={onOpenSettings}
			currentProjectId={null}
			projects={[]}
			onOpenTask={vi.fn()}
			onSelectProject={vi.fn()}
			taskLabel={() => null}
		/>,
	);
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	vi.resetAllMocks();
	api.getState.query.mockResolvedValue(state);
	api.getProfile.query.mockResolvedValue({
		profile: workProfileSettingsSchema.parse({ id: "profile", name: "Example", createdAt: 1, updatedAt: 1 }),
		credentials: [],
		health: [],
	});
	api.setVisibility.mutate.mockResolvedValue({ ok: true });
	api.markSeen.mutate.mockResolvedValue({ ok: true });
	api.approveAction.mutate.mockResolvedValue({ ...action, status: "executing" });
	api.listItems.query.mockResolvedValue(workList(detail.item, other.item));
	api.getItem.query.mockImplementation(async ({ itemId }: { itemId: string }) =>
		itemId === other.item.id ? other : detail,
	);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

describe("Work item controls", () => {
	it("routes to the displayed paused profile without starting work or changing the active profile", async () => {
		const secondary = { id: "secondary", name: "Second profile", paused: true, needsYouCount: 1 };
		const pausedItem = { ...other, item: { ...other.item, profileId: secondary.id } };
		api.getProfile.query.mockResolvedValue({
			profile: workProfileSettingsSchema.parse({ ...secondary, createdAt: 1, updatedAt: 1 }),
			credentials: [],
			health: [],
		});
		api.listItems.query.mockResolvedValue(workList(pausedItem.item));
		api.getItem.query.mockResolvedValue(pausedItem);
		const onOpenSettings = vi.fn();
		const target = { profileId: secondary.id, itemId: pausedItem.item.id };
		await renderWork(target, { ...state, profiles: [...state.profiles, secondary] }, onOpenSettings);

		const profile = getSelect("Work profile");
		expect(profile.labels[0]?.classList.contains("kb-floating-label")).toBe(true);
		expect(profile.querySelector("option:checked")?.textContent).toBe(secondary.name);
		const header = container.querySelector("header")!;
		const headingGroup = header.querySelector("h1")!.parentElement!;
		const notice = header.querySelector('[role="status"]')!;
		expect(headingGroup.className).not.toContain("basis-full");
		expect(headingGroup.className).toContain("@min-[850px]:flex-none");
		expect(notice.className).toContain("basis-full");
		expect(notice.className).toContain("@min-[850px]:flex-1");
		expect(notice.className).toContain("@min-[850px]:basis-72");
		expect(notice.querySelector("strong.font-emphasis")?.textContent).toBe("Profile paused.");
		expect(notice.textContent).toContain("You can still organize items and link tasks.");
		expect(findButton("Refresh")).toBeUndefined();
		expect(container.querySelector('[aria-label="AI notes"]')).toBeNull();
		expect(findButton("Start task")?.disabled).toBe(true);
		for (const label of ["Link to task", "Snooze", "Done", "Mute…"]) expect(findButton(label)?.disabled).toBe(false);

		const settingsButton = findButton("Open profile settings")!;
		expect(settingsButton.className).toContain("pointer-coarse:min-h-11");
		expect(settingsButton.className).toContain("pointer-coarse:min-w-11");
		await act(async () => {
			findButton("Start task")?.click();
			findButton("Link to task")?.dispatchEvent(new KeyboardEvent("keydown", { key: "t", bubbles: true }));
			settingsButton.click();
		});
		expect(onOpenSettings).toHaveBeenCalledExactlyOnceWith(secondary.id);
		expect(api.setActiveProfile.mutate).not.toHaveBeenCalled();
		expect(api.setProfilePaused.mutate).not.toHaveBeenCalled();
		expect(api.buildTaskDraft.mutate).not.toHaveBeenCalled();
		expect(api.markSeen.mutate).not.toHaveBeenCalled();

		api.getProfile.query.mockResolvedValue({
			profile: workProfileSettingsSchema.parse({ ...secondary, paused: false, createdAt: 1, updatedAt: 2 }),
			credentials: [],
			health: [],
		});
		await renderWork(
			target,
			{ ...state, profiles: [...state.profiles, { ...secondary, paused: false }] },
			onOpenSettings,
		);
		expect(findButton("Work settings")).toBe(settingsButton);
		expect(findButton("Start task")?.disabled).toBe(false);
		expect(api.buildTaskDraft.mutate).not.toHaveBeenCalled();
	});

	it("keeps actions paused if either the profile list or the selected profile reports a pause", async () => {
		const profileRead = (paused: boolean) => ({
			profile: workProfileSettingsSchema.parse({
				id: "profile",
				name: "Example",
				createdAt: 1,
				updatedAt: 1,
				paused,
			}),
			credentials: [],
			health: [],
		});
		api.getProfile.query.mockResolvedValue(profileRead(true));
		await renderWork();
		const expectPaused = () => {
			expect(container.querySelector('header [role="status"]')?.textContent).toContain("Profile paused.");
			expect(findButton("Refresh")).toBeUndefined();
			expect(findButton("Summarize")).toBeUndefined();
			expect(findButton("Ask a follow-up")).toBeUndefined();
			expect(findButton("Start task")?.disabled).toBe(true);
			expect(findButton("Review and approve")?.disabled).toBe(true);
		};
		expectPaused();
		api.getProfile.query.mockResolvedValue(profileRead(false));
		await renderWork(undefined, { ...state, profiles: [{ ...state.profiles[0]!, paused: true }] });
		expectPaused();
		await renderWork();
		expect(container.querySelector('header [role="status"]')).toBeNull();
		expect(findButton("Refresh")?.disabled).toBe(false);
		expect(findButton("Summarize")?.disabled).toBe(false);
		expect(findButton("Start task")?.disabled).toBe(false);

		await act(async () => findButton("Ask a follow-up")?.click());
		const dialog = document.querySelector('[role="dialog"]')!;
		const textarea = dialog.querySelector("textarea")!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea, "What changed?");
			textarea.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(findButton("Ask", dialog)?.disabled).toBe(false);
		await renderWork(undefined, { ...state, profiles: [{ ...state.profiles[0]!, paused: true }] });
		expect(findButton("Ask", dialog)?.disabled).toBe(true);
		expect(findButton("Cancel", dialog)?.disabled).toBe(false);
		expect(textarea.value).toBe("What changed?");
		expect(dialog.textContent).toContain("Resume this profile in Work settings before continuing.");
		await act(async () => findButton("Ask", dialog)?.click());
		expect(api.requestSuggestion.mutate).not.toHaveBeenCalled();
	});

	it("omits AI notes when the profile has no notes or enabled item suggestions", async () => {
		api.getProfile.query.mockResolvedValue({
			profile: workProfileSettingsSchema.parse({
				id: "profile",
				name: "Example",
				createdAt: 1,
				updatedAt: 1,
				ai: {
					features: {
						summary: { mode: "off" },
						suggested_task: { mode: "off" },
						follow_up: { mode: "off" },
					},
				},
			}),
			credentials: [],
			health: [],
		});
		api.getItem.query.mockResolvedValue({ ...detail, suggestions: [] });
		await renderWork();
		expect(container.querySelector('[aria-label="AI notes"]')).toBeNull();
		expect(findButton("Start task")?.disabled).toBe(false);
	});

	it("shows retained notes while paused and separately exposes item and note feedback by keyboard", async () => {
		const unread = { ...detail, item: { ...detail.item, unread: true } };
		api.listItems.query.mockResolvedValue(workList(unread.item));
		api.getItem.query.mockResolvedValue(unread);
		api.feedback.mutate.mockResolvedValue({ proposedRule: null, message: "Nothing was changed." });
		await renderWork(undefined, { ...state, profiles: [{ ...state.profiles[0]!, paused: true }] });
		expect(container.querySelector('[aria-label="AI notes"]')?.textContent).toContain("Earlier notes");
		expect(findButton("Summarize")).toBeUndefined();
		expect(findButton("Not useful")).toBeUndefined();
		expect(findButton("Should have shown")).toBeUndefined();
		const trigger = findButton("Feedback")!;
		const key = (target: EventTarget, value: string) =>
			target.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true }));
		const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
		await act(async () => {
			trigger.focus();
			key(trigger, "Enter");
		});
		expect(items().map((entry) => entry.textContent)).toEqual(["Not useful", "Should have shown"]);
		await act(async () => key(document.activeElement!, "Escape"));
		expect(items()).toHaveLength(0);
		await vi.waitFor(() => expect(document.activeElement).toBe(trigger));
		expect(api.markSeen.mutate).not.toHaveBeenCalled();

		await act(async () => key(trigger, "Enter"));
		await act(async () => key(items()[1]!, "Enter"));
		expect(api.feedback.mutate).toHaveBeenCalledExactlyOnceWith({
			itemId: item.id,
			kind: "should_have_shown",
			suggestionId: null,
			note: null,
		});
		expect(api.markSeen.mutate).toHaveBeenCalledExactlyOnceWith({ itemId: item.id, attentionVersion: "v2" });
		expect(container.querySelector('[aria-label="Item controls"] [role="status"]')?.textContent).toBe(
			"Nothing was changed.",
		);

		api.feedback.mutate.mockResolvedValueOnce({ proposedRule: null, message: "Summary feedback recorded." });
		const noteFeedback = findButton("Feedback on Summary")!;
		const note = noteFeedback.closest("article")!;
		await act(async () => key(noteFeedback, "Enter"));
		expect(items().map((entry) => entry.textContent)).toEqual(["Not useful"]);
		await act(async () => key(items()[0]!, "Enter"));
		expect(api.feedback.mutate).toHaveBeenLastCalledWith({
			itemId: item.id,
			kind: "not_useful",
			suggestionId: "summary-1",
			note: null,
		});
		expect(api.markSeen.mutate).toHaveBeenCalledTimes(1);
		expect(note.querySelector('[role="status"]')?.textContent).toBe("Summary feedback recorded.");
		expect(container.querySelector('[aria-label="Item controls"] [role="status"]')).toBeNull();

		api.feedback.mutate.mockRejectedValueOnce(new Error("Could not record summary feedback."));
		await act(async () => key(noteFeedback, "Enter"));
		await act(async () => key(items()[0]!, "Enter"));
		expect(note.querySelector('[role="alert"]')?.textContent).toBe("Could not record summary feedback.");
		expect(note.querySelector('[role="status"]')).toBeNull();
	});
});

describe("Work queues", () => {
	it("filters the server queue by saved repository and host, even when that repository has no main-queue rows", async () => {
		mockPullRequestProfile();
		const excluded = workItemDetailResponseSchema.parse({
			...detail,
			item: {
				...item,
				id: "excluded-pr",
				source: "pull_request",
				kind: "pr_tracked",
				state: "watching",
				title: "Housekeeping: update the reference",
				reason: examplePrFacet.exclusionReason,
				body: "Refreshes the documentation reference.",
				facet: { ...examplePrFacet, ...exampleRepositories[2] },
			},
			suggestions: [],
			actions: [],
		});
		api.listItems.query.mockImplementation(async ({ tab, prQueue, prRepository }) => {
			if (tab !== "pull_requests") return workList(detail.item);
			return prQueue === "excluded" && prRepository?.repo === "tools" ? workList(excluded.item) : workList();
		});
		api.getItem.query.mockImplementation(async ({ itemId }) => (itemId === excluded.item.id ? excluded : detail));
		await renderWork();
		await act(async () => findButton("Pull requests")?.click());
		expect(api.listItems.query).toHaveBeenLastCalledWith(expect.objectContaining({ tab: "pull_requests" }));
		const options = [...getSelect("Pull request repository").options];
		const secondaryHost = options.find((option) => option.textContent?.includes("git-b.example.com"));
		const tools = options.find((option) => option.textContent === "EX/tools");
		expect(options).toHaveLength(4);
		if (!secondaryHost || !tools) throw new Error("Missing configured repository options");
		await selectOption("Pull request repository", secondaryHost.value);
		expect(api.listItems.query).toHaveBeenLastCalledWith(
			expect.objectContaining({ prRepository: exampleRepositories[1] }),
		);
		await selectOption("Pull request repository", tools.value);
		await selectOption("Pull request queue", "excluded");
		expect(api.listItems.query).toHaveBeenLastCalledWith(
			expect.objectContaining({ tab: "pull_requests", prQueue: "excluded", prRepository: exampleRepositories[2] }),
		);
		const row = container.querySelector('[data-work-item-row="excluded-pr"]');
		expect(row?.textContent).toContain("Excluded from review");
		expect(row?.textContent).toContain(examplePrFacet.exclusionReason);
		const article = container.querySelector('[aria-label="Work item detail"]');
		expect(article?.textContent).toContain(examplePrFacet.exclusionReason);
		expect(article?.querySelector('[aria-label="Source content"] h3')?.textContent).toBe("Description");
		expect(article?.textContent).toContain("Refreshes the documentation reference.");
		expect(api.markSeen.mutate).not.toHaveBeenCalled();
		await act(async () => findButton("Waiting")?.click());
		const lastRequest = api.listItems.query.mock.lastCall?.[0];
		expect(lastRequest.tab).toBe("waiting");
		expect(lastRequest.prQueue).toBeUndefined();
		expect(lastRequest.prRepository).toBeUndefined();
	});

	it("keeps mixed replies actionable and distinguishes waiting, comments, and open pull request tasks", async () => {
		mockPullRequestProfile();
		const mixed = workItemDetailResponseSchema.parse({
			...detail,
			item: {
				...item,
				id: "mixed-pr",
				source: "pull_request",
				kind: "pr_reply_needed",
				title: "Improve validation",
				reason: "A reply is waiting for you.",
				facet: {
					...examplePrFacet,
					queues: ["needs_my_review"],
					exclusionReason: undefined,
					threadsAwaitingYou: 1,
					threadsAwaitingOthers: 2,
					commentedByMe: true,
					blockers: [{ kind: "open_tasks", summary: "3 open tasks (1 you created)" }],
				},
			},
		});
		const waiting = workItemDetailResponseSchema.parse({
			...mixed,
			item: {
				...mixed.item,
				id: "waiting-pr",
				kind: "pr_waiting_for_replies",
				title: "Clarify the output",
				state: "waiting",
				facet: {
					...mixed.item.facet,
					queues: ["mine", "waiting_for_replies"],
					threadsAwaitingYou: 0,
					blockers: [],
				},
			},
		});
		api.listItems.query.mockResolvedValue(workList(mixed.item, waiting.item));
		api.getItem.query.mockImplementation(async ({ itemId }) => (itemId === waiting.item.id ? waiting : mixed));
		await renderWork();
		await act(async () => findButton("Pull requests")?.click());
		const actionableRow = container.querySelector('[data-work-item-row="mixed-pr"]');
		expect(actionableRow?.textContent).toContain("Reply needed");
		expect(
			[...(actionableRow?.querySelectorAll('[role="img"]') ?? [])].map((icon) => icon.getAttribute("aria-label")),
		).toEqual([
			"3 open tasks (1 you created)",
			"You commented",
			"1 thread needs your reply",
			"2 threads waiting on others",
		]);
		const waitingRow = container.querySelector('[data-work-item-row="waiting-pr"]');
		expect(waitingRow?.textContent).toContain("Waiting for replies");
		expect(waitingRow?.querySelector('[aria-label="1 thread needs your reply"]')).toBeNull();
		const article = container.querySelector('[aria-label="Work item detail"]');
		expect(article?.textContent).toContain("Blockers and discussion");
		expect(article?.textContent).toContain("3 open tasks (1 you created)");
		await act(async () => (waitingRow as HTMLButtonElement | null)?.click());
		expect(container.querySelector('[aria-label="Work item detail"] header')?.textContent).toContain(
			"Waiting for replies",
		);
	});

	it.each([
		["open", "Closed at source"],
		["merged", "Merged"],
		["declined", "Declined"],
	])("ignores old reply and blocker data when the PR is closed with facet state %s", async (facetState, decision) => {
		mockPullRequestProfile();
		const staleReason = "A reply in a discussion you joined is waiting for you.";
		const closed = workItemDetailResponseSchema.parse({
			...detail,
			actions: [
				{
					...action,
					itemId: "closed-pr",
					preview: "Previously proposed PR comment",
					payload: {
						kind: "pr_comment",
						hostId: "host-a",
						namespace: "EX",
						repo: "engine",
						number: 42,
						text: "A comment drafted before this pull request closed.",
						path: null,
						line: null,
						commit: null,
					},
				},
			],
			suggestions: [
				{ ...detail.suggestions[0], itemId: "closed-pr" },
				{
					...detail.suggestions[0],
					id: "review-failed",
					itemId: "closed-pr",
					feature: "pr_review",
					status: "failed",
					basedOnVersion: item.sourceVersion,
					error: "Earlier review failed.",
					output: null,
				},
			],
			why: [staleReason, "You’re a reviewer"],
			item: {
				...item,
				id: "closed-pr",
				source: "pull_request",
				kind: "pr_reply_needed",
				title: "Ingest recent events",
				reason: staleReason,
				sourceClosed: true,
				body: "Original description.",
				taskLinks: [{ projectId: "project", taskId: "task", taskCreatedAt: 1, linkedAt: 2 }],
				facet: {
					...examplePrFacet,
					state: facetState,
					queues: ["recently_closed"],
					exclusionReason: undefined,
					threadsAwaitingYou: 1,
					threadsAwaitingOthers: 2,
					blockers: [{ kind: "open_tasks", summary: "3 open tasks" }],
				},
			},
		});
		api.listItems.query.mockImplementation(async ({ prQueue }) =>
			prQueue === "recently_closed" ? workList(closed.item) : workList(),
		);
		api.getItem.query.mockResolvedValue(closed);
		await renderWork();
		await act(async () => findButton("Pull requests")?.click());
		await selectOption("Pull request queue", "recently_closed");
		const row = container.querySelector('[data-work-item-row="closed-pr"]');
		expect(row?.textContent).toContain(decision);
		expect(row?.closest("li")?.hasAttribute("data-attention")).toBe(false);
		expect([...(row?.querySelectorAll('[role="img"]') ?? [])].map((icon) => icon.getAttribute("aria-label"))).toEqual(
			["Closed at source"],
		);
		const article = container.querySelector('[aria-label="Work item detail"]');
		expect(article?.querySelector("header")?.textContent).toContain(decision);
		expect(article?.textContent).toContain("Original description.");
		for (const stale of [staleReason, "You’re a reviewer", "Needs you", "Reply needed", "3 open tasks"]) {
			expect(row?.textContent).not.toContain(stale);
			expect(article?.textContent).not.toContain(stale);
		}
		for (const label of [
			"Propose review decision",
			"Propose comment",
			"Review and approve",
			"Edit",
			"Draft reply",
			"Summarize",
			"Ask a follow-up",
			"Retry",
		]) {
			expect(findButton(label)).toBeUndefined();
		}
		expect(article?.textContent).toContain("Previously proposed PR comment");
		expect(article?.textContent).toContain("Earlier notes");
		expect(article?.textContent).toContain("Earlier review failed.");
		for (const label of ["Feedback on Summary", "Discard", "Start task", "Link to task", "Open task"]) {
			expect(findButton(label)?.disabled).toBe(false);
		}
	});

	it("leads with a failed check in Needs you but keeps the review exclusion in the Excluded queue", async () => {
		mockPullRequestProfile();
		const reason = "Your pull request is blocked: Required checks failed.";
		const blocked = workItemDetailResponseSchema.parse({
			...detail,
			item: {
				...item,
				id: "blocked-pr",
				source: "pull_request",
				kind: "pr_mine",
				title: "Add missing validation",
				reason,
				facet: {
					...examplePrFacet,
					queues: ["mine", "excluded"],
					blockers: [{ kind: "failed_checks", summary: "Required checks failed." }],
				},
			},
		});
		api.listItems.query.mockResolvedValue(workList(blocked.item));
		api.getItem.query.mockResolvedValue(blocked);
		await renderWork();
		const currentRow = () => container.querySelector('[data-work-item-row="blocked-pr"]');
		const needsYouRow = currentRow();
		expect(needsYouRow?.querySelector(".line-clamp-2")?.textContent).toBe(reason);
		expect(needsYouRow?.textContent?.indexOf(reason)).toBeLessThan(
			needsYouRow?.textContent?.indexOf("Excluded from review") ?? -1,
		);
		expect(needsYouRow?.textContent).toContain(examplePrFacet.exclusionReason);
		const header = container.querySelector('[aria-label="Work item detail"] header');
		expect(header?.querySelector("p.font-ui")?.textContent).toBe(reason);
		await act(async () => findButton("Pull requests")?.click());
		await selectOption("Pull request queue", "excluded");
		expect(currentRow()?.querySelector(".line-clamp-2")).toBeNull();
		expect(currentRow()?.textContent).toContain("Excluded from review");
		expect(currentRow()?.textContent).toContain(examplePrFacet.exclusionReason);
	});

	it("reports incomplete repository coverage separately from a failed queue load", async () => {
		mockPullRequestProfile();
		const health: WorkSourceHealth[] = [
			{
				source: "pull_request",
				status: "incomplete",
				lastSuccessAt: 1,
				lastAttemptAt: 2,
				nextCheckAt: null,
				message: "Two repositories remain in the current scan.",
				prCoverage: { checked: 1, total: 3, open: 4 },
			},
		];
		api.listItems.query.mockResolvedValue({ ...workList(), health });
		api.refresh.mutate.mockResolvedValue({ ok: true });
		await renderWork();
		await act(async () => findButton("Pull requests")?.click());
		const list = container.querySelector('[aria-label="Work list"]');
		const coverage = "1 of 3 repositories covered · 4 open PRs seen this check";
		expect(list?.textContent).toContain(coverage);
		expect(list?.textContent).toContain("No matching items loaded. Some source results may be missing.");
		expect(list?.textContent).toContain("Two repositories remain in the current scan.");
		api.listItems.query.mockRejectedValueOnce(new Error("Disconnected"));
		await act(async () => findButton("Refresh")?.click());
		expect(list?.querySelector('[role="alert"]')?.textContent).toContain("Showing the last loaded results.");
		expect(list?.textContent).toContain(coverage);
	});

	it("allows a long queue reason to wrap without replacing the title or status icons", async () => {
		const reason = "Needs a decision from Alice before the project can be closed and sent to the reviewers.";
		const summary = workItemSummarySchema.parse({
			...item,
			reason,
			unread: true,
			pendingActionCount: 2,
			sourceClosed: true,
			latestSuggestionFeatures: [],
			preview: reason,
		});
		api.listItems.query.mockResolvedValue({ items: [summary], health: [], counts: { needs_you: 1 }, cost: zeroCost });
		await renderWork();
		const row = container.querySelector(`[data-work-item-row="${item.id}"]`);
		const card = row?.closest("li");
		expect(row?.getAttribute("aria-current")).toBe("true");
		expect(card?.getAttribute("data-attention")).toBe("needs_input");
		expect([...(row?.querySelectorAll('[role="img"]') ?? [])].map((icon) => icon.getAttribute("aria-label"))).toEqual(
			["Unread", "2 to approve", "Closed at source"],
		);
		const [metaId, statusId] = row?.getAttribute("aria-describedby")?.split(" ") ?? [];
		const meta = document.getElementById(metaId ?? "");
		expect(meta?.getAttribute("title")).toContain(reason);
		expect(meta?.textContent).toContain(reason);
		expect(meta?.querySelector(".line-clamp-2")?.textContent).toContain(reason);
		expect(meta?.classList.contains("truncate")).toBe(false);
		expect(document.getElementById(row?.getAttribute("aria-labelledby") ?? "")?.textContent).toBe(item.title);
		expect(document.getElementById(statusId ?? "")?.textContent).toBe("Unread · 2 to approve · Closed at source");
	});

	it("keeps a user-resized queue pane when opening another queue", async () => {
		await renderWork();
		const divider = container.querySelector('[role="separator"][aria-label="Resize work list"]')!;
		const widthBefore = Number(divider.getAttribute("aria-valuenow"));
		await act(async () => divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
		expect(Number(divider.getAttribute("aria-valuenow"))).toBeGreaterThan(widthBefore);
		const resized = divider.getAttribute("aria-valuenow");
		await act(async () => findButton("Waiting")?.click());
		expect(
			container.querySelector('[role="separator"][aria-label="Resize work list"]')?.getAttribute("aria-valuenow"),
		).toBe(resized);
	});
	it("previews snoozed work items from the queue filter without marking them seen", async () => {
		api.listItems.query.mockImplementation(async ({ includeSnoozed }) =>
			includeSnoozed ? workList(other.item) : workList(detail.item),
		);
		await renderWork();
		const filter = findButton("Filter work items");
		await act(async () => filter?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
		const snoozed = document.querySelector<HTMLElement>('[role="menuitemcheckbox"]');
		expect(snoozed?.textContent?.trim()).toBe("Show snoozed items");
		expect(snoozed?.getAttribute("aria-checked")).toBe("false");
		await act(async () => snoozed?.click());
		expect(api.listItems.query).toHaveBeenLastCalledWith(expect.objectContaining({ includeSnoozed: true }));
		expect(container.querySelector('[aria-label="Work item detail"] h2')?.textContent).toBe("Contact bob");
		expect(api.markSeen.mutate).not.toHaveBeenCalled();
	});

	it("marks exactly one queue as current and previews its first result without marking it seen", async () => {
		api.listItems.query.mockImplementation(async ({ tab }) =>
			tab === "waiting" ? workList(other.item) : workList(detail.item),
		);
		await renderWork();
		const nav = container.querySelector('[aria-label="Work queues"]');
		expect(nav?.querySelector('[aria-current="page"]')?.textContent).toMatch(/^Needs you/);
		const waiting = findButton("Waiting");
		await act(async () => waiting?.click());
		expect([...(nav?.querySelectorAll('[aria-current="page"]') ?? [])]).toEqual([waiting]);
		expect(container.querySelector('[aria-label="Work item detail"] h2')?.textContent).toBe("Contact bob");
		expect(api.markSeen.mutate).not.toHaveBeenCalled();
	});

	it("shows only configured source queues and refreshes both Alert providers", async () => {
		api.getProfile.query.mockResolvedValue({
			profile: workProfileSettingsSchema.parse({
				id: "profile",
				name: "Example",
				createdAt: 1,
				updatedAt: 1,
				connections: {
					jenkins: [{ id: "jenkins", baseUrl: "https://jenkins.example.com", username: "alice" }],
					pagerduty: {
						apiBaseUrl: "https://api.example.com",
						webUrl: "https://alerts.example.com",
						email: "alice@example.com",
					},
					datadog: { site: "datadoghq.com" },
					outlook: { tenantId: "example.com", clientId: "acme" },
				},
			}),
			credentials: [],
			health: [],
		});
		api.refresh.mutate.mockResolvedValue({ ok: true });
		await renderWork();
		for (const label of ["Messages", "Builds", "Alerts", "Calendar"]) expect(findButton(label)).toBeDefined();
		for (const label of ["Jira", "Pull requests"]) expect(findButton(label)).toBeUndefined();
		await act(async () => findButton("Alerts")?.click());
		expect(api.listItems.query).toHaveBeenLastCalledWith(
			expect.objectContaining({ profileId: "profile", tab: "alerts" }),
		);
		await act(async () => findButton("Refresh")?.click());
		expect(api.refresh.mutate.mock.calls).toEqual([
			[{ profileId: "profile", source: "pagerduty" }],
			[{ profileId: "profile", source: "datadog" }],
		]);
	});

	it("renders Jenkins console output literally and only proposes the rebuild until approval", async () => {
		const build = workItemDetailResponseSchema.parse({
			...detail,
			item: {
				...item,
				source: "jenkins",
				kind: "build_failed",
				url: "http://jenkins.example.com/job/service/42/",
				body: "Error: <script>not markup</script>",
				facet: {
					source: "jenkins",
					hostId: "jenkins",
					jobPath: "team/service",
					jobName: "Service",
					buildNumber: 42,
					result: "FAILURE",
					branch: "main",
					commit: "0123456789",
					prNumber: null,
					culprits: ["alice"],
					causedByMe: true,
					startedAt: 10,
					durationMs: 11,
					failures: ["unit test"],
					failingStreak: 2,
				},
			},
			suggestions: [],
			actions: [],
		});
		const payload = { kind: "jenkins_rebuild", hostId: "jenkins", jobPath: "team/service", buildNumber: 42 } as const;
		const proposed = {
			...action,
			basedOnVersion: "v1",
			preview: "Rebuild Service #42 as alice",
			payload: { ...payload, parameters: { SUITE: "smoke", NOTES: "" } },
		};
		const completed = {
			...proposed,
			id: "previous-build",
			status: "succeeded",
			resultUrl: "http://jenkins.example.com/job/service/41/",
		};
		api.getItem.query.mockResolvedValue(build);
		api.proposeAction.mutate.mockImplementation(async () => {
			api.getItem.query.mockResolvedValue({ ...build, actions: [proposed, completed] });
			return proposed;
		});
		await renderWork();
		expect(container.querySelector("pre")?.textContent).toContain("<script>not markup</script>");
		expect(container.querySelector("pre script")).toBeNull();
		expect(container.textContent).toContain("unit test");
		expect(container.textContent).toContain("http://jenkins.example.com/job/service/42/");
		expect(container.querySelector('a[href^="http:"]')).toBeNull();
		for (const label of ["Start task", "Rebuild"]) {
			expect(
				findButton(label)!.compareDocumentPosition(container.querySelector("pre")!) &
					Node.DOCUMENT_POSITION_FOLLOWING,
			).toBeTruthy();
		}
		await act(async () => findButton("Rebuild")?.click());
		expect(api.proposeAction.mutate).toHaveBeenCalledExactlyOnceWith({
			itemId: item.id,
			payload,
			suggestionId: null,
		});
		expect(api.approveAction.mutate).not.toHaveBeenCalled();
		await act(async () => findButton("Review and approve")?.click());
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain("Rebuild Service #42 as alice");
		expect(dialog?.textContent).toContain("SUITE: smoke");
		expect(dialog?.textContent).toContain("NOTES: (empty)");
		expect(container.textContent).toContain(completed.resultUrl);
		expect(container.querySelector('a[href^="http:"]')).toBeNull();
		await act(async () => findButton("View latest source content", document)?.click());
		expect(dialog?.textContent).toContain("http://jenkins.example.com/job/service/42/");
		expect(dialog?.querySelector('a[href^="http:"]')).toBeNull();
		await act(async () => findButton("Send anyway", document)?.click());
		expect(api.approveAction.mutate).toHaveBeenCalledExactlyOnceWith({
			...reviewedApproval,
			reviewedPreview: proposed.preview,
			acknowledgeSourceChange: true,
		});
	});

	it("routes PagerDuty incident actions through proposals and never offers them for shifts", async () => {
		const incident = workItemDetailResponseSchema.parse({
			...detail,
			item: {
				...item,
				source: "pagerduty",
				kind: "incident_assigned",
				body: "Sample incident",
				facet: {
					source: "pagerduty",
					entity: "incident",
					id: "ACME1",
					incidentNumber: 1,
					status: "triggered",
					urgency: "high",
					serviceId: "web",
					serviceName: "Example API",
					assignees: ["bob"],
					assignedToMe: true,
					escalationPolicy: null,
					createdAt: 10,
					shiftStart: null,
					shiftEnd: null,
					scheduleName: null,
				},
			},
			suggestions: [],
			actions: [],
		});
		api.getItem.query.mockResolvedValue(incident);
		api.proposeAction.mutate.mockResolvedValue(action);
		await renderWork();
		expect(container.textContent).toContain("Example API");
		await act(async () => findButton("Acknowledge")?.click());
		await act(async () => findButton("Resolve")?.click());
		await act(async () => findButton("Add note")?.click());
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Incident note");
		expect(api.proposeAction.mutate.mock.calls.map(([call]) => call.payload)).toEqual([
			{ kind: "pagerduty_acknowledge", incidentId: "ACME1" },
			{ kind: "pagerduty_resolve", incidentId: "ACME1" },
		]);
		expect(api.approveAction.mutate).not.toHaveBeenCalled();
		await act(async () => findButton("Cancel", document)?.click());
		api.getItem.query.mockResolvedValue({
			...incident,
			item: { ...incident.item, facet: { ...incident.item.facet, assignedToMe: false } },
		});
		await act(async () => findButton("Refresh")?.click());
		expect(findButton("Acknowledge")).toBeUndefined();
		expect(findButton("Resolve")).toBeUndefined();
		expect(findButton("Add note")).toBeDefined();
		api.getItem.query.mockResolvedValue({
			...incident,
			item: {
				...incident.item,
				kind: "oncall_shift",
				facet: {
					...incident.item.facet,
					entity: "oncall",
					status: "ended",
					scheduleName: "Example rotation",
					shiftStart: 10,
					shiftEnd: 10000,
				},
			},
		});
		await act(async () => findButton("Refresh")?.click());
		expect(container.textContent).toContain("Example rotation");
		expect(container.textContent).toContain("Ended");
		for (const label of ["Acknowledge", "Resolve", "Add note"]) expect(findButton(label)).toBeUndefined();
	});

	it("opens only secure meeting links and requests a meeting prep brief", async () => {
		const meeting = workItemDetailResponseSchema.parse({
			...detail,
			item: {
				...item,
				source: "outlook",
				kind: "meeting",
				facet: {
					source: "outlook",
					entity: "event",
					id: "meeting",
					conversationId: null,
					from: null,
					receivedAt: null,
					importance: "normal",
					isRead: false,
					flagged: false,
					categories: [],
					matchedRuleId: null,
					start: 100,
					end: 200,
					organizer: "alice@example.com",
					attendeeCount: 2,
					location: "Example room",
					onlineMeetingUrl: "https://meet.example.com/demo",
					responseStatus: "accepted",
				},
			},
			actions: [],
			suggestions: [
				{
					...detail.suggestions[0],
					feature: "meeting_prep",
					basedOnVersion: item.sourceVersion,
					output: {
						feature: "meeting_prep",
						brief: "Review the rollout plan.",
						questions: ["Who will test the change?"],
						relatedItemIds: [],
					},
				},
			],
		});
		api.getItem.query.mockResolvedValue(meeting);
		api.requestSuggestion.mutate.mockResolvedValue(meeting.suggestions[0]);
		await renderWork();
		const link = container.querySelector<HTMLAnchorElement>('a[aria-label="Join meeting on meet.example.com"]');
		expect(link?.href).toBe("https://meet.example.com/demo");
		expect(link?.target).toBe("_blank");
		expect(link?.textContent).toContain("meet.example.com");
		expect(container.textContent).toContain("Review the rollout plan.");
		expect(container.textContent).toContain("Who will test the change?");
		await act(async () => findButton("Prepare for meeting")?.click());
		expect(api.requestSuggestion.mutate).toHaveBeenCalledWith(
			expect.objectContaining({ itemId: item.id, feature: "meeting_prep" }),
		);
		api.getItem.query.mockResolvedValue({
			...meeting,
			item: { ...meeting.item, facet: { ...meeting.item.facet, onlineMeetingUrl: "http://meet.example.com/demo" } },
		});
		await act(async () => findButton("Refresh")?.click());
		expect(container.querySelector('a[aria-label^="Join meeting"]')).toBeNull();
	});

	it("shows Datadog alert groups and Outlook mail metadata without offering writes", async () => {
		const monitor = workItemDetailResponseSchema.parse({
			...detail,
			item: {
				...item,
				source: "datadog",
				kind: "monitor_alert",
				facet: {
					source: "datadog",
					monitorId: 42,
					monitorName: "Example latency",
					monitorType: "query alert",
					state: "Alert",
					priority: 2,
					tags: ["team:platform"],
					groups: [{ name: "host:web-1", status: "Alert" }],
					lastTriggeredAt: 10,
					muted: false,
				},
			},
			actions: [],
			suggestions: [],
		});
		api.getItem.query.mockResolvedValue(monitor);
		await renderWork();
		for (const fact of ["P2", "host:web-1 · Alert", "team:platform"]) expect(container.textContent).toContain(fact);
		expect(container.querySelector('[aria-label="Proposed actions"]')).toBeNull();

		const mail = workItemDetailResponseSchema.parse({
			...detail,
			item: {
				...item,
				source: "outlook",
				kind: "mail",
				facet: {
					source: "outlook",
					entity: "mail",
					id: "mail",
					conversationId: null,
					from: { name: "Alice", address: "alice@example.com" },
					sender: { name: "Bob", address: "bob@mail.example.com" },
					externalSender: true,
					receivedAt: 10,
					importance: "high",
					isRead: false,
					flagged: true,
					categories: [],
					matchedRuleId: null,
					start: null,
					end: null,
					organizer: null,
					attendeeCount: null,
					location: null,
					onlineMeetingUrl: null,
					responseStatus: null,
				},
			},
			actions: [],
			suggestions: [],
		});
		api.getItem.query.mockResolvedValue(mail);
		await act(async () => findButton("Refresh")?.click());
		for (const fact of [
			"Bob <bob@mail.example.com> on behalf of Alice <alice@example.com>",
			"External sender",
			"Received",
			"High",
			"Flagged",
		])
			expect(container.textContent).toContain(fact);
		expect(container.querySelector('[aria-label="Proposed actions"]')).toBeNull();
		expect(findButton("Prepare for meeting")).toBeUndefined();
	});

	it("opens the selected work item, renders source text literally, and labels outdated notes", async () => {
		await renderWork();
		expect(container.textContent).toContain("Earlier notes");
		expect(container.textContent).toContain("Out of date");
		expect(container.textContent).toContain("<img src=x onerror=alert(1)>");
		expect(container.querySelector("img")).toBeNull();
		expect(findButton("Messages")).toBeUndefined();
		const row = findButton(/Contact bob/);
		expect(row).toBeDefined();
		await act(async () => row?.click());
		expect(container.querySelector('[aria-label="Work item detail"] h2')?.textContent).toBe("Contact bob");
		expect(api.getItem.query).toHaveBeenLastCalledWith({ itemId: "acme-2" });
		expect(api.markSeen.mutate).toHaveBeenCalledWith({ itemId: "acme-2", attentionVersion: "v2" });
	});

	it.each(["row", "detail"])("keeps the wide preview unread until interaction with its %s", async (target) => {
		api.listItems.query.mockResolvedValue(workList(other.item));
		await renderWork();
		const heading = container.querySelector<HTMLElement>('[aria-label="Work item detail"] h2');
		const row = findButton(/Contact bob/);
		expect(heading?.textContent).toBe("Contact bob");
		expect(row?.querySelector('[aria-label="Unread"]')).not.toBeNull();
		await act(async () => row?.focus());
		expect(api.markSeen.mutate).not.toHaveBeenCalled();
		await act(async () => (target === "row" ? row : heading)?.click());
		expect(api.markSeen.mutate).toHaveBeenCalledExactlyOnceWith({ itemId: "acme-2", attentionVersion: "v2" });
	});

	it("opens and marks the destination of wide keyboard navigation, not the original preview", async () => {
		const firstUnread = { ...detail, item: { ...detail.item, unread: true } };
		api.listItems.query.mockResolvedValue(workList(firstUnread.item, other.item));
		api.getItem.query.mockImplementation(async ({ itemId }) => (itemId === other.item.id ? other : firstUnread));
		await renderWork();
		const first = findButton(/Check the queue/);
		await act(async () => {
			first?.focus();
			first?.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
		});
		expect(document.activeElement).toBe(findButton(/Contact bob/));
		expect(container.querySelector('[aria-label="Work item detail"] h2')?.textContent).toBe("Contact bob");
		expect(api.markSeen.mutate).toHaveBeenCalledExactlyOnceWith({ itemId: "acme-2", attentionVersion: "v2" });
	});

	it("does not acknowledge a newly polled attention version until another explicit interaction", async () => {
		vi.useFakeTimers();
		try {
			api.listItems.query.mockResolvedValue(workList(other.item));
			api.getItem.query
				.mockResolvedValueOnce({ ...other, item: { ...other.item, attentionVersion: "attention-1" } })
				.mockResolvedValue({ ...other, item: { ...other.item, attentionVersion: "attention-2" } });
			await renderWork();
			await act(async () => findButton(/Contact bob/)?.click());
			expect(api.markSeen.mutate).toHaveBeenCalledExactlyOnceWith({
				itemId: "acme-2",
				attentionVersion: "attention-1",
			});
			await act(async () => vi.advanceTimersByTimeAsync(10_000));
			expect(api.getItem.query).toHaveBeenCalledTimes(2);
			expect(api.markSeen.mutate).toHaveBeenCalledTimes(1);
			const start = findButton("Start task");
			await act(async () => start?.focus());
			expect(api.markSeen.mutate).toHaveBeenCalledTimes(1);
			await act(async () => start?.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true })));
			expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe("Snooze item");
			expect(api.markSeen.mutate).toHaveBeenLastCalledWith({ itemId: "acme-2", attentionVersion: "attention-2" });
			await act(async () => vi.advanceTimersByTimeAsync(10_000));
			expect(api.markSeen.mutate).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("cancels a pending acknowledgement when the queue changes before the item loads", async () => {
		let resolve!: (value: typeof other) => void;
		const pending = new Promise<typeof other>((done) => {
			resolve = done;
		});
		api.getItem.query.mockImplementation(async ({ itemId }) => (itemId === other.item.id ? pending : detail));
		api.listItems.query.mockImplementation(async ({ tab }) =>
			tab === "waiting" ? workList(other.item) : workList(detail.item, other.item),
		);
		await renderWork();
		await act(async () => findButton(/Contact bob/)?.click());
		expect(container.textContent).toContain("Loading work item…");
		await act(async () => findButton("Waiting")?.click());
		await act(async () => resolve(other));
		expect(container.querySelector('[aria-label="Work item detail"] h2')?.textContent).toBe("Contact bob");
		expect(api.markSeen.mutate).not.toHaveBeenCalled();
	});

	it("does not carry acknowledgement intent or deduplication into a new profile", async () => {
		const secondaryProfile = { id: "secondary", name: "Second profile", paused: false, needsYouCount: 1 };
		const secondary = { ...other, item: { ...other.item, profileId: secondaryProfile.id } };
		const profiles = [...state.profiles, secondaryProfile];
		api.listItems.query.mockImplementation(async ({ profileId }) =>
			workList(profileId === secondaryProfile.id ? secondary.item : other.item),
		);
		await renderWork(undefined, { ...state, profiles });
		await act(async () => findButton(/Contact bob/)?.click());
		expect(api.markSeen.mutate).toHaveBeenCalledOnce();
		api.getItem.query.mockResolvedValue(secondary);
		await renderWork(undefined, { ...state, profiles, activeProfileId: secondaryProfile.id });
		expect(getSelect("Work profile").value).toBe(secondaryProfile.id);
		expect(container.querySelector('[aria-label="Work item detail"] h2')?.textContent).toBe("Contact bob");
		expect(api.markSeen.mutate).toHaveBeenCalledOnce();
		await act(async () => findButton(/Contact bob/)?.click());
		expect(api.markSeen.mutate).toHaveBeenCalledTimes(2);
	});

	it("opens the notification’s item outside the current queue or active profile, including on a narrow screen", async () => {
		const measure = vi
			.spyOn(HTMLElement.prototype, "getBoundingClientRect")
			.mockReturnValue(new DOMRect(0, 0, 390, 600));
		try {
			api.listItems.query.mockImplementation(async () => ({
				items: [],
				counts: {},
				health: [],
				revision: 1,
				cost: zeroCost,
			}));
			api.getItem.query.mockResolvedValue({ ...other, item: { ...other.item, profileId: "secondary" } });
			await renderWork(
				{ profileId: "secondary", itemId: "acme-2" },
				{
					...state,
					profiles: [
						...state.profiles,
						{ id: "secondary", name: "Second profile", paused: false, needsYouCount: 0 },
					],
				},
			);
			expect(getSelect("Work profile").value).toBe("secondary");
			expect(container.querySelector('[aria-label="Work item detail"] h2')?.textContent).toBe("Contact bob");
			expect(api.getItem.query).toHaveBeenCalledExactlyOnceWith({ itemId: "acme-2" });
			expect(api.markSeen.mutate).not.toHaveBeenCalled();
			await act(async () => container.querySelector<HTMLElement>('[aria-label="Work item detail"] h2')?.click());
			expect(api.markSeen.mutate).toHaveBeenCalledExactlyOnceWith({ itemId: "acme-2", attentionVersion: "v2" });
		} finally {
			measure.mockRestore();
		}
	});

	it("unlinks only the displayed task creation identity", async () => {
		const link = { projectId: "example", taskId: "task", taskCreatedAt: 42 };
		api.getItem.query.mockResolvedValue({
			...detail,
			item: { ...detail.item, taskLinks: [{ ...link, linkedAt: 99 }] },
		});
		api.unlinkTask.mutate.mockResolvedValue(detail);
		await renderWork();
		await act(async () => findButton("Unlink")?.click());
		expect(api.unlinkTask.mutate).toHaveBeenCalledExactlyOnceWith({ itemId: item.id, ...link });
	});

	it("sends no approval until the user confirms a preview with the full text and destination", async () => {
		await renderWork();
		const review = findButton("Review and approve");
		expect(review).toBeDefined();
		expect(api.approveAction.mutate).not.toHaveBeenCalled();
		await act(async () => review?.click());
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.querySelector("h2")?.textContent).toBe("Review and approve");
		expect([...(dialog?.querySelectorAll("dd") ?? [])].map((field) => field.textContent)).toEqual([
			"ACME-1",
			exactText,
		]);
		expect(api.approveAction.mutate).not.toHaveBeenCalled();
		await act(async () => {
			if (dialog) findButton("Approve this action", dialog)?.click();
		});
		expect(api.approveAction.mutate).toHaveBeenCalledExactlyOnceWith(reviewedApproval);
	});

	it("shows the latest content and sends a source-change acknowledgement only after Send anyway", async () => {
		api.getItem.query.mockResolvedValue({
			...detail,
			item: { ...detail.item, sourceVersion: "v3", body: "Bob updated the issue." },
			actionReviewVersion: "3".repeat(64),
		});
		await renderWork();
		await act(async () => findButton("Review and approve")?.click());
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain("The conversation or source changed after this was drafted.");
		expect(findButton("Approve this action", document)).toBeUndefined();
		expect(api.approveAction.mutate).not.toHaveBeenCalled();
		await act(async () => findButton("View latest source content", document)?.click());
		const latest = dialog?.querySelector('[aria-label="Latest source content"]');
		expect(latest?.textContent).toContain("Bob updated the issue.");
		expect(document.activeElement).toBe(latest);
		expect(api.approveAction.mutate).not.toHaveBeenCalled();
		await act(async () => findButton("Send anyway", document)?.click());
		expect(api.approveAction.mutate).toHaveBeenCalledExactlyOnceWith({
			...reviewedApproval,
			reviewedSourceVersion: "3".repeat(64),
			acknowledgeSourceChange: true,
		});
	});

	it("invalidates expanded review when a complete PR sync fills in comments at the same head and timestamp", async () => {
		const approve = vi.fn();
		const show = (complete: boolean) =>
			render(
				<WorkActionApproval
					reviewed={action}
					detail={workItemDetailResponseSchema.parse({
						...detail,
						actionReviewVersion: (complete ? "4" : "3").repeat(64),
						item: {
							...item,
							source: "pull_request",
							kind: "pr_tracked",
							facet: examplePrFacet,
							messages: complete
								? [
										{
											id: "inline",
											text: "Please wait!",
											author: "Bob",
											authorId: "bob",
											fromMe: false,
											at: item.sourceUpdatedAt,
										},
									]
								: [],
						},
					})}
					onApprove={approve}
					onClose={vi.fn()}
					onRefreshItem={vi.fn()}
				/>,
			);
		await show(false);
		await act(async () => findButton("View latest source content", document)?.click());
		expect(findButton("Send anyway", document)?.disabled).toBe(false);
		await show(true);
		expect(findButton("Send anyway", document)?.disabled).toBe(true);
		await act(async () => findButton("Send anyway", document)?.click());
		expect(approve).not.toHaveBeenCalled();
		await act(async () => findButton("View latest source content", document)?.click());
		expect(document.querySelector('[aria-label="Latest source content"]')?.textContent).toContain("Please wait!");
		await act(async () => findButton("Send anyway", document)?.click());
		expect(approve).toHaveBeenCalledExactlyOnceWith({
			...reviewedApproval,
			reviewedSourceVersion: "4".repeat(64),
			acknowledgeSourceChange: true,
		});
	});

	it("reviews the waiting origin again if a second sync beats Send anyway to the server", async () => {
		const waiting = (sourceVersion: string) =>
			workItemDetailResponseSchema.parse({
				...detail,
				item: {
					...item,
					source: "waiting",
					kind: "waiting",
					facet: { source: "waiting", askedOf: null, followUpAt: null, originItemId: "origin" },
				},
				waitingOrigin: { ...item, id: "origin", sourceVersion, body: `Origin ${sourceVersion}` },
				actionReviewVersion: sourceVersion.slice(1).repeat(64),
			});
		api.getItem.query.mockResolvedValueOnce(waiting("v3")).mockResolvedValue(waiting("v4"));
		api.approveAction.mutate.mockRejectedValueOnce(
			Object.assign(new TRPCClientError("Source changed"), { data: { code: "CONFLICT" } }),
		);
		await renderWork();
		await act(async () => findButton("Review and approve")?.click());
		const confirmed = { ...reviewedApproval, reviewedTargetId: "origin", acknowledgeSourceChange: true };
		for (const version of ["v3", "v4"]) {
			expect(findButton("Send anyway", document)?.disabled).toBe(true);
			await act(async () => findButton("View latest source content", document)?.click());
			expect(document.querySelector('[aria-label="Latest source content"]')?.textContent).toContain(
				`Origin ${version}`,
			);
			await act(async () => findButton("Send anyway", document)?.click());
			expect(api.approveAction.mutate).toHaveBeenLastCalledWith({
				...confirmed,
				reviewedSourceVersion: version.slice(1).repeat(64),
			});
		}
		expect(api.approveAction.mutate).toHaveBeenCalledTimes(2);
	});

	it("reloads the item on an approval conflict and does not retry until Send anyway is clicked", async () => {
		api.approveAction.mutate.mockRejectedValueOnce(
			Object.assign(new TRPCClientError("Source changed"), { data: { code: "CONFLICT" } }),
		);
		api.getItem.query.mockResolvedValueOnce(detail).mockResolvedValue({
			...detail,
			item: { ...detail.item, sourceVersion: "v3", body: "New source after review opened." },
			actionReviewVersion: "3".repeat(64),
		});
		await renderWork();
		await act(async () => findButton("Review and approve")?.click());
		await act(async () => findButton("Approve this action", document)?.click());
		expect(api.getItem.query).toHaveBeenCalledTimes(2);
		expect(api.approveAction.mutate).toHaveBeenCalledExactlyOnceWith(reviewedApproval);
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
			"The conversation or source changed after this was drafted.",
		);
		await act(async () => findButton("View latest source content", document)?.click());
		expect(document.querySelector('[aria-label="Latest source content"]')?.textContent).toContain(
			"New source after review opened.",
		);
		await act(async () => findButton("Send anyway", document)?.click());
		expect(api.approveAction.mutate).toHaveBeenNthCalledWith(2, {
			...reviewedApproval,
			reviewedSourceVersion: "3".repeat(64),
			acknowledgeSourceChange: true,
		});
	});

	it("does not let a source change override a concurrently replaced proposal", async () => {
		api.approveAction.mutate.mockRejectedValueOnce(
			Object.assign(new TRPCClientError("Changed proposal"), { data: { code: "CONFLICT" } }),
		);
		api.getItem.query.mockResolvedValueOnce(detail).mockResolvedValue({
			...detail,
			item: { ...detail.item, sourceVersion: "v3" },
			actionReviewVersion: "3".repeat(64),
			actions: [{ ...action, payloadHash: "2".repeat(64) }],
		});
		await renderWork();
		await act(async () => findButton("Review and approve")?.click());
		await act(async () => findButton("Approve this action", document)?.click());
		const send = findButton("Send anyway", document);
		expect(send?.disabled).toBe(true);
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
			"This proposal changed or is no longer available.",
		);
		await act(async () => send?.click());
		expect(api.approveAction.mutate).toHaveBeenCalledOnce();
	});

	it("does not offer a source-change override for pull request review status", async () => {
		const approve = vi.fn().mockResolvedValue(undefined);
		const reviewAction: WorkAction = {
			...action,
			basedOnVersion: "head-commit",
			payload: {
				kind: "pr_review_status",
				hostId: "git",
				namespace: "ACME",
				repo: "example",
				number: 12,
				status: "approved",
				commit: "head-commit",
			},
		};
		await render(
			<WorkActionApproval
				reviewed={reviewAction}
				detail={{ ...detail, actions: [reviewAction] }}
				onApprove={approve}
				onClose={vi.fn()}
				onRefreshItem={vi.fn()}
			/>,
		);
		expect(findButton("Send anyway", document)).toBeUndefined();
		expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("changed after this was drafted");
		await act(async () => findButton("Approve this action", document)?.click());
		expect(approve).toHaveBeenCalledExactlyOnceWith(reviewedApproval);
	});

	it("refuses to confirm if the reviewed proposal was concurrently replaced", async () => {
		const approve = vi.fn();
		await render(
			<WorkActionApproval
				reviewed={action}
				detail={{ ...detail, actions: [{ ...action, payloadHash: "2".repeat(64) }] }}
				onRefreshItem={vi.fn()}
				onApprove={approve}
				onClose={vi.fn()}
			/>,
		);
		const button = findButton("Approve this action", document);
		expect(button?.disabled).toBe(true);
		await act(async () => button?.click());
		expect(approve).not.toHaveBeenCalled();
	});
	it("locks the proposal while saving and unlocks it on failure", async () => {
		let failSave!: (error: Error) => void;
		api.updateAction.mutate.mockReturnValueOnce(
			new Promise((_, reject) => {
				failSave = reject;
			}),
		);
		await renderWork();
		await act(async () => findButton("Edit")?.click());
		const field = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea');
		await act(async () => findButton("Save proposal", document)?.click());
		expect(field?.disabled).toBe(true);
		await act(async () => failSave(new Error("Save failed")));
		expect(field?.disabled).toBe(false);
	});

	it("refreshes an edit conflict without discarding the typed draft", async () => {
		api.updateAction.mutate.mockRejectedValue(
			Object.assign(new TRPCClientError("Changed elsewhere"), { data: { code: "CONFLICT" } }),
		);
		await renderWork();
		await act(async () => findButton("Edit")?.click());
		const field = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea');
		expect(field).not.toBeNull();
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, "My draft remains");
			field?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => findButton("Save proposal", document)?.click());
		expect(api.updateAction.mutate).toHaveBeenCalledExactlyOnceWith({
			actionId: action.id,
			expectedPayloadHash: action.payloadHash,
			payload: { ...action.payload, text: "My draft remains" },
		});
		expect(field?.value).toBe("My draft remains");
		expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain(
			"Your draft is still here",
		);
		expect(api.getItem.query).toHaveBeenCalledTimes(2);
	});

	it("moves focus to the new narrow-list row without marking it seen until opening detail", async () => {
		const measure = vi
			.spyOn(HTMLElement.prototype, "getBoundingClientRect")
			.mockImplementation(() => new DOMRect(0, 0, 390, 600));
		try {
			await renderWork();
			const first = findButton(/Check the queue/);
			const second = findButton(/Contact bob/);
			await act(async () => {
				first?.focus();
				first?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "j" }));
			});
			expect(document.activeElement).toBe(second);
			expect(api.markSeen.mutate).not.toHaveBeenCalled();
			await act(async () => second?.click());
			const detail = container.querySelector('[aria-label="Work item detail"]');
			expect(detail?.querySelector("h2")?.textContent).toBe("Contact bob");
			expect(document.activeElement?.contains(detail)).toBe(true);
			expect(api.markSeen.mutate).toHaveBeenCalledExactlyOnceWith({ itemId: "acme-2", attentionVersion: "v2" });
			const back = findButton("Work list");
			expect(back).toBeDefined();
			await act(async () => back?.click());
			expect(document.activeElement).toBe(second);
			expect(findButton("Work list")).toBeUndefined();
		} finally {
			measure.mockRestore();
		}
	});

	it("keeps the inbox summary through a pending and failed read, but honors a successful empty response", async () => {
		vi.useFakeTimers();
		try {
			let failRead!: (error: Error) => void;
			api.listItems.query.mockResolvedValue({ ...workList(), dailySummary });
			api.listSuggestions.query
				.mockReturnValueOnce(
					new Promise((_, reject) => {
						failRead = reject;
					}),
				)
				.mockResolvedValueOnce({ suggestions: [] })
				.mockRejectedValue(new Error("offline"));
			await renderWork();
			await act(async () => findButton("Daily summary")?.click());
			expect(api.listSuggestions.query).toHaveBeenCalledExactlyOnceWith({
				profileId: "profile",
				itemId: null,
				feature: "daily_summary",
				limit: 1,
			});
			expect(container.textContent).toContain("Review the release today");
			await act(async () => failRead(new Error("offline")));
			expect(container.textContent).toContain("Review the release today");
			expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not refresh");
			await act(async () => findButton("Retry")?.click());
			expect(container.textContent).toContain("No summary prepared yet.");
			expect(container.textContent).not.toContain("Review the release today");
			await act(async () => vi.advanceTimersByTimeAsync(10_000));
			expect(api.listSuggestions.query).toHaveBeenCalledTimes(3);
			expect(api.listItems.query).toHaveBeenCalledOnce();
			expect(container.textContent).not.toContain("Review the release today");
		} finally {
			vi.useRealTimers();
		}
	});

	function deferDailySummaryRequest() {
		let finishRequest!: (result: WorkSuggestion) => void;
		api.requestSuggestion.mutate.mockReturnValue(
			new Promise<WorkSuggestion>((resolve) => {
				finishRequest = resolve;
			}),
		);
		return finishRequest;
	}

	it("keeps the completed inbox summary when a pending request settles after leaving Daily summary", async () => {
		const finishRequest = deferDailySummaryRequest();
		let finishInbox!: (result: ReturnType<typeof workList> & { dailySummary: WorkSuggestion }) => void;
		const queued: WorkSuggestion = { ...dailySummary, status: "queued", output: null };
		api.listItems.query.mockResolvedValueOnce(workList()).mockReturnValueOnce(
			new Promise((resolve) => {
				finishInbox = resolve;
			}),
		);
		api.listSuggestions.query.mockResolvedValueOnce({ suggestions: [] }).mockResolvedValue({ suggestions: [queued] });
		await renderWork();
		await act(async () => findButton("Daily summary")?.click());
		await act(async () => findButton("Prepare daily summary")?.click());
		await act(async () => findButton("Back to queues")?.click());
		await act(async () => finishRequest(queued));
		await act(async () => finishInbox({ ...workList(), dailySummary }));
		api.listSuggestions.query.mockRejectedValue(new Error("offline"));
		await act(async () => findButton("Daily summary")?.click());
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not refresh");
		expect(container.textContent).toContain("Review the release today");
		expect(findButton("Prepare daily summary")?.disabled).toBe(false);
		expect(api.listSuggestions.query).toHaveBeenCalledTimes(2);
	});

	it("waits until visible to refresh a request that finishes while hidden", async () => {
		const visibility = vi.spyOn(document, "visibilityState", "get");
		try {
			const finishRequest = deferDailySummaryRequest();
			api.listSuggestions.query
				.mockResolvedValueOnce({ suggestions: [] })
				.mockResolvedValue({ suggestions: [dailySummary] });
			await renderWork();
			await act(async () => findButton("Daily summary")?.click());
			await act(async () => findButton("Prepare daily summary")?.click());
			visibility.mockReturnValue("hidden");
			await act(async () => document.dispatchEvent(new Event("visibilitychange")));
			await act(async () => finishRequest({ ...dailySummary, status: "queued", output: null }));
			expect(api.listSuggestions.query).toHaveBeenCalledOnce();
			expect(container.textContent).toContain("Queued");
			visibility.mockReturnValue("visible");
			await act(async () => document.dispatchEvent(new Event("visibilitychange")));
			expect(api.listSuggestions.query).toHaveBeenCalledTimes(2);
			expect(container.textContent).toContain("Review the release today");
			expect(findButton("Prepare daily summary")?.disabled).toBe(false);
		} finally {
			visibility.mockRestore();
		}
	});

	it("keeps the latest daily summary while hidden and resumes only its polling on return", async () => {
		vi.useFakeTimers();
		const visibility = vi.spyOn(document, "visibilityState", "get");
		const changeVisibility = async (state: DocumentVisibilityState) => {
			visibility.mockReturnValue(state);
			await act(async () => document.dispatchEvent(new Event("visibilitychange")));
		};
		try {
			api.listItems.query.mockResolvedValue({ ...workList(), dailySummary });
			const queued = { ...dailySummary, id: "daily-2", createdAt: 20, status: "queued", output: null };
			const completed = {
				...queued,
				status: "succeeded",
				output: { feature: "daily_summary", markdown: "Release approved" },
			};
			api.requestSuggestion.mutate.mockResolvedValue(queued);
			api.listSuggestions.query
				.mockResolvedValueOnce({ suggestions: [dailySummary] })
				.mockResolvedValueOnce({ suggestions: [dailySummary] })
				.mockRejectedValueOnce(new Error("offline"))
				.mockResolvedValueOnce({ suggestions: [completed] })
				.mockRejectedValue(new Error("offline"));
			await renderWork();
			await act(async () => findButton("Daily summary")?.click());
			await act(async () => findButton("Prepare daily summary")?.click());
			expect(findButton("Prepare daily summary")?.disabled).toBe(true);
			expect(container.textContent).toContain("Queued");
			await changeVisibility("hidden");
			await act(async () => vi.advanceTimersByTimeAsync(20_000));
			expect(api.listSuggestions.query).toHaveBeenCalledTimes(2);
			expect(container.textContent).toContain("Queued");
			await changeVisibility("visible");
			expect(api.listSuggestions.query).toHaveBeenCalledTimes(3);
			expect(container.textContent).toContain("Queued");
			await act(async () => vi.advanceTimersByTimeAsync(10_000));
			expect(findButton("Prepare daily summary")?.disabled).toBe(false);
			expect(container.textContent).toContain("Release approved");
			await changeVisibility("hidden");
			await changeVisibility("visible");
			expect(api.listSuggestions.query).toHaveBeenCalledTimes(5);
			expect(container.textContent).toContain("Release approved");
			expect(container.textContent).not.toContain("Review the release today");
			expect(api.listItems.query).toHaveBeenCalledOnce();
		} finally {
			visibility.mockRestore();
			vi.useRealTimers();
		}
	});

	it("does not carry a loaded daily summary into a different profile", async () => {
		const secondary = { id: "secondary", name: "Second profile", paused: false, needsYouCount: 0 };
		api.listItems.query.mockResolvedValue(workList());
		api.listSuggestions.query
			.mockResolvedValueOnce({ suggestions: [dailySummary] })
			.mockRejectedValue(new Error("offline"));
		await renderWork();
		await act(async () => findButton("Daily summary")?.click());
		expect(container.textContent).toContain("Review the release today");
		await renderWork(undefined, {
			...state,
			activeProfileId: secondary.id,
			profiles: [...state.profiles, secondary],
		});
		await act(async () => findButton("Daily summary")?.click());
		expect(api.listSuggestions.query).toHaveBeenLastCalledWith(expect.objectContaining({ profileId: secondary.id }));
		expect(container.textContent).not.toContain("Review the release today");
		expect(container.textContent).not.toContain("No summary prepared yet.");
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not load");
	});

	it("keeps executing actions usable after a failed history poll and recovers on retry", async () => {
		vi.useFakeTimers();
		try {
			api.actionHistory.query
				.mockResolvedValueOnce({ actions: [{ ...action, status: "executing" }] })
				.mockRejectedValueOnce(new Error("offline"))
				.mockResolvedValue({ actions: [{ ...action, status: "succeeded" }] });
			await renderWork();
			await act(async () => findButton("Action history")?.click());
			await act(async () => vi.advanceTimersByTimeAsync(10_000));
			expect(container.textContent).toContain("Sending…");
			expect(findButton("Open work item")?.disabled).toBe(false);
			expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not refresh");
			await act(async () => findButton("Retry")?.click());
			expect(api.actionHistory.query).toHaveBeenCalledTimes(3);
			expect(container.querySelector('[role="alert"]')).toBeNull();
			expect(container.textContent).toContain("Completed");
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([undefined, 0, 2])("shows the action quarantine notice only for a positive count (%s)", async (count) => {
		api.actionHistory.query.mockResolvedValue({ actions: [], quarantinedCount: count });
		await renderWork();
		await act(async () => findButton("Action history")?.click());
		const history = container.querySelector('[aria-label="Action history"]');
		expect(history?.textContent).toContain("No actions recorded.");
		if (count) {
			expect(history?.querySelector('[role="status"]')?.textContent).toBe(
				"2 damaged action records were set aside; they were not sent again.",
			);
		} else expect(history?.querySelector('[role="status"]')).toBeNull();
	});

	it("polls executing action history without continuing to poll inbox items", async () => {
		vi.useFakeTimers();
		try {
			api.actionHistory.query
				.mockResolvedValueOnce({ actions: [{ ...action, status: "executing" }] })
				.mockResolvedValue({ actions: [{ ...action, status: "succeeded" }] });
			await renderWork();
			await act(async () => findButton("Action history")?.click());
			expect(container.textContent).toContain("Sending…");
			await act(async () => vi.advanceTimersByTimeAsync(10_000));
			expect(container.textContent).toContain("Completed");
			await act(async () => vi.advanceTimersByTimeAsync(10_000));
			expect(api.actionHistory.query).toHaveBeenCalledTimes(2);
			expect(api.listItems.query).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});
});

function WorkRail({ enabled }: { enabled: boolean }) {
	const work = useWorkState(enabled);
	return (
		<DetailToolbar
			activeMainView="board"
			activeSidebar={null}
			onMainViewChange={vi.fn()}
			onSidebarChange={vi.fn()}
			hasSelectedTask={false}
			allTasksAttentionCount={0}
			allTasksUnreadReviewCount={0}
			allTasksHasUrgent={false}
			workNeedsYouCount={work.state?.profiles[0]?.needsYouCount}
		/>
	);
}

describe("optional Work toolbar", () => {
	it("is hidden and does not query a disabled feature", async () => {
		await render(<WorkRail enabled={false} />);
		expect(findButton("Work")).toBeUndefined();
		expect(api.getState.query).not.toHaveBeenCalled();
	});

	it("shows the needs-you badge only after runtime support is confirmed", async () => {
		await render(<WorkRail enabled />);
		const description = findButton("Work")?.getAttribute("aria-describedby");
		expect(document.getElementById(description ?? "")?.textContent).toBe("2 work items need you");
		expect(findButton("Work")?.textContent).toBe("Work");
		expect(findButton("Work")?.querySelector("span.bg-status-orange")).not.toBeNull();
		await render(<WorkRail enabled={false} />);
		expect(findButton("Work")).toBeUndefined();
	});

	it("shows no attention dot or count description at zero", async () => {
		api.getState.query.mockResolvedValue({ ...state, profiles: [{ ...state.profiles[0], needsYouCount: 0 }] });
		await render(<WorkRail enabled />);
		expect(findButton("Work")).toBeDefined();
		expect(findButton("Work")?.hasAttribute("aria-describedby")).toBe(false);
		expect(findButton("Work")?.querySelector(".bg-status-orange")).toBeNull();
	});

	it("stays hidden on a runtime without the Work router and stops polling", async () => {
		api.getState.query.mockRejectedValue(
			Object.assign(new TRPCClientError("No procedure found"), { data: { code: "NOT_FOUND" } }),
		);
		await render(<WorkRail enabled />);
		expect(findButton("Work")).toBeUndefined();
		await render(<WorkRail enabled={false} />);
		await render(<WorkRail enabled />);
		expect(api.getState.query).toHaveBeenCalledOnce();
	});
});
