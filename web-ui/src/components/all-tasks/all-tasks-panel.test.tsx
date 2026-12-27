import { type RuntimeUiPreferencesPatch, resolveTaskCardColor } from "@runtime-contract";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AllTasksEntry } from "@/hooks/inbox/all-tasks-projection";
import type { StartingActivityTask } from "@/hooks/inbox/starting-activity-store";
import { AllTasksProvider, useAllTasksContext } from "@/providers/all-tasks-provider";
import type { RuntimeProjectNotificationStateMap } from "@/runtime/runtime-notification-projects";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { LocalStorageKey } from "@/storage/local-storage-store";
import { collectLegacyUiPreferences, sharedUiPreferences } from "@/storage/shared-ui-preferences";
import { resetProjectMetadataStore, setTaskWorktreeSnapshot } from "@/stores/project-metadata-store";
import { installTestClassicStyle } from "@/test-utils/classic-style";
import {
	createTestProjectStateResponse,
	createTestTaskOutstandingInteraction,
	createTestTaskSessionSummary,
} from "@/test-utils/task-session-factory";
import { CARD_LIST_DISPLAY_STORAGE_KEY, setCardListDisplay } from "@/theme/card-list-display";
import type { BoardCard, BoardData } from "@/types";
import { AllTasksPanel } from "./all-tasks-panel";

const fixture = vi.hoisted(() => ({
	selectedCard: null as { card: BoardCard } | null,
	board: { columns: [] } as BoardData,
	sessions: {} as Record<string, RuntimeTaskSessionSummary>,
	authoritativeBoardProjectId: null as string | null,
	startingTasks: [] as StartingActivityTask[],
}));
const rename = vi.hoisted(() => vi.fn());
const actions = vi.hoisted(() => ({
	onTogglePinTask: vi.fn(),
	onTerminalWarmup: vi.fn(),
	preloadProjectState: vi.fn(),
	onMoveToTrashTask: vi.fn(),
	executeTaskLifecycle: vi.fn(),
	fetchProjectState: vi.fn(),
	applyProjectBoardCommands: vi.fn(),
	notifyError: vi.fn(),
	flushBoardCommands: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/state/card-actions-context", () => ({
	useStableCardActions: () => actions,
	useTaskCardScope: () => ({
		currentProjectId: projectId,
		canUseCurrentBoard: fixture.authoritativeBoardProjectId === projectId,
		canPrepareRenderer: true,
		removingProjectId: null,
	}),
}));
vi.mock("@/terminal/terminal-prewarm-policy", () => ({
	getTerminalPrewarmPolicy: () => ({ requestTaskHoverPrewarm: actions.onTerminalWarmup }),
}));
vi.mock("@/runtime/project-preload-cache", () => ({ preloadProjectState: actions.preloadProjectState }));
vi.mock("@/runtime/project-state-query", () => ({
	fetchProjectState: actions.fetchProjectState,
	applyProjectBoardCommands: actions.applyProjectBoardCommands,
}));
vi.mock("@/components/app-toaster", () => ({ notifyError: actions.notifyError, showAppToast: vi.fn() }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: (id: string) => ({
		project: {
			updateTaskTitle: {
				mutate: async (input: { taskId: string; title: string }) => {
					rename(id, input);
					return { ok: true };
				},
			},
		},
	}),
}));
const projectId = "catalog";
const otherProjectId = "other";
const unavailableProjectId = "unavailable";
const projects = [
	{ id: projectId, name: "Catalog", displayName: "Catalog platform with a long name" },
	{ id: otherProjectId, name: "Other" },
	{ id: unavailableProjectId, name: "Unavailable", availability: { status: "unavailable", reason: "missing" } },
];
const card: BoardCard = {
	id: "task",
	title: "Review checkout",
	prompt: "Private prompt excerpt",
	baseRef: "main",
	createdAt: 1,
	updatedAt: 1,
};
let notificationProjects: RuntimeProjectNotificationStateMap = {
	[projectId]: {
		sessions: {
			task: createTestTaskSessionSummary({
				taskId: card.id,
				taskCreatedAt: card.createdAt,
				state: "awaiting_review",
				reviewReason: "exit",
				exitCode: 1,
				agentId: "codex",
			}),
			active: createTestTaskSessionSummary({ taskId: "active", taskCreatedAt: 1, agentId: "pi", state: "idle" }),
		},
		cards: {
			task: {
				taskId: card.id,
				createdAt: card.createdAt,
				title: card.title,
				columnId: "review",
				promptPreview: card.prompt,
			},
			active: {
				taskId: "active",
				createdAt: 1,
				title: "Catalog progress",
				columnId: "in_progress",
				promptPreview: "",
			},
		},
	},
	[otherProjectId]: {
		sessions: {
			task: createTestTaskSessionSummary({
				taskId: card.id,
				taskCreatedAt: card.createdAt,
				agentId: "pi",
				completedResponses: [{ text: "**Remote reply**", capturedAt: 100, sessionIndex: 0 }],
				outstandingInteraction: createTestTaskOutstandingInteraction(),
			}),
			failed: createTestTaskSessionSummary({
				taskId: "failed",
				taskCreatedAt: 5,
				state: "awaiting_review",
				reviewReason: "error",
			}),
		},
		cards: {
			task: {
				taskId: card.id,
				createdAt: card.createdAt,
				title: "Answer question",
				colorIndex: 65,
				useWorktree: false,
				columnId: "review",
				promptPreview: "",
			},
			failed: { taskId: "failed", createdAt: 5, title: "Failed remote task", columnId: "review", promptPreview: "" },
		},
	},
	[unavailableProjectId]: {
		sessions: { offline: createTestTaskSessionSummary({ taskId: "offline", taskCreatedAt: 1, state: "idle" }) },
		cards: {
			offline: { taskId: "offline", createdAt: 1, title: "Offline task", columnId: "review", promptPreview: "" },
		},
	},
};

vi.mock("@/providers/board-provider", () => ({
	useBoardContext: () => ({
		taskLifecycle: actions,
		isInitialRuntimeLoad: false,
		selectedCard: fixture.selectedCard,
		board: fixture.board,
		sessions: fixture.sessions,
	}),
}));
vi.mock("@/providers/project-provider", () => ({
	useProjectNavigationContext: () => ({ currentProjectId: projectId, projects }),
	useProjectSyncContext: () => ({
		flushBoardCommands: actions.flushBoardCommands,
		authoritativeBoardProjectId: fixture.authoritativeBoardProjectId,
		getAuthoritativeRevision: () => 1,
	}),
	useProjectNotificationContext: () => ({ notificationProjects }),
	useProjectRuntimeStreamContext: () => ({ streamedProjectState: null }),
}));
vi.mock("@/components/ui/tooltip", () => ({ Tooltip: ({ children }: { children: ReactElement }) => children }));
vi.mock("@/hooks/inbox/starting-activity-store", () => ({
	reconcileStartingActivityTasks: vi.fn(),
	useStartingActivityTasks: () => fixture.startingTasks,
}));

function findButton(container: HTMLElement, label: string): HTMLButtonElement {
	const button = [...container.querySelectorAll("button")].find((node) => node.textContent?.includes(label));
	if (!button) throw new Error(`Expected a button for ${label}`);
	return button;
}

describe("AllTasksPanel", () => {
	let container: HTMLDivElement;
	let root: Root;
	const onOpenEntry = vi.fn<(entry: AllTasksEntry, destination?: "tasks") => void>();
	const onRestartEntry = vi.fn<(entry: AllTasksEntry) => void>();
	const onCreateTask = vi.fn();
	function render(canCreateTask = true) {
		act(() =>
			root.render(
				<AllTasksProvider>
					<AllTasksPanel
						onOpenEntry={onOpenEntry}
						onRestartEntry={onRestartEntry}
						onCreateTask={canCreateTask ? onCreateTask : undefined}
					/>
				</AllTasksProvider>,
			),
		);
	}
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		fixture.selectedCard = null;
		fixture.board = { columns: [] };
		fixture.sessions = {};
		fixture.authoritativeBoardProjectId = null;
		fixture.startingTasks = [];
		window.localStorage.removeItem(CARD_LIST_DISPLAY_STORAGE_KEY);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});
	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		resetProjectMetadataStore(null);
		vi.unstubAllGlobals();
		vi.clearAllMocks();
	});

	it("prepares only a local renderer for an available inactive task despite matching IDs", () => {
		vi.useFakeTimers();
		try {
			fixture.authoritativeBoardProjectId = projectId;
			fixture.board = { columns: [{ id: "review", title: "Review", cards: [card] }] };
			fixture.sessions.task = createTestTaskSessionSummary({ taskId: card.id, taskCreatedAt: 1, pid: 42 });
			render();
			const other = findButton(container, "Answer question");
			act(() => {
				other.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
				vi.advanceTimersByTime(25);
				other.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
				vi.advanceTimersByTime(200);
			});
			expect(actions.onTerminalWarmup).not.toHaveBeenCalled();
			act(() => {
				other.focus();
				vi.advanceTimersByTime(200);
				findButton(container, "Offline task").dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
				vi.advanceTimersByTime(200);
			});
			expect(actions.onTerminalWarmup).toHaveBeenCalledExactlyOnceWith(card.id, otherProjectId);
			expect(actions.preloadProjectState).not.toHaveBeenCalled();
			expect(actions.fetchProjectState).not.toHaveBeenCalled();
			expect(onOpenEntry).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("requires an authoritative matching live session for a current-project Activity hint", () => {
		vi.useFakeTimers();
		try {
			fixture.board = { columns: [{ id: "review", title: "Review", cards: [card] }] };
			fixture.sessions.task = createTestTaskSessionSummary({ taskId: card.id, taskCreatedAt: 1, pid: 42 });
			const hover = () => {
				render();
				const button = findButton(container, "Review checkout");
				act(() => {
					button.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
					vi.advanceTimersByTime(200);
					button.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
				});
			};
			hover();
			fixture.authoritativeBoardProjectId = projectId;
			fixture.sessions.task = { ...fixture.sessions.task, taskCreatedAt: 2 };
			hover();
			fixture.sessions.task = { ...fixture.sessions.task, taskCreatedAt: 1, pid: null };
			hover();
			expect(actions.onTerminalWarmup).not.toHaveBeenCalled();
			fixture.sessions.task = { ...fixture.sessions.task, pid: 42 };
			hover();
			expect(actions.onTerminalWarmup).toHaveBeenCalledExactlyOnceWith(card.id, projectId);
			expect(actions.fetchProjectState).not.toHaveBeenCalled();
			expect(onOpenEntry).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it.for([true, false])(
		"renders rich previews and the same ordered Activity entries (Classic=%s)",
		(classic, { onTestFinished }) => {
			onTestFinished(installTestClassicStyle(classic).dispose);
			act(() =>
				root.render(
					<AllTasksProvider>
						<AllTasksPanel onOpenEntry={onOpenEntry} />
						<AllTasksPanel presentation="board" onOpenEntry={onOpenEntry} onRestartEntry={onRestartEntry} />
					</AllTasksProvider>,
				),
			);
			const panel = container.querySelector<HTMLElement>('section[aria-label="Activity"]')!;
			const board = container.querySelector<HTMLElement>('section[aria-label="Activity board"]')!;
			const rows = (region: HTMLElement, column: string) =>
				Array.from(region.querySelectorAll(`ul[aria-label="${column} tasks"] [data-all-tasks-key]`), (row) =>
					row.getAttribute("data-all-tasks-key"),
				);
			expect(board.querySelectorAll(".kb-board-grid")).toHaveLength(2);
			expect(rows(board, "In progress")).toEqual(rows(panel, "In progress"));
			expect(rows(board, "Review")).toEqual(rows(panel, "Review"));
			expect(board.textContent).not.toMatch(/Create task/);
			expect(panel.textContent).not.toMatch(/Private prompt excerpt|Remote reply/);
			expect(board.querySelector(".kb-compact-task-card")).toBeNull();
			expect(board.querySelectorAll(".kb-board-card-shell-rich")).toHaveLength(5);
			expect(
				board.querySelector('[aria-label^="Open Review checkout"] [data-board-response-preview]')?.textContent,
			).toBe(card.prompt);
			const remote = board.querySelector<HTMLElement>('[role="link"][aria-label="Open Answer question in Other"]')!;
			expect(remote.querySelector("[data-board-response-preview] strong")?.textContent).toBe("Remote reply");
			const header = remote.querySelector("[data-board-card-header]")!;
			const footer = remote.querySelector("[data-board-card-footer]")!;
			expect(remote.firstElementChild).toBe(header);
			const title = header.querySelector(".kb-task-card-title")!;
			expect(title.textContent).toBe("Answer question");
			expect(title.classList.contains("font-[number:var(--qd-weight-card-title)]")).toBe(!classic);
			expect(remote.querySelectorAll(".kb-project-identity")).toHaveLength(1);
			expect(footer.querySelector(".kb-project-identity")?.textContent).toBe("Other");
			expect(footer.textContent).toMatch(/^OtherShared/);
			expect(footer.querySelector("[data-board-card-action-rail] .kb-project-identity")).toBeNull();
			const unavailable = board.querySelector('.kb-board-card-shell-rich:has([title="Offline task"])')!;
			expect(unavailable.textContent).toContain("Folder unavailable");
			const offlineProject = unavailable.querySelector("[data-board-card-footer] .kb-project-identity")!;
			expect(offlineProject.textContent).toBe("Unavailable");
			expect(offlineProject.closest('[aria-hidden="true"]')).toBeNull();
			expect(unavailable.matches('[role="link"]')).toBe(false);
			expect(unavailable.querySelector("button")).toBeNull();
			const restart = board.querySelector<HTMLButtonElement>('[aria-label="Restart"]')!;
			expect(Boolean(restart.closest(".kb-board-card-action-reveal"))).toBe(!classic);
			act(() => restart.click());
			expect(onRestartEntry).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ projectId: otherProjectId, taskId: "failed" }),
			);
			expect(onOpenEntry).not.toHaveBeenCalled();
			act(() => remote.querySelector<HTMLButtonElement>('[aria-label="Show in Tasks"]')!.click());
			expect(onOpenEntry).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ projectId: otherProjectId }),
				"tasks",
			);
			onOpenEntry.mockClear();
			act(() => {
				remote.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
			});
			expect(onOpenEntry).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ projectId: otherProjectId, taskId: card.id, taskCreatedAt: card.createdAt }),
			);
		},
	);

	it("puts the project before the branch and Shared in the Activity Board footer, outside the action tray", ({
		onTestFinished,
	}) => {
		const previous = notificationProjects;
		onTestFinished(() => {
			notificationProjects = previous;
		});
		const remote = previous[otherProjectId]!;
		const branch = `feature/${"long-branch-".repeat(15)}`;
		notificationProjects = {
			...previous,
			[otherProjectId]: {
				...remote,
				cards: { ...remote.cards, task: { ...remote.cards!.task!, branch, pinned: true } },
			},
		};
		act(() =>
			root.render(
				<AllTasksProvider>
					<AllTasksPanel presentation="board" onOpenEntry={onOpenEntry} />
				</AllTasksProvider>,
			),
		);
		const link = container.querySelector('[aria-label="Open Answer question in Other"]')!;
		const footer = link.querySelector("[data-board-card-footer][data-task-card-meta]")!;
		const meta = footer.querySelector(".kb-board-card-meta")!;
		expect(meta.textContent).toBe(`Other${branch}Shared`);
		expect(meta.querySelector('.kb-project-identity[title="Other"] .lucide-folder-kanban')).not.toBeNull();
		expect(meta.querySelector(".kb-card-branch .truncate")?.getAttribute("title")).toBe(branch);
		expect(meta.querySelector(".kb-card-shared")).not.toBeNull();
		expect(link.getAttribute("aria-describedby")?.split(" ")).toContain(meta.id);
		expect(footer.querySelector('[data-task-card-indicator="pin"]')).not.toBeNull();
		expect(footer.querySelector('[data-task-status="needs_input"]')).not.toBeNull();
		expect(footer.querySelector('[data-board-card-action-rail] [aria-label="Unpin task"]')).not.toBeNull();
	});

	it("keeps matching local and remote task identities separate for rich previews and metadata", () => {
		fixture.authoritativeBoardProjectId = projectId;
		fixture.board = { columns: [{ id: "review", title: "Review", cards: [{ ...card, branch: "local-only" }] }] };
		fixture.sessions.task = createTestTaskSessionSummary({
			taskId: card.id,
			taskCreatedAt: card.createdAt,
			state: "awaiting_review",
			completedResponses: [{ text: "Local reply", capturedAt: 200, sessionIndex: 0 }],
		});
		act(() =>
			root.render(
				<AllTasksProvider>
					<AllTasksPanel presentation="board" onOpenEntry={onOpenEntry} />
				</AllTasksProvider>,
			),
		);
		const local = container.querySelector('[aria-label^="Open Review checkout"]')!;
		const remote = container.querySelector<HTMLElement>('[aria-label^="Open Answer question"]')!;
		expect(local.textContent).toContain("Local reply");
		expect(local.textContent).toContain("local-only");
		expect(remote.textContent).toContain("Remote reply");
		expect(remote.textContent).not.toMatch(/Local reply|local-only|Private prompt excerpt/);
		act(() => remote.querySelector<HTMLElement>("[data-board-response-preview]")!.click());
		expect(onOpenEntry).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ projectId: otherProjectId, taskId: card.id }),
		);
	});

	it("keeps the newest matching Activity preview across independent streams", ({ onTestFinished }) => {
		const original = notificationProjects;
		onTestFinished(() => {
			notificationProjects = original;
		});
		fixture.authoritativeBoardProjectId = projectId;
		fixture.board = { columns: [{ id: "review", title: "Review", cards: [card] }] };
		const identity = { taskId: card.id, taskCreatedAt: card.createdAt };
		const reply = (updatedAt: number, text: string) =>
			createTestTaskSessionSummary({
				...identity,
				state: "awaiting_review",
				updatedAt,
				completedResponses: [{ text, capturedAt: updatedAt, sessionIndex: 0 }],
			});
		const notify = (task: RuntimeTaskSessionSummary) => {
			notificationProjects = { ...original, [projectId]: { sessions: { task } } };
		};
		const preview = () => {
			act(() =>
				root.render(
					<AllTasksProvider>
						<AllTasksPanel presentation="board" onOpenEntry={onOpenEntry} />
					</AllTasksProvider>,
				),
			);
			const local = container.querySelector('[aria-label^="Open Review checkout"]')!;
			return local.querySelector("[data-board-response-preview]")?.textContent;
		};

		fixture.sessions.task = reply(100, "Earlier turn");
		notify(reply(200, "Notification first"));
		expect(preview()).toBe("Notification first");
		fixture.sessions.task = reply(300, "Board first");
		expect(preview()).toBe("Board first");
		notify(reply(250, "Delayed notification"));
		expect(preview()).toBe("Board first");

		notify(reply(300, "Tied notification"));
		expect(preview()).toBe("Board first");
		notify(createTestTaskSessionSummary({ ...identity, updatedAt: 325 }));
		expect(preview()).toBe("Board first");

		// A late update for a replaced card or a metadata-only summary cannot displace a valid reply.
		notify(reply(350, "Current reply"));
		fixture.sessions.task = { ...reply(400, "Replaced task"), taskCreatedAt: card.createdAt - 1 };
		expect(preview()).toBe("Current reply");
		fixture.sessions.task = createTestTaskSessionSummary({ ...identity, updatedAt: 500 });
		expect(preview()).toBe("Current reply");
	});

	it.for([true, false])(
		"shows Starting… visibly without any task actions (Classic=%s)",
		(classic, { onTestFinished }) => {
			onTestFinished(installTestClassicStyle(classic).dispose);
			fixture.startingTasks = [
				{
					projectId: otherProjectId,
					taskId: "launching",
					taskCreatedAt: 2,
					acceptedBoardRevision: 9,
					operationId: "operation",
					title: "Launch this new task",
					agentId: "pi",
				},
			];
			act(() => {
				setCardListDisplay("showStatusIcons", false);
			});
			act(() =>
				root.render(
					<AllTasksProvider>
						<AllTasksPanel presentation="board" onOpenEntry={onOpenEntry} />
					</AllTasksProvider>,
				),
			);
			const startingBoardRow = container.querySelector<HTMLElement>(
				'[data-task-status="starting"] .kb-board-card-shell-rich',
			)!;
			expect(startingBoardRow.textContent).toContain("Starting…");
			const projectOnly = startingBoardRow.querySelector("[data-board-card-footer] .kb-project-identity");
			expect(projectOnly?.textContent).toBe("Other");
			expect(projectOnly?.closest('[aria-hidden="true"]')).toBeNull();
			expect(startingBoardRow.matches('[role="link"]')).toBe(false);
			expect(startingBoardRow.querySelector("button")).toBeNull();
			render();
			const row = container.querySelector<HTMLElement>('[data-task-status="starting"]')!;
			expect(row.getAttribute("data-all-tasks-key")).toBe('["other","launching"]');
			expect(row.closest("ul")?.getAttribute("aria-label")).toBe("In progress tasks");
			expect(row.textContent).toContain("Launch this new task");
			const startingProject = row.querySelector<HTMLElement>(".kb-project-identity");
			expect(startingProject?.title).toBe("Other");
			expect(startingProject?.style.getPropertyValue("--project-identity-color")).toBe(
				resolveTaskCardColor(otherProjectId),
			);
			expect(startingProject?.querySelector(".lucide-folder-kanban")).not.toBeNull();
			expect(row.querySelector('[role="status"]')?.textContent).toBe("Starting…");
			expect(row.querySelector('button, a, input, [role="button"], [tabindex], [data-attention]')).toBeNull();
			act(() => {
				row.click();
				row.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
			});
			expect(onOpenEntry).not.toHaveBeenCalled();
			expect(onRestartEntry).not.toHaveBeenCalled();

			const previousNotifications = notificationProjects;
			onTestFinished(() => {
				notificationProjects = previousNotifications;
			});
			const remote = notificationProjects[otherProjectId]!;
			notificationProjects = {
				...notificationProjects,
				[otherProjectId]: {
					sessions: {
						...remote.sessions,
						launching: createTestTaskSessionSummary({ taskId: "launching", taskCreatedAt: 2, agentId: "pi" }),
					},
					cards: {
						...remote.cards,
						launching: {
							taskId: "launching",
							createdAt: 2,
							title: "Launch this new task",
							promptPreview: "",
							columnId: "in_progress",
						},
					},
				},
			};
			render();
			const canonical = findButton(container, "Launch this new task");
			expect(canonical.closest("li")).toBe(row);
			expect(row.hasAttribute("data-task-status")).toBe(false);
			expect(row.textContent).not.toContain("Starting…");
			act(() => canonical.click());
			expect(onOpenEntry).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ projectId: otherProjectId, taskId: "launching", taskCreatedAt: 2 }),
			);
		},
	);

	it.for([true, false])(
		"renames the task in its own project without switching projects (Classic=%s)",
		async (classic, { onTestFinished }) => {
			onTestFinished(installTestClassicStyle(classic).dispose);
			render();
			const remote = findButton(container, "Answer question").closest("li")!;
			expect(
				findButton(container, "Offline task").closest("li")?.querySelector('[aria-label="Edit title"]'),
			).toBeNull();
			act(() => remote.querySelector<HTMLButtonElement>('[aria-label="Edit title"]')!.click());
			const input = remote.querySelector<HTMLInputElement>('input[name="task-title"]')!;
			expect(input.value).toBe("Answer question");
			act(() => {
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Updated task");
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
			await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
			expect(rename).toHaveBeenCalledExactlyOnceWith(otherProjectId, { taskId: card.id, title: "Updated task" });
			expect(onOpenEntry).not.toHaveBeenCalled();
		},
	);

	it.for([true, false])(
		"offers a separate Show in Tasks action for the exact Activity row (Classic=%s)",
		(classic, { onTestFinished }) => {
			onTestFinished(installTestClassicStyle(classic).dispose);
			render();
			const row = findButton(container, "Answer question").closest("li")!;
			const show = row.querySelector<HTMLButtonElement>('[aria-label="Show in Tasks"]')!;
			expect(
				findButton(container, "Offline task").closest("li")?.querySelector('[aria-label="Show in Tasks"]'),
			).toBeNull();
			act(() => show.click());
			expect(onOpenEntry).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ projectId: otherProjectId, taskId: card.id, taskCreatedAt: card.createdAt }),
				"tasks",
			);
		},
	);

	it("keeps cross-project navigation and moves status and project into Classic card rows", ({ onTestFinished }) => {
		const style = installTestClassicStyle();
		onTestFinished(style.dispose);
		render();
		const remote = findButton(container, "Answer question");
		const row = remote.closest("[data-all-tasks-key]")!;
		expect(row.querySelector("[data-board-card-header] [data-task-status=needs_input]")).not.toBeNull();
		expect(row.querySelector("[data-board-card-status-row]")?.textContent).toContain("Needs input");
		expect(row.querySelector(".kb-classic-sidebar-meta")?.textContent).toContain("Other");
		act(() => remote.click());
		expect(onOpenEntry).toHaveBeenCalledWith(expect.objectContaining({ projectId: otherProjectId }));
		act(() => style.set(false));
		expect(row.querySelector(".kb-classic-sidebar-card")).toBeNull();
		expect(row.querySelector(".kb-card-meta")?.textContent).toContain("Other");
		expect(
			row.querySelector<HTMLElement>(".kb-project-identity")?.style.getPropertyValue("--project-identity-color"),
		).toBe(resolveTaskCardColor(otherProjectId));
	});

	it.for([true, false])(
		"uses the board actions for a local task without opening it (Classic=%s)",
		(classic, { onTestFinished }) => {
			onTestFinished(installTestClassicStyle(classic).dispose);
			fixture.board = { columns: [{ id: "review", title: "Review", cards: [{ ...card, pinned: true }] }] };
			fixture.authoritativeBoardProjectId = projectId;
			render();
			const local = findButton(container, "Review checkout").closest("li")!;
			const remote = findButton(container, "Answer question").closest("li")!;
			expect(local.querySelector('[aria-label="Pin task"]')).toBeNull();
			expect(remote.querySelector('[data-task-card-indicator="pin"]')).toBeNull();
			act(() => local.querySelector<HTMLButtonElement>('[aria-label="Unpin task"]')!.click());
			act(() => local.querySelector<HTMLButtonElement>('[aria-label="Move task to trash"]')!.click());
			expect(actions.onTogglePinTask).toHaveBeenCalledExactlyOnceWith(card.id);
			expect(actions.onMoveToTrashTask).toHaveBeenCalledExactlyOnceWith(card.id);
			expect(actions.fetchProjectState).not.toHaveBeenCalled();
			expect(onOpenEntry).not.toHaveBeenCalled();
		},
	);

	function backgroundState(createdAt = card.createdAt) {
		return createTestProjectStateResponse({
			revision: 27,
			board: {
				columns: [
					{
						id: "in_progress",
						title: "In progress",
						cards: [{ ...card, title: "Answer question", createdAt, useWorktree: false }],
					},
				],
			},
		});
	}
	it("patches only the other project’s pin and confirms soft Trash against its actual column", async () => {
		actions.fetchProjectState.mockResolvedValue(backgroundState());
		render();
		const row = findButton(container, "Answer question").closest("li")!;
		const trash = row.querySelector<HTMLButtonElement>('[aria-label="Move task to trash"]')!;
		await act(async () => row.querySelector<HTMLButtonElement>('[aria-label="Pin task"]')!.click());
		expect(actions.fetchProjectState).toHaveBeenCalledWith(otherProjectId);
		expect(actions.applyProjectBoardCommands).toHaveBeenCalledExactlyOnceWith(otherProjectId, {
			commandId: expect.any(String),
			expectedRevision: 27,
			commands: [{ kind: "patch_task", taskId: card.id, pinned: true, updatedAt: card.updatedAt }],
		});
		await act(async () => trash.click());
		const dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
		expect(dialog.querySelector("h2")?.textContent).toBe("Trash task?");
		expect(dialog.querySelector<HTMLElement>(".kb-project-identity")?.title).toBe("Other");
		expect(
			dialog.querySelector<HTMLElement>(".kb-project-identity")?.style.getPropertyValue("--project-identity-color"),
		).toBe(resolveTaskCardColor(otherProjectId));
		await act(async () => findButton(document.body, "Cancel").click());
		expect(actions.executeTaskLifecycle).not.toHaveBeenCalled();
		await act(async () => trash.click());
		await act(async () => findButton(document.body, "Move to Trash").click());
		expect(actions.executeTaskLifecycle).toHaveBeenCalledExactlyOnceWith(
			{ kind: "trash", taskId: card.id, taskCreatedAt: card.createdAt, sourceColumnId: "in_progress" },
			{ backgroundTrash: { projectId: otherProjectId, revision: 27 } },
		);
		expect(actions.onTogglePinTask).not.toHaveBeenCalled();
		expect(actions.onMoveToTrashTask).not.toHaveBeenCalled();
		expect(onOpenEntry).not.toHaveBeenCalled();
	});

	it("drops a delayed Trash check if the task disappears from Activity", async ({ onTestFinished }) => {
		const original = notificationProjects;
		onTestFinished(() => {
			notificationProjects = original;
		});
		let resolve!: (state: ReturnType<typeof backgroundState>) => void;
		const promise = new Promise<ReturnType<typeof backgroundState>>((done) => {
			resolve = done;
		});
		actions.fetchProjectState.mockReturnValueOnce(promise);
		render();
		const row = findButton(container, "Answer question").closest("li")!;
		await act(async () => row.querySelector<HTMLButtonElement>('[aria-label="Move task to trash"]')!.click());
		expect(actions.fetchProjectState).toHaveBeenCalledWith(otherProjectId);
		notificationProjects = { ...original, [otherProjectId]: { sessions: {}, cards: {} } };
		render();
		await act(async () => resolve(backgroundState()));
		expect(document.querySelector('[role="alertdialog"]')).toBeNull();
		expect(actions.executeTaskLifecycle).not.toHaveBeenCalled();
	});

	it("prevents changes to unavailable, unhydrated or replaced tasks", async () => {
		actions.fetchProjectState.mockResolvedValue(backgroundState(99));
		render();
		for (const title of ["Offline task", "Review checkout"]) {
			const row = findButton(container, title).closest("li")!;
			expect(row.querySelector('[aria-label="Pin task"], [aria-label="Move task to trash"]')).toBeNull();
		}
		const remote = findButton(container, "Answer question").closest("li")!;
		for (const label of ["Pin task", "Move task to trash"]) {
			await act(async () => remote.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
		}
		expect(actions.notifyError).toHaveBeenCalledTimes(2);
		expect(actions.applyProjectBoardCommands).not.toHaveBeenCalled();
		expect(document.querySelector('[role="alertdialog"]')).toBeNull();
		expect(actions.executeTaskLifecycle).not.toHaveBeenCalled();
	});

	it("defaults both groups open and remembers each choice across Activity remounts", ({ onTestFinished }) => {
		onTestFinished(() => {
			window.localStorage.removeItem(LocalStorageKey.ActivityInProgressExpanded);
			window.localStorage.removeItem(LocalStorageKey.ActivityReviewExpanded);
		});
		render();
		const panel = container.querySelector('section[aria-label="Activity"]');
		expect(findButton(container, "Create task")).toBe(panel?.querySelector("button"));
		expect(findButton(container, "In progress").getAttribute("aria-expanded")).toBe("true");
		expect(findButton(container, "Review").getAttribute("aria-expanded")).toBe("true");
		expect(container.textContent).not.toMatch(/Trash|Private prompt excerpt/);
		act(() => findButton(container, "In progress").click());
		act(() => root.render(null));
		render();
		expect(findButton(container, "In progress").getAttribute("aria-expanded")).toBe("false");
		expect(findButton(container, "Review").getAttribute("aria-expanded")).toBe("true");
		expect(container.textContent).not.toContain("Catalog progress");
		act(() => findButton(container, "Review").click());
		act(() => root.render(null));
		render();
		expect(findButton(container, "Review").getAttribute("aria-expanded")).toBe("false");
		act(() => findButton(container, "In progress").click());
		expect(container.textContent).toContain("Catalog progress");
		const row = findButton(container, "Catalog progress");
		const scrollArea = row.closest(".overflow-y-auto");
		if (!scrollArea) throw new Error("Missing Activity scroll area");
		scrollArea.scrollTop = 40;
		row.focus();
		fixture.selectedCard = { card };
		render();
		expect(findButton(container, "Catalog progress")).toBe(row);
		expect(document.activeElement).toBe(row);
		expect(scrollArea.scrollTop).toBe(40);
	});

	it.for([true, false])(
		"shows Shared only on the owning project's non-isolated Activity row (Classic=%s)",
		(classic, { onTestFinished }) => {
			onTestFinished(installTestClassicStyle(classic).dispose);
			fixture.board = { columns: [{ id: "review", title: "Review", cards: [{ ...card, useWorktree: true }] }] };
			fixture.authoritativeBoardProjectId = projectId;
			render();
			expect(findButton(container, "Answer question").closest("li")?.textContent).toContain("Shared");
			expect(findButton(container, "Review checkout").closest("li")?.textContent).not.toContain("Shared");
			expect(actions.fetchProjectState).not.toHaveBeenCalled();
		},
	);

	it.for([true, false])(
		"shows saved branches for inactive projects and preserves Classic (Classic=%s)",
		(classic, { onTestFinished }) => {
			onTestFinished(installTestClassicStyle(classic).dispose);
			const previous = notificationProjects;
			onTestFinished(() => {
				notificationProjects = previous;
			});
			notificationProjects = {
				...notificationProjects,
				[otherProjectId]: {
					...notificationProjects[otherProjectId]!,
					cards: {
						...notificationProjects[otherProjectId]!.cards,
						task: {
							...notificationProjects[otherProjectId]!.cards!.task!,
							branch: "feature/remote-task",
							baseRef: "main",
						},
					},
				},
			};
			render();
			const row = findButton(container, "Answer question").closest("li")!;
			expect(row.querySelector(".kb-project-identity")?.getAttribute("title")).toBe("Other");
			expect(row.textContent).toContain("Shared");
			if (!classic) {
				const meta = row.querySelector(".kb-project-identity")?.parentElement;
				expect(
					Array.from(meta?.children ?? []).map((element) =>
						element.classList.contains("kb-project-identity")
							? "project"
							: element.classList.contains("kb-card-shared")
								? "shared"
								: "branch",
					),
				).toEqual(["project", "branch", "shared"]);
				expect(row.querySelector(".kb-card-meta[title='feature/remote-task']")?.className).toContain(
					"@[190px]/task-meta:inline-flex",
				);
			}
			expect(row.querySelector(".lucide-git-branch") !== null).toBe(!classic);
			expect(row.textContent?.includes("feature/remote-task")).toBe(!classic);
			expect(actions.fetchProjectState).not.toHaveBeenCalled();
		},
	);

	it("prefers current-project worktree branch over the saved card and labels the base when detached", () => {
		fixture.board = { columns: [{ id: "review", title: "Review", cards: [{ ...card, branch: "stale-branch" }] }] };
		fixture.authoritativeBoardProjectId = projectId;
		resetProjectMetadataStore(projectId);
		setTaskWorktreeSnapshot(projectId, {
			taskId: card.id,
			path: "/tmp/worktree",
			baseRef: card.baseRef,
			branch: "feature/live-task",
			isDetached: false,
			headCommit: null,
			changedFiles: 0,
			additions: 0,
			deletions: 0,
			hasUnmergedChanges: false,
			behindBaseCount: null,
			behindRemoteBaseCount: null,
			conflictState: null,
		});
		render();
		const row = findButton(container, "Review checkout").closest("li")!;
		expect(row.querySelector(".kb-card-meta[title='feature/live-task'] .lucide-git-branch")).not.toBeNull();
		expect(row.textContent).not.toContain("stale-branch");
		expect(row.textContent).not.toContain("from main");
		act(() => {
			setTaskWorktreeSnapshot(projectId, {
				taskId: card.id,
				path: "/tmp/worktree",
				baseRef: card.baseRef,
				branch: null,
				isDetached: true,
				headCommit: "deadbeef",
				changedFiles: 0,
				additions: 0,
				deletions: 0,
				hasUnmergedChanges: false,
				behindBaseCount: null,
				behindRemoteBaseCount: null,
				conflictState: null,
			});
		});
		expect(row.textContent).not.toContain("stale-branch");
		expect(row.querySelector(".kb-card-meta[title='from main'] .lucide-git-branch")).not.toBeNull();
	});

	it("labels known bases without inventing a current branch on inactive Activity rows", () => {
		const previous = notificationProjects;
		try {
			notificationProjects = {
				...previous,
				[otherProjectId]: {
					...previous[otherProjectId]!,
					cards: {
						...previous[otherProjectId]!.cards,
						task: { ...previous[otherProjectId]!.cards!.task!, baseRef: "main" },
					},
				},
			};
			render();
			const row = findButton(container, "Answer question").closest("li")!;
			expect(row.querySelector(".kb-card-meta[title='from main'] .lucide-git-branch")).not.toBeNull();
			expect(row.querySelector(".kb-card-meta[title='main']")).toBeNull();
		} finally {
			notificationProjects = previous;
		}
	});

	it("uses each project’s saved card tint without loading the other project’s board", () => {
		fixture.board = { columns: [{ id: "review", title: "Review", cards: [{ ...card, colorIndex: 48 }] }] };
		fixture.authoritativeBoardProjectId = projectId;
		render();
		const local = findButton(container, "Review checkout").closest<HTMLElement>(".kb-compact-task-card");
		const remote = findButton(container, "Answer question").closest<HTMLElement>(".kb-compact-task-card");
		expect(local?.style.getPropertyValue("--task-card-tint")).toBe(resolveTaskCardColor(card.id, 48));
		expect(remote?.style.getPropertyValue("--task-card-tint")).toBe(resolveTaskCardColor(card.id, 65));
	});

	it("lists real task buttons with status detail, exact selection and cross-project navigation identity", () => {
		fixture.selectedCard = { card };
		render();
		const review = findButton(container, "Review checkout");
		const needsInput = findButton(container, "Answer question");
		expect(review.closest("li")?.closest("ul")?.getAttribute("aria-label")).toBe("Review tasks");
		expect(review.closest("li")?.getAttribute("data-all-tasks-key")).toBe(JSON.stringify([projectId, card.id]));
		expect(review.closest("[data-task-id]")).toBeNull();
		expect(container.textContent).not.toContain("Click a task to open its agent chat");
		expect(review.type).toBe("button");
		expect(review.title).toBe("Ready for review · Exited with code 1");
		expect(review.getAttribute("aria-current")).toBe("true");
		expect(review.querySelector('.kb-compact-task-title-row [data-task-status="review"]')).toBeNull();
		const reviewStatus = review
			.closest("li")
			?.querySelector('[data-task-card-indicator="status"] [data-task-status="review"]');
		expect(reviewStatus?.getAttribute("aria-description")).toBe("New result to review");
		expect(needsInput.querySelector(".lucide-eye")).toBeNull();
		expect(needsInput.getAttribute("aria-current")).toBeNull();
		expect(needsInput.closest("[data-attention]")?.getAttribute("data-attention")).toBe("needs_input");
		expect(needsInput.closest("li")?.querySelector("[data-task-status]")?.getAttribute("aria-label")).toBe(
			"Needs input",
		);
		expect(needsInput.querySelector(".kb-card-status-on-focus")?.textContent).toBe("Needs input");
		expect(review.querySelector('[title="Catalog platform with a long name"]')).not.toBeNull();
		expect(review.textContent).not.toContain("Codex");
		expect(review.closest("li")?.querySelector('[data-task-status="review"] .lucide-eye')).not.toBeNull();
		act(() => needsInput.click());
		expect(onOpenEntry).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ projectId: otherProjectId, taskId: card.id, taskCreatedAt: card.createdAt }),
		);
	});

	it("clears unread on open, shows grey only when enabled, and restores green for a new turn", async () => {
		const empty = { revision: 0, values: {}, collapsedProjectGroups: {} };
		const patch = vi.fn(async (change: RuntimeUiPreferencesPatch) => ({
			...empty,
			revision: 1,
			inboxSeenReviews: Object.fromEntries(
				Object.entries(change.inboxSeenReviews ?? {}).flatMap(([key, mark]) =>
					mark ? [[key, mark] as const] : [],
				),
			),
		}));
		const originalProjects = notificationProjects;
		const bucket = notificationProjects[projectId]!;
		const original = bucket.sessions.task!;
		function Panel() {
			const { markSeen, unreadReviewsByProject } = useAllTasksContext();
			return (
				<>
					<AllTasksPanel onOpenEntry={markSeen} />
					<output>{unreadReviewsByProject.get(projectId)?.size ?? 0}</output>
				</>
			);
		}
		const renderPanel = () =>
			act(async () =>
				root.render(
					<AllTasksProvider>
						<Panel />
					</AllTasksProvider>,
				),
			);
		const eye = () => findButton(container, "Review checkout").closest("li")!.querySelector(".lucide-eye");
		try {
			await sharedUiPreferences.initialize(
				{ read: async () => empty, patch },
				collectLegacyUiPreferences(null),
				vi.fn(),
			);
			await renderPanel();
			expect(eye()?.closest(".text-status-green")).toBeTruthy();
			expect(container.querySelector("output")?.textContent).toBe("1");
			await act(async () => {
				findButton(container, "Review checkout").click();
				await sharedUiPreferences.flush();
			});
			expect(eye()).toBeNull();
			expect(container.querySelector("output")?.textContent).toBe("0");
			act(() => setCardListDisplay("keepSeenTaskReviewIcon", true));
			expect(eye()?.closest(".text-card-icon")).toBeTruthy();
			notificationProjects = {
				...notificationProjects,
				[projectId]: {
					...bucket,
					sessions: {
						...bucket.sessions,
						task: {
							...original,
							completedResponses: [{ text: "Another turn", capturedAt: 20, sessionIndex: 0 }],
						},
					},
				},
			};
			await renderPanel();
			expect(eye()?.closest(".text-status-green")).toBeTruthy();
			expect(container.querySelector("output")?.textContent).toBe("1");
		} finally {
			notificationProjects = originalProjects;
			await act(async () =>
				sharedUiPreferences.initializeReadOnly({ read: async () => ({ ...empty, revision: 2 }) }),
			);
		}
	});

	it("offers the failed task retry on its second line without opening the card itself", () => {
		render();
		const task = findButton(container, "Failed remote task");
		const restart = task.closest("li")?.querySelector<HTMLButtonElement>('button[aria-label="Restart"]');
		expect(restart?.closest(".kb-compact-task-tray")).not.toBeNull();
		expect(task.contains(restart ?? null)).toBe(false);
		act(() => restart?.click());
		expect(onOpenEntry).not.toHaveBeenCalled();
		expect(onRestartEntry).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ projectId: otherProjectId, taskId: "failed", taskCreatedAt: 5 }),
		);
	});

	it("keeps a count hint on the current project’s change glyph and honors the agent preference", () => {
		fixture.board = { columns: [{ id: "review", title: "Review", cards: [card] }] };
		fixture.authoritativeBoardProjectId = projectId;
		resetProjectMetadataStore(projectId);
		setTaskWorktreeSnapshot(projectId, {
			taskId: card.id,
			path: "/tmp/worktree",
			baseRef: card.baseRef,
			branch: null,
			isDetached: true,
			headCommit: null,
			changedFiles: 3,
			additions: 11,
			deletions: 4,
			hasUnmergedChanges: false,
			behindBaseCount: null,
			behindRemoteBaseCount: null,
			conflictState: null,
		});
		render();
		const local = findButton(container, "Review checkout");
		const remote = findButton(container, "Answer question");
		const dirtyDot = '[aria-label="Uncommitted changes"]';
		expect(local.textContent).not.toContain("3 files +11 −4");
		expect(local.textContent).not.toContain("Codex");
		expect(remote.textContent).not.toContain("3 files +11 −4");
		expect(remote.querySelector(dirtyDot)).toBeNull();
		act(() => {
			setCardListDisplay("showLineCounts", true);
			setCardListDisplay("showAgent", true);
		});
		expect(local.textContent).not.toContain("3 files");
		expect(local.textContent).not.toContain("Codex");
		expect(remote.textContent).not.toContain("Pi");
		const marker = local.closest("li")?.querySelector(dirtyDot);
		const stack = marker?.closest("[data-task-card-status-stack]");
		expect(stack?.firstElementChild?.getAttribute("data-task-card-indicator")).toBe("status");
		expect(stack?.lastElementChild?.contains(marker ?? null)).toBe(true);
		expect(remote.closest("li")?.querySelector(dirtyDot)).toBeNull();
		expect(marker?.getAttribute("aria-description")).toBe("3 uncommitted changes");
		expect(marker?.querySelector(".lucide-file-diff")).not.toBeNull();
		expect(marker?.getAttribute("tabindex")).toBe("0");
		expect(local.contains(marker ?? null)).toBe(false);
		act(() => setCardListDisplay("sidebarCardStyle", "inset-pair"));
		expect(marker?.closest('[data-sidebar-card-style="inset-pair"]')).not.toBeNull();
		expect(remote.closest('[data-sidebar-card-style="inset-pair"]')).not.toBeNull();
	});

	it("routes Create task in the current project and disables opening unavailable projects", () => {
		render();
		act(() => findButton(container, "Create task").click());
		expect(onCreateTask).toHaveBeenCalledOnce();
		const unavailable = findButton(container, "Offline task");
		expect(unavailable.matches(":disabled")).toBe(true);
		expect(unavailable.textContent).toContain("Folder unavailable");
		expect(unavailable.closest("[data-sidebar-card-actions]")).toBeNull();
		expect(unavailable.closest("li")?.querySelector(".kb-compact-task-tray")).toBeNull();
		expect(unavailable.getAttribute("aria-describedby")).not.toBeNull();
		act(() => unavailable.click());
		expect(onOpenEntry).not.toHaveBeenCalled();
		render(false);
		expect(findButton(container, "Create task").disabled).toBe(true);
	});
});
