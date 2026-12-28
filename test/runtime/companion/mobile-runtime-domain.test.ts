import { describe, expect, it, vi } from "vitest";
import {
	MOBILE_ACTIVITY_MAX_PROJECTS,
	MOBILE_ACTIVITY_MAX_SCANNED_CARDS,
} from "../../../src/companion/mobile-activity-projection";
import {
	MOBILE_TASK_PAGE_SIZE,
	mobileResponseSchema,
	parseMobileRequest,
	parseMobileResponse,
} from "../../../src/companion/mobile-protocol";
import {
	MobileRuntimeDomain,
	type MobileRuntimeDomainDependencies,
} from "../../../src/companion/mobile-runtime-domain";
import { parseRelayProjection, RelayProjectionTooLarge } from "../../../src/companion/relay-projection-budget";
import type { ConversationReadResult } from "../../../src/conversation/contracts";
import {
	type RuntimeTaskLifecycleResult,
	resolveTaskCardColor,
	runtimeProjectStateResponseSchema,
	TaskResourceOperationCoordinator,
} from "../../../src/core";
import type { ProjectBoardCommandService } from "../../../src/state";
import type { TerminalSessionManager } from "../../../src/terminal";
import { handleSendTaskSessionInput } from "../../../src/trpc/handlers/send-task-session-input";
import {
	createTestTaskNativeWorkEvidence,
	createTestTaskOutstandingInteraction,
	createTestTaskSessionSummary,
} from "../../utilities/task-session-factory";

function fixture(
	options?: Pick<
		MobileRuntimeDomainDependencies,
		"peekTaskUncommittedChanges" | "loadActivityState" | "liveSettings" | "mobileLaunchCatalog"
	>,
) {
	const project = { projectId: "project-a", repoPath: "/private/a", displayName: "Project A" };
	const state = runtimeProjectStateResponseSchema.parse({
		repoPath: project.repoPath,
		statePath: "/private/state",
		git: { currentBranch: null, defaultBranch: null, branches: [] },
		availability: { status: "available" },
		revision: 4,
		board: {
			columns: [
				{ id: "review", title: "Review", cards: [] },
				{ id: "trash", title: "Trash", cards: [] },
			],
		},
		sessions: {},
	});
	const execute = vi.fn(
		async () =>
			({
				ok: true,
				operation: { status: "completed", outcomeCode: "completed" },
			}) as unknown as RuntimeTaskLifecycleResult,
	);
	const boardExecute = vi.fn(
		async (
			_scope: unknown,
			input: {
				command: {
					kind: "create_task";
					taskId: string;
					title?: string | null;
					prompt: string;
					baseRef: string;
					useWorktree?: boolean;
					createdAt: number;
				};
			},
		) => {
			state.board.columns[0]?.cards.push({
				id: input.command.taskId,
				title: input.command.title ?? "Untitled task",
				prompt: input.command.prompt,
				baseRef: input.command.baseRef,
				useWorktree: input.command.useWorktree,
				createdAt: input.command.createdAt,
				updatedAt: input.command.createdAt,
			});
			state.revision++;
			return { acceptedChange: true, replayed: false };
		},
	);
	const loadState = vi.fn(async (_id: string) => state);
	const readRecent = vi.fn(
		async (): Promise<ConversationReadResult> => ({
			status: "source_missing",
			reason: "source_not_found",
			entries: [],
			hasOlder: false,
			incomplete: true,
			requestedMessages: 24,
			diagnostics: {
				sourceBytesExamined: 0,
				recordsExamined: 0,
				lookupEntriesExamined: 0,
				returnedMessages: 0,
				returnedBoundaries: 0,
				durationMs: 0,
				issues: [],
			},
		}),
	);
	const loadProject = vi.fn(async (id: string) => (id === project.projectId ? project : null));
	const listProjects = vi.fn(async () => [project]);
	const getOperation = vi.fn(async () => null as RuntimeTaskLifecycleResult | null);
	const findBoardReceipt = vi.fn(async () => null as { acceptedChange: boolean } | null);
	const sendInput = vi.fn(async (..._args: Parameters<MobileRuntimeDomainDependencies["sendInput"]>) => ({
		ok: true,
	}));
	const identity = vi.fn((_taskId: string) => null as { sessionInstanceId: string } | null);
	const attach = vi.fn((_taskId: string, _listener: { onOutput: (chunk: Buffer) => void }) => () => {});
	const manager = {
		getTaskSessionProcessIdentity: identity,
		store: { getSummary: (taskId: string) => state.sessions[taskId] ?? null },
		attach,
	} as unknown as TerminalSessionManager;
	const getTerminalManager = vi.fn(async () => manager);
	const domain = new MobileRuntimeDomain({
		listProjects,
		loadProject,
		runProjectOperation: async (_scope, work) => await work(),
		loadState,
		conversationReads: { readRecent },
		boardCommands: { execute: boardExecute } as unknown as Pick<ProjectBoardCommandService, "execute">,
		findBoardReceipt,
		lifecycle: { execute, getOperation },
		getTerminalManager,
		sendInput,
		isClosing: () => false,
		...options,
	});
	return {
		domain,
		project,
		state,
		execute,
		boardExecute,
		loadState,
		readRecent,
		loadProject,
		listProjects,
		getOperation,
		findBoardReceipt,
		sendInput,
		identity,
		attach,
		getTerminalManager,
		manager,
	};
}

async function listedProject(f: ReturnType<typeof fixture>, grant: ReturnType<MobileRuntimeDomain["createGrant"]>) {
	const listed = await f.domain.dispatch(grant, parseMobileRequest({ kind: "projects" }));
	if (listed.kind !== "projects") throw new Error("Expected project list");
	return { projectId: f.project.projectId, projectToken: listed.projects[0]?.projectToken };
}

function availableConversation(text: string): ConversationReadResult {
	return {
		status: "available",
		reason: null,
		hasOlder: false,
		incomplete: false,
		requestedMessages: 24,
		entries: [{ type: "message", id: `native-${text}`, role: "assistant", text }],
		diagnostics: {
			sourceBytesExamined: 1,
			recordsExamined: 1,
			lookupEntriesExamined: 0,
			returnedMessages: 1,
			returnedBoundaries: 0,
			durationMs: 1,
			issues: [],
		},
	};
}

function activeTask(
	f: ReturnType<typeof fixture>,
	taskId = "active-task",
	createdAt = 4,
	sessionInstanceId = "session-1",
) {
	if (!f.state.board.columns[0]?.cards.some((card) => card.id === taskId)) {
		f.state.board.columns[0]?.cards.push({
			id: taskId,
			title: "Active",
			prompt: "Prompt",
			baseRef: "",
			createdAt,
			updatedAt: createdAt,
		});
	}
	f.state.sessions[taskId] = createTestTaskSessionSummary({
		taskId,
		taskCreatedAt: createdAt,
		sessionInstanceId,
		pid: 42,
		agentId: "claude",
		state: "awaiting_review",
		reviewReason: "hook",
	});
	f.identity.mockImplementation(() => ({ sessionInstanceId, agentId: f.state.sessions[taskId]?.agentId }));
}

describe("mobile runtime domain", () => {
	it("discovers scoped cross-project session rows, excluding stale incarnations, Trash and never-started cards", async () => {
		const f = fixture();
		const other = { projectId: "project-b", repoPath: "/private/b", displayName: "Project B" };
		const otherState = structuredClone(f.state);
		otherState.repoPath = other.repoPath;
		f.listProjects.mockResolvedValue([f.project, other]);
		f.loadProject.mockImplementation(async (id) =>
			id === other.projectId ? other : id === f.project.projectId ? f.project : null,
		);
		f.loadState.mockImplementation(async (id) => (id === other.projectId ? otherState : f.state));
		const card = (id: string, createdAt: number) => ({
			id,
			title: id,
			prompt: "Prompt",
			baseRef: "",
			createdAt,
			updatedAt: createdAt,
		});
		f.state.board.columns[0]?.cards.push(
			{ ...card("shared", 10), branch: "feature/first", workingDirectory: `${f.project.repoPath}/` },
			card("stale", 20),
			card("saved-only", 30),
		);
		f.state.board.columns[1]?.cards.push(card("trashed", 40));
		otherState.board.columns[0]?.cards.push({
			...card("shared", 10),
			pinned: true,
			baseRef: "origin/main",
			workingDirectory: f.project.repoPath,
		});
		for (const [state, id, createdAt] of [
			[f.state, "shared", 10],
			[otherState, "shared", 10],
			[f.state, "trashed", 40],
		] as const) {
			state.sessions[id] = createTestTaskSessionSummary({
				taskId: id,
				taskCreatedAt: createdAt,
				updatedAt: createdAt,
				state: "awaiting_review",
				reviewReason: "hook",
			});
		}
		f.state.sessions.stale = createTestTaskSessionSummary({
			taskId: "stale",
			taskCreatedAt: 19,
			state: "awaiting_review",
			reviewReason: "hook",
		});
		const grant = f.domain.createGrant();
		const response = await f.domain.dispatch(grant, parseMobileRequest({ kind: "activity" }));
		expect(response).toMatchObject({ kind: "activity", partial: false });
		if (response.kind !== "activity") throw new Error("Expected Activity");
		expect(response.tasks.map(({ projectId, taskId, taskCreatedAt }) => [projectId, taskId, taskCreatedAt])).toEqual([
			[f.project.projectId, "shared", 10],
			[other.projectId, "shared", 10],
		]);
		expect(response.tasks[0]).toMatchObject({ branch: "feature/first", shared: true });
		expect(response.tasks[0]).not.toHaveProperty("baseRef");
		expect(response.tasks[1]).toMatchObject({ baseRef: "origin/main", pinned: true });
		expect(response.tasks[1]).not.toHaveProperty("branch");
		expect(response.tasks[1]).not.toHaveProperty("shared");
		expect(response.tasks[0]?.projectToken).not.toBe(response.tasks[1]?.projectToken);
		expect(parseMobileResponse(response)).toEqual(response);
		expect(
			response.tasks.every(
				(task) => task.columnId === "review" && task.state === "review" && !Object.hasOwn(task, "launchId"),
			),
		).toBe(true);
	});

	it("marks unavailable and overflowing projects partial and bounds project reads", async () => {
		const f = fixture();
		const projects = Array.from({ length: MOBILE_ACTIVITY_MAX_PROJECTS + 1 }, (_, i) => ({
			projectId: `project-${i}`,
			repoPath: `/private/${i}`,
			displayName: `Project ${i}`,
		}));
		f.listProjects.mockResolvedValue(projects);
		f.loadProject.mockImplementation(async (id) => projects.find((item) => item.projectId === id) ?? null);
		f.loadState.mockImplementation(async (id) => {
			if (id === "project-0") throw new Error("temporarily missing");
			return { ...f.state, repoPath: projects.find((item) => item.projectId === id)?.repoPath ?? "" };
		});
		const grant = f.domain.createGrant();
		expect(await f.domain.dispatch(grant, parseMobileRequest({ kind: "activity" }))).toMatchObject({
			kind: "activity",
			partial: true,
		});
		expect(f.loadProject).toHaveBeenCalledTimes(MOBILE_ACTIVITY_MAX_PROJECTS);
		expect(f.loadState).toHaveBeenCalledTimes(MOBILE_ACTIVITY_MAX_PROJECTS);
	});

	it.each([
		{ saved: MOBILE_ACTIVITY_MAX_SCANNED_CARDS + 1, reads: 1, partial: true },
		{ saved: MOBILE_ACTIVITY_MAX_SCANNED_CARDS, reads: 2, partial: true },
		{ saved: MOBILE_ACTIVITY_MAX_SCANNED_CARDS - 1, reads: 3, partial: false },
	])("stops Activity reads only on proven overflow with $saved saved cards", async ({ saved, reads, partial }) => {
		const loadActivityState = vi.fn<NonNullable<MobileRuntimeDomainDependencies["loadActivityState"]>>();
		const f = fixture({ loadActivityState });
		const second = { projectId: "second", repoPath: "/private/second", displayName: "Second" };
		const third = { projectId: "third", repoPath: "/private/third", displayName: "Third" };
		const projects = [f.project, second, third];
		f.listProjects.mockResolvedValue(projects);
		f.loadProject.mockImplementation(async (id) => projects.find((item) => item.projectId === id) ?? null);
		const first = structuredClone(f.state);
		const last = structuredClone(f.state);
		const card = (id: string) => ({ id, title: null, prompt: "", baseRef: "", createdAt: 1, updatedAt: 1 });
		for (let i = 0; i < saved; i++) first.board.columns[0]?.cards.push(card(`card-${i}`));
		first.board.columns[1]?.cards.push(card("trashed-1"), card("trashed-2"));
		activeTask(f);
		last.board.columns[1]?.cards.push(card("trashed-3"));
		loadActivityState
			.mockResolvedValueOnce(first)
			.mockResolvedValueOnce({ ...f.state, repoPath: second.repoPath })
			.mockResolvedValueOnce({ ...last, repoPath: third.repoPath });

		const response = await f.domain.dispatch(f.domain.createGrant(), { kind: "activity" });
		expect(response).toMatchObject({ kind: "activity", partial, tasks: partial ? [] : [{ taskId: "active-task" }] });
		expect(f.loadProject).toHaveBeenCalledTimes(reads);
		expect(loadActivityState).toHaveBeenCalledTimes(reads);
		expect(f.loadState).not.toHaveBeenCalled();
	});

	it("projects Activity identity from the narrow reader instead of full state snapshots", async () => {
		const f = fixture();
		activeTask(f);
		const card = f.state.board.columns[0]?.cards[0];
		if (!card) throw new Error("Expected card");
		Object.assign(card, { branch: "feature/narrow", workingDirectory: f.project.repoPath });
		const narrow = vi.fn(async (_id: string) => ({
			repoPath: f.project.repoPath,
			availability: { status: "available" as const },
			board: f.state.board,
			sessions: f.state.sessions,
		}));
		const domain = new MobileRuntimeDomain({
			listProjects: f.listProjects,
			loadProject: f.loadProject,
			runProjectOperation: async (_scope, work) => await work(),
			loadState: f.loadState,
			loadActivityState: narrow,
			boardCommands: { execute: f.boardExecute } as unknown as Pick<ProjectBoardCommandService, "execute">,
			findBoardReceipt: f.findBoardReceipt,
			lifecycle: { execute: f.execute },
			getTerminalManager: f.getTerminalManager,
			sendInput: f.sendInput,
			isClosing: () => false,
		});
		expect(await domain.dispatch(domain.createGrant(), parseMobileRequest({ kind: "activity" }))).toMatchObject({
			kind: "activity",
			partial: false,
			tasks: [{ taskId: card.id, branch: "feature/narrow", shared: true }],
		});
		expect(narrow).toHaveBeenCalledExactlyOnceWith(f.project.projectId);
		expect(f.loadState).not.toHaveBeenCalled();
		expect(f.getTerminalManager).not.toHaveBeenCalled();
	});

	it("uses the same saved task color across views and projects dirty evidence only onto Project and Activity", async () => {
		const peek = vi.fn<NonNullable<MobileRuntimeDomainDependencies["peekTaskUncommittedChanges"]>>();
		const narrow = vi.fn<NonNullable<MobileRuntimeDomainDependencies["loadActivityState"]>>();
		const f = fixture({ peekTaskUncommittedChanges: peek, loadActivityState: narrow });
		f.state.metadataRevision = 7;
		activeTask(f);
		activeTask(f, "unknown");
		const card = f.state.board.columns[0]?.cards[0];
		if (!card) throw new Error("Expected card");
		card.workingDirectory = `${f.project.repoPath}/private-checkout`;
		card.colorIndex = 63;
		card.pinned = true;
		const taskColor = resolveTaskCardColor(card.id, card.colorIndex);
		f.state.board.columns[1]?.cards.push({ ...card, id: "trashed" });
		peek.mockImplementation((_scope, row) => (row.id === card.id ? true : undefined));
		narrow.mockResolvedValue(f.state);
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		const scope = { projectId: project.projectId, repoPath: f.state.repoPath, metadataRevision: 7 };
		for (const request of [{ kind: "snapshot", ...project }, { kind: "activity" }]) {
			peek.mockClear();
			const response = parseMobileResponse(await f.domain.dispatch(grant, parseMobileRequest(request)));
			if (response.kind !== "snapshot" && response.kind !== "activity") throw new Error("Expected task list");
			expect(response.tasks.find((row) => row.taskId === card.id)).toMatchObject({
				hasUncommittedChanges: true,
				pinned: true,
				taskColor,
			});
			const fallback = response.tasks.find((row) => row.taskId === "unknown");
			expect(fallback).toHaveProperty("taskColor", resolveTaskCardColor("unknown"));
			expect(fallback).not.toHaveProperty("hasUncommittedChanges");
			expect(fallback).not.toHaveProperty("pinned");
			expect(JSON.stringify(response)).not.toContain(card.workingDirectory);
			expect(peek).toHaveBeenCalledWith(scope, card);
			expect(peek).toHaveBeenCalledTimes(2);
		}
		expect(narrow).toHaveBeenCalledExactlyOnceWith(project.projectId);
		expect(f.getTerminalManager).not.toHaveBeenCalled();
		peek.mockClear();
		const trash = parseMobileResponse(
			await f.domain.dispatch(grant, parseMobileRequest({ kind: "trashList", ...project })),
		);
		expect(trash).toMatchObject({ kind: "trashList", tasks: [{ taskId: "trashed", taskColor }] });
		expect(peek).not.toHaveBeenCalled();
	});

	it("projects saved identity on Project and Trash tasks without using launch location or project Git", async () => {
		const f = fixture();
		f.state.git.currentBranch = "unrelated-project-branch";
		const active = f.state.board.columns[0];
		const trash = f.state.board.columns[1];
		if (!active || !trash) throw new Error("Expected columns");
		for (const column of [active, trash]) {
			const card = { title: "Task", prompt: "private prompt", createdAt: 4, updatedAt: 4 };
			column.cards.push(
				{ ...card, id: `${column.id}-explicit`, useWorktree: false, branch: " feature/launch ", baseRef: "main" },
				{
					...card,
					id: `${column.id}-base`,
					useWorktree: true,
					workingDirectory: `${f.project.repoPath}/`,
					baseRef: " origin/main ",
				},
				{ ...card, id: `${column.id}-unsafe`, branch: "/private/checkout", baseRef: "main\u202espoof" },
				{ ...card, id: `${column.id}-long`, branch: "x".repeat(129), baseRef: "main" },
				{ ...card, id: `${column.id}-missing`, useWorktree: true, workingDirectory: null, baseRef: "" },
			);
		}
		f.state.sessions["review-missing"] = createTestTaskSessionSummary({
			taskId: "review-missing",
			taskCreatedAt: 4,
			sessionLaunchPath: f.project.repoPath,
		});
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		for (const kind of ["snapshot", "trashList"] as const) {
			const response = parseMobileResponse(await f.domain.dispatch(grant, parseMobileRequest({ kind, ...project })));
			if (response.kind !== kind) throw new Error(`Expected ${kind}`);
			expect(response.tasks.map(({ branch, baseRef, shared }) => [branch, baseRef, shared])).toEqual([
				["feature/launch", undefined, true],
				[undefined, "origin/main", true],
				[undefined, undefined, undefined],
				[undefined, "main", undefined],
				[undefined, undefined, undefined],
			]);
			for (const privateValue of [f.project.repoPath, "private prompt", "unrelated-project-branch"]) {
				// The existing snapshot workspace base is separate from read-only task labels.
				expect(JSON.stringify(response.tasks)).not.toContain(privateValue);
			}
		}
		expect(f.getTerminalManager).not.toHaveBeenCalled();
	});

	it.each([
		["snapshot", 180, "x".repeat(200)],
		["trashList", 450, "€".repeat(100)],
	] as const)("keeps near-budget %s rows and previews when adding optional hints", async (kind, count, title) => {
		const peek = vi.fn<NonNullable<MobileRuntimeDomainDependencies["peekTaskUncommittedChanges"]>>();
		const f = fixture({ peekTaskUncommittedChanges: peek });
		const column = f.state.board.columns[kind === "snapshot" ? 0 : 1];
		if (!column) throw new Error("Expected column");
		for (let i = 0; i < count; i++) {
			const id = `task-${i}`;
			column.cards.push({ id, title, prompt: "", baseRef: "", createdAt: i, updatedAt: i });
			if (kind === "snapshot") {
				f.state.sessions[id] = createTestTaskSessionSummary({
					taskId: id,
					taskCreatedAt: i,
					completedResponses: [{ text: "p".repeat(500), sessionIndex: 0, capturedAt: i }],
				});
			}
		}
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		const request = parseMobileRequest({ kind, ...project });
		const baseline = parseMobileResponse(await f.domain.dispatch(grant, request));
		if (baseline.kind !== kind) throw new Error(`Expected ${kind}`);
		const branch = "界".repeat(128);
		expect(
			mobileResponseSchema.safeParse({ ...baseline, tasks: baseline.tasks.map((task) => ({ ...task, branch })) })
				.success,
		).toBe(false);
		for (const card of column.cards) card.branch = branch;
		const decorated = parseMobileResponse(await f.domain.dispatch(grant, request));
		if (decorated.kind !== kind) throw new Error(`Expected ${kind}`);
		expect(decorated.tasks[0]?.branch).toBe(branch);
		expect(decorated.tasks.at(-1)).not.toHaveProperty("branch");
		expect(decorated.tasks.every((task) => task.taskColor === undefined)).toBe(true);
		expect(decorated.tasks.map(({ branch: _branch, ...task }) => task)).toEqual(
			baseline.tasks.map(({ taskColor: _taskColor, ...task }) => task),
		);
		peek.mockReturnValue(true);
		const withChanges = parseMobileResponse(await f.domain.dispatch(grant, request));
		// At this size the added hints yield before any existing optional labels.
		expect(withChanges).toEqual(decorated);
	});

	it.each([513, 140])(
		"discovers a bounded page and an exact off-page task on an oversized %i-card project",
		async (count) => {
			const peek = vi.fn<NonNullable<MobileRuntimeDomainDependencies["peekTaskUncommittedChanges"]>>();
			const f = fixture({ peekTaskUncommittedChanges: peek });
			const grant = f.domain.createGrant();
			const project = await listedProject(f, grant);
			const cards = f.state.board.columns[0].cards;
			for (let i = 0; i < count - 1; i++) {
				const id = `c${i}`;
				cards.push({ id, title: "Card", prompt: "private", baseRef: "", createdAt: i, updatedAt: i });
				if (count === 140)
					f.state.sessions[id] = createTestTaskSessionSummary({
						taskId: id,
						taskCreatedAt: i,
						completedResponses: [{ text: "界".repeat(500), sessionIndex: 0, capturedAt: i }],
					});
			}
			activeTask(f);
			const focus = { taskId: "active-task", taskCreatedAt: 4 };
			const dispatch = (request: unknown) => f.domain.dispatch(grant, parseMobileRequest(request));
			const complete = await dispatch({ kind: "snapshot", ...project });
			expect(() => parseRelayProjection(complete)).toThrow(RelayProjectionTooLarge);
			if (count === 513) expect(peek).not.toHaveBeenCalled();
			peek.mockClear();
			const request = { kind: "taskPage", ...project, page: 0, focus };
			const page = parseRelayProjection(await dispatch(request));
			if (page.kind !== "taskPage") throw new Error("Expected discovery page");
			expect(page.rows).toHaveLength(MOBILE_TASK_PAGE_SIZE);
			expect(page.total).toBe(count);
			expect(page.rows.some((row) => row.taskId === focus.taskId)).toBe(false);
			expect(page.rows[0]).not.toHaveProperty("launchId");
			expect(page.rows[0]).not.toHaveProperty("preview");
			expect(page.focusedTask).toMatchObject({
				...focus,
				sessionInstanceId: "session-1",
				launchId: expect.any(String),
			});
			expect(peek).toHaveBeenCalledTimes(MOBILE_TASK_PAGE_SIZE + 1);
			expect(JSON.stringify(page)).not.toContain("private");
			const last = parseRelayProjection(await dispatch({ ...request, page: 9999, focus: undefined }));
			if (last.kind !== "taskPage") throw new Error("Expected last page");
			expect(last.rows.at(-1)).toMatchObject(focus);
			expect(last.page).toBe(Math.floor((count - 1) / MOBILE_TASK_PAGE_SIZE));
			expect(last.focusedTask).toBeUndefined();
			expect(f.getTerminalManager).not.toHaveBeenCalled();
			expect(f.execute).not.toHaveBeenCalled();
			const other = f.domain.createGrant();
			expect(await f.domain.dispatch(other, parseMobileRequest(request))).toEqual({
				kind: "error",
				code: "project_changed",
			});
			const active = cards.at(-1);
			if (!active) throw new Error("Expected active card");
			active.createdAt++;
			expect(await dispatch(request)).toEqual({ kind: "error", code: "task_changed" });
			f.state.board.columns[1].cards.push({ ...active, createdAt: 4 });
			expect(await dispatch(request)).toEqual({ kind: "error", code: "task_changed" });
		},
	);

	it("does not disclose a page or exact task after relocation or revocation during the read", async () => {
		const f = fixture();
		activeTask(f);
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		const request = parseMobileRequest({
			kind: "taskPage",
			...project,
			page: 0,
			focus: { taskId: "active-task", taskCreatedAt: 4 },
		});
		f.loadState.mockResolvedValueOnce(f.state).mockImplementationOnce(async () => {
			f.loadProject.mockResolvedValueOnce({ ...f.project, repoPath: "/relocated" });
			return f.state;
		});
		expect(await f.domain.dispatch(grant, request)).toEqual({ kind: "error", code: "project_changed" });
		f.loadState.mockResolvedValueOnce(f.state).mockImplementationOnce(async () => {
			f.domain.revokeGrant(grant);
			return f.state;
		});
		expect(await f.domain.dispatch(grant, request)).toEqual({ kind: "error", code: "not_paired" });
	});

	it("rejects an Activity response when its grant is revoked during a project read", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		f.loadState.mockImplementation(async () => {
			f.domain.revokeGrant(grant);
			return f.state;
		});
		expect(await f.domain.dispatch(grant, parseMobileRequest({ kind: "activity" }))).toEqual({
			kind: "error",
			code: "not_paired",
		});
	});
	it("reads validated history for an inactive exact task, reuses a recent read, and keeps fallback separate", async () => {
		const f = fixture();
		activeTask(f);
		const saved = f.state.sessions["active-task"];
		if (!saved) throw new Error("Expected summary");
		saved.pid = null;
		saved.resumeSessionId = "provider-session";
		saved.completedResponses = [{ text: "Saved answer", capturedAt: 3, sessionIndex: 0 }];
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		const request = parseMobileRequest({ kind: "conversation", ...project, taskId: "active-task", taskCreatedAt: 4 });
		const fallback = await f.domain.dispatch(grant, request);
		expect(fallback).toMatchObject({
			kind: "conversation",
			availability: "unavailable",
			fallback: [
				{ label: "task_prompt", text: "Prompt" },
				{ label: "saved_reply", text: "Saved answer" },
			],
		});
		f.readRecent.mockResolvedValueOnce({
			status: "available",
			reason: null,
			hasOlder: true,
			incomplete: false,
			requestedMessages: 24,
			entries: [
				{ type: "message", id: "native-user", role: "user", text: "Hi" },
				{ type: "message", id: "native-assistant", role: "assistant", text: "Reply" },
			],
			diagnostics: {
				sourceBytesExamined: 2,
				recordsExamined: 2,
				lookupEntriesExamined: 0,
				returnedMessages: 2,
				returnedBoundaries: 0,
				durationMs: 1,
				issues: [],
			},
		});
		// Session identity changes to invalidate the bounded per-grant read cache.
		saved.sessionInstanceId = "another-instance";
		const history = await f.domain.dispatch(grant, request);
		expect(history).toMatchObject({
			kind: "conversation",
			availability: "available",
			partial: true,
			fallback: [],
			entries: [
				{ role: "user", text: "Hi" },
				{ role: "assistant", text: "Reply" },
			],
		});
		if (history.kind !== "conversation") throw new Error("Expected conversation");
		expect(history.generation).not.toBe((fallback as { generation: string }).generation);
		expect(await f.domain.dispatch(grant, request)).toEqual(history);
		expect(f.readRecent).toHaveBeenCalledTimes(2);
		await f.domain.dispatch(
			grant,
			parseMobileRequest({
				kind: "conversation",
				...project,
				taskId: "active-task",
				taskCreatedAt: 4,
				refresh: true,
			}),
		);
		expect(f.readRecent).toHaveBeenCalledTimes(3);
		expect(f.attach).not.toHaveBeenCalled();
	});

	it("refreshes ordinary open-thread polls after the short coalescing window and preserves ended fallback", async () => {
		const f = fixture();
		activeTask(f);
		const summary = f.state.sessions["active-task"];
		if (!summary) throw new Error("Expected summary");
		summary.resumeSessionId = "provider-session";
		let revision = 0;
		f.readRecent.mockImplementation(async () => availableConversation(`provider update ${++revision}`));
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		const request = parseMobileRequest({ kind: "conversation", ...project, taskId: "active-task", taskCreatedAt: 4 });

		const initial = await f.domain.dispatch(grant, request);
		expect(initial).toMatchObject({ entries: [{ text: "provider update 1" }] });
		// Concurrent/retry-like ordinary reads still reuse the bounded recent result.
		expect(await f.domain.dispatch(grant, request)).toMatchObject({ entries: [{ text: "provider update 1" }] });
		expect(f.readRecent).toHaveBeenCalledTimes(1);

		vi.useFakeTimers();
		try {
			// Open-thread polling is 3–5 seconds: its ordinary request must observe the
			// provider's late write without requiring the manual refresh flag.
			await vi.advanceTimersByTimeAsync(2_001);
			// Review/ready does not change the launch identity, so this specifically
			// exercises a previously stale cache key.
			expect(await f.domain.dispatch(grant, request)).toMatchObject({ entries: [{ text: "provider update 2" }] });
			await vi.advanceTimersByTimeAsync(2_001);
			summary.state = "running";
			expect(await f.domain.dispatch(grant, request)).toMatchObject({ entries: [{ text: "provider update 3" }] });
			await vi.advanceTimersByTimeAsync(2_001);
			summary.state = "awaiting_review";
			summary.reviewReason = "interrupted";
			expect(await f.domain.dispatch(grant, request)).toMatchObject({ entries: [{ text: "provider update 4" }] });
			expect(f.readRecent).toHaveBeenCalledTimes(4);

			// Once the native launch ended, the trusted reader is intentionally unavailable.
			// The authoritative fallback itself is not cached and immediately reflects a
			// newly saved final reply without weakening the launch-identity fence.
			summary.pid = null;
			summary.completedResponses = [{ text: "Saved after end", capturedAt: 5, sessionIndex: 0 }];
			f.readRecent.mockResolvedValueOnce({
				status: "source_missing",
				reason: "source_not_found",
				entries: [],
				hasOlder: false,
				incomplete: true,
				requestedMessages: 24,
				diagnostics: {
					sourceBytesExamined: 0,
					recordsExamined: 0,
					lookupEntriesExamined: 0,
					returnedMessages: 0,
					returnedBoundaries: 0,
					durationMs: 0,
					issues: [],
				},
			});
			const ended = await f.domain.dispatch(grant, request);
			expect(ended).toMatchObject({
				availability: "unavailable",
				entries: [],
				fallback: [
					{ label: "task_prompt", text: "Prompt" },
					{ label: "saved_reply", text: "Saved after end" },
				],
			});
			summary.completedResponses = [{ text: "Later saved reply", capturedAt: 6, sessionIndex: 0 }];
			expect(await f.domain.dispatch(grant, request)).toMatchObject({
				availability: "unavailable",
				fallback: [
					{ label: "task_prompt", text: "Prompt" },
					{ label: "saved_reply", text: "Later saved reply" },
				],
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it("rejects stale card identity and fences delayed history across revocation and session replacement", async () => {
		const f = fixture();
		activeTask(f);
		const saved = f.state.sessions["active-task"];
		if (!saved) throw new Error("Expected summary");
		saved.resumeSessionId = "provider-session";
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		const stale = parseMobileRequest({ kind: "conversation", ...project, taskId: "active-task", taskCreatedAt: 5 });
		expect(await f.domain.dispatch(grant, stale)).toEqual({ kind: "error", code: "task_changed" });
		const request = parseMobileRequest({ ...stale, taskCreatedAt: 4 });
		let release: (() => void) | undefined;
		f.readRecent.mockImplementationOnce(
			async () =>
				await new Promise<ConversationReadResult>((resolve) => {
					release = () =>
						resolve({
							status: "available",
							reason: null,
							hasOlder: false,
							incomplete: false,
							requestedMessages: 24,
							entries: [{ type: "message", id: "secret", role: "assistant", text: "Old session" }],
							diagnostics: {
								sourceBytesExamined: 1,
								recordsExamined: 1,
								lookupEntriesExamined: 0,
								returnedMessages: 1,
								returnedBoundaries: 0,
								durationMs: 1,
								issues: [],
							},
						});
				}),
		);
		const pending = f.domain.dispatch(grant, request);
		await vi.waitFor(() => expect(f.readRecent).toHaveBeenCalledOnce());
		saved.resumeSessionId = "new-provider-session";
		release?.();
		expect(await pending).toEqual({ kind: "error", code: "stale_session" });
		f.domain.revokeGrant(grant);
		expect(await f.domain.dispatch(grant, request)).toEqual({ kind: "error", code: "not_paired" });
	});
	it("fences a delayed history read against project relocation and grant revocation", async () => {
		const f = fixture();
		activeTask(f);
		const summary = f.state.sessions["active-task"];
		if (!summary) throw new Error("Expected summary");
		summary.resumeSessionId = "provider-session";
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		const request = parseMobileRequest({ kind: "conversation", ...project, taskId: "active-task", taskCreatedAt: 4 });
		let release: (() => void) | undefined;
		const missing: ConversationReadResult = {
			status: "source_missing",
			reason: "source_not_found",
			entries: [],
			hasOlder: false,
			incomplete: true,
			requestedMessages: 24,
			diagnostics: {
				sourceBytesExamined: 0,
				recordsExamined: 0,
				lookupEntriesExamined: 0,
				returnedMessages: 0,
				returnedBoundaries: 0,
				durationMs: 0,
				issues: [],
			},
		};
		f.readRecent.mockImplementationOnce(
			async () =>
				await new Promise<ConversationReadResult>((resolve) => {
					release = () => resolve(missing);
				}),
		);
		const pending = f.domain.dispatch(grant, request);
		await vi.waitFor(() => expect(f.readRecent).toHaveBeenCalledOnce());
		f.loadProject.mockResolvedValueOnce({ ...f.project, repoPath: "/private/relocated" });
		release?.();
		expect(await pending).toEqual({ kind: "error", code: "project_changed" });
		f.readRecent.mockImplementationOnce(
			async () =>
				await new Promise<ConversationReadResult>((resolve) => {
					release = () => resolve(missing);
				}),
		);
		const revoked = f.domain.dispatch(
			grant,
			parseMobileRequest({
				kind: "conversation",
				...project,
				taskId: "active-task",
				taskCreatedAt: 4,
				refresh: true,
			}),
		);
		await vi.waitFor(() => expect(f.readRecent).toHaveBeenCalledTimes(2));
		f.domain.revokeGrant(grant);
		release?.();
		expect(await revoked).toEqual({ kind: "error", code: "not_paired" });
	});

	it("lists only current available projects and saves Create to Review without starting an agent", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const projects = await f.domain.dispatch(grant, parseMobileRequest({ kind: "projects" }));
		expect(projects).toMatchObject({
			kind: "projects",
			projects: [{ projectId: f.project.projectId, name: "Project A" }],
		});
		if (projects.kind !== "projects") throw new Error("Expected project list");
		const createdAt = 20;
		const response = await f.domain.dispatch(
			grant,
			parseMobileRequest({
				kind: "create",
				projectId: f.project.projectId,
				projectToken: projects.projects[0]?.projectToken,
				operationId: "b4a341e1-21d5-4a6a-b01a-d7c8b020c8d3",
				taskId: "967a8f88-4871-4547-9530-a4c42cc51120",
				taskCreatedAt: createdAt,
				expectedRevision: 4,
				title: "Saved from phone",
				prompt: "Do not start yet",
			}),
		);
		expect(response).toMatchObject({
			kind: "mutation",
			operation: { status: "completed", outcomeCode: "completed" },
		});
		expect(f.boardExecute).toHaveBeenCalledOnce();
		expect(f.execute).not.toHaveBeenCalled();
		expect(f.state.board.columns[0]?.cards[0]).toMatchObject({ id: "967a8f88-4871-4547-9530-a4c42cc51120" });
	});

	it("offers the current Git branch (or default on a detached checkout) and saves the selected workspace without launching", async () => {
		const f = fixture();
		f.state.git.currentBranch = "feature/phone";
		f.state.git.defaultBranch = "main";
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		const snapshot = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
		expect(snapshot).toMatchObject({ workspace: { baseRef: "feature/phone" } });
		if (snapshot.kind !== "snapshot") throw new Error("Expected snapshot");
		const create = {
			kind: "create" as const,
			...project,
			operationId: crypto.randomUUID(),
			taskId: crypto.randomUUID(),
			taskCreatedAt: 25,
			expectedRevision: snapshot.revision,
			title: "Isolated",
			prompt: "Save an isolated task",
			workspace: { useWorktree: true, baseRef: snapshot.workspace?.baseRef },
		};
		expect(await f.domain.dispatch(grant, parseMobileRequest(create))).toMatchObject({
			kind: "mutation",
			operation: { status: "completed" },
		});
		expect(f.boardExecute.mock.calls[0]?.[1].command).toMatchObject({
			kind: "create_task",
			columnId: "review",
			baseRef: "feature/phone",
			useWorktree: true,
		});
		expect(f.state.board.columns[0]?.cards[0]).toMatchObject({ baseRef: "feature/phone", useWorktree: true });
		expect(f.execute).not.toHaveBeenCalled();
		// Start uses the saved card; the lifecycle service owns worktree setup and launch.
		expect(
			await f.domain.dispatch(
				grant,
				parseMobileRequest({
					kind: "start",
					...project,
					operationId: crypto.randomUUID(),
					taskId: create.taskId,
					taskCreatedAt: create.taskCreatedAt,
					expectedRevision: f.state.revision,
				}),
			),
		).toMatchObject({ operation: { status: "completed" } });
		expect(f.execute).toHaveBeenCalledWith(
			{ projectId: f.project.projectId, projectPath: f.project.repoPath },
			expect.objectContaining({ kind: "start", taskId: create.taskId, requireExactRevision: true }),
		);

		f.state.git.currentBranch = null;
		const detached = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
		expect(detached).toMatchObject({ workspace: { baseRef: "main" } });
		const shared = parseMobileRequest({
			...create,
			operationId: crypto.randomUUID(),
			taskId: crypto.randomUUID(),
			expectedRevision: f.state.revision,
			workspace: { useWorktree: false, baseRef: "main" },
		});
		expect(await f.domain.dispatch(grant, shared)).toMatchObject({ operation: { status: "completed" } });
		expect(f.boardExecute.mock.calls[1]?.[1].command).toMatchObject({ baseRef: "main", useWorktree: false });
	});

	it("rejects stale or fabricated bases even when the board revision did not change", async () => {
		const f = fixture();
		f.state.git.currentBranch = "main";
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		const request = {
			kind: "create" as const,
			...project,
			operationId: crypto.randomUUID(),
			taskId: crypto.randomUUID(),
			taskCreatedAt: 26,
			expectedRevision: f.state.revision,
			title: null,
			prompt: "Never save on a different branch",
			workspace: { useWorktree: true, baseRef: "main" },
		};
		f.state.git.currentBranch = "new-branch";
		for (const workspace of [
			request.workspace,
			{ useWorktree: false, baseRef: "other-branch" },
			{ useWorktree: true, baseRef: "new-branch" },
		]) {
			if (workspace.baseRef === "new-branch") {
				f.state.git.folderOnly = true;
			}
			expect(
				await f.domain.dispatch(
					grant,
					parseMobileRequest({ ...request, operationId: crypto.randomUUID(), workspace }),
				),
			).toMatchObject({
				operation: { status: "failed", outcomeCode: "invalid_transition" },
			});
		}
		expect(f.boardExecute).not.toHaveBeenCalled();
		const folder = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
		expect(folder).toMatchObject({ workspace: { baseRef: null } });
	});

	it("keeps no-branch projects shared and rejects isolated work without a usable base", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		const snapshot = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
		expect(snapshot).toMatchObject({ workspace: { baseRef: null } });
		const request = {
			kind: "create" as const,
			...project,
			operationId: crypto.randomUUID(),
			taskId: crypto.randomUUID(),
			taskCreatedAt: 27,
			expectedRevision: f.state.revision,
			title: null,
			prompt: "Save without Git",
		};
		expect(
			await f.domain.dispatch(
				grant,
				parseMobileRequest({ ...request, workspace: { useWorktree: true, baseRef: null } }),
			),
		).toMatchObject({
			operation: { status: "failed", outcomeCode: "invalid_transition" },
		});
		expect(f.boardExecute).not.toHaveBeenCalled();
		expect(
			await f.domain.dispatch(
				grant,
				parseMobileRequest({
					...request,
					operationId: crypto.randomUUID(),
					workspace: { useWorktree: false, baseRef: null },
				}),
			),
		).toMatchObject({ operation: { status: "completed" } });
		expect(f.boardExecute.mock.calls[0]?.[1].command).toMatchObject({ baseRef: "", useWorktree: false });
	});

	it("retains grant-scoped operation receipts without replaying an accepted mutation", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const listed = await f.domain.dispatch(grant, parseMobileRequest({ kind: "projects" }));
		if (listed.kind !== "projects") throw new Error("Expected project list");
		const request = parseMobileRequest({
			kind: "create",
			projectId: f.project.projectId,
			projectToken: listed.projects[0]?.projectToken,
			operationId: "3f995a9e-1dc5-4d7d-8f48-796421b8fd9d",
			taskId: "688461c7-6410-4c20-9633-97da42ac3416",
			taskCreatedAt: 30,
			expectedRevision: 4,
			title: null,
			prompt: "Save exactly once",
		});
		if (request.kind !== "create") throw new Error("Expected create request");
		await f.domain.dispatch(grant, request);
		await f.domain.dispatch(grant, request);
		expect(f.boardExecute).toHaveBeenCalledOnce();
		const status = await f.domain.dispatch(
			grant,
			parseMobileRequest({
				kind: "operation",
				projectId: f.project.projectId,
				projectToken: listed.projects[0]?.projectToken,
				operationId: request.operationId,
			}),
		);
		expect(status).toMatchObject({ kind: "operation", operation: { status: "completed" } });
		const conflict = await f.domain.dispatch(grant, { ...request, prompt: "Different payload" });
		expect(conflict).toEqual({ kind: "error", code: "operation_conflict" });
	});

	it("returns a retained pending status to a concurrent retry instead of replaying the operation", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const listed = await f.domain.dispatch(grant, parseMobileRequest({ kind: "projects" }));
		if (listed.kind !== "projects") throw new Error("Expected project list");
		let release: (() => void) | undefined;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		f.boardExecute.mockImplementationOnce(async () => {
			await blocked;
			return { acceptedChange: true, replayed: false };
		});
		const request = parseMobileRequest({
			kind: "create",
			projectId: f.project.projectId,
			projectToken: listed.projects[0]?.projectToken,
			operationId: "ddfc5a89-1582-4393-84c2-e0e82c9425a7",
			taskId: "cf9bc20d-b253-45ce-a843-ca8292b87459",
			taskCreatedAt: 50,
			expectedRevision: 4,
			title: null,
			prompt: "One active save",
		});
		if (request.kind !== "create") throw new Error("Expected create request");
		const first = f.domain.dispatch(grant, request);
		await vi.waitFor(() => expect(f.boardExecute).toHaveBeenCalledOnce());
		expect(await f.domain.dispatch(grant, request)).toMatchObject({
			kind: "mutation",
			operation: { status: "pending", outcomeCode: null },
		});
		release?.();
		expect(await first).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
		expect(f.boardExecute).toHaveBeenCalledOnce();
	});

	it("starts only the observed Review card through the authoritative lifecycle service", async () => {
		const f = fixture();
		f.state.board.columns[0]?.cards.push({
			id: "saved-card",
			title: "Saved",
			prompt: "Saved prompt",
			baseRef: "",
			createdAt: 4,
			updatedAt: 4,
		});
		const grant = f.domain.createGrant();
		const listed = await f.domain.dispatch(grant, parseMobileRequest({ kind: "projects" }));
		if (listed.kind !== "projects") throw new Error("Expected project list");
		const response = await f.domain.dispatch(
			grant,
			parseMobileRequest({
				kind: "start",
				projectId: f.project.projectId,
				projectToken: listed.projects[0]?.projectToken,
				operationId: "b5e6324f-1f7c-4ee0-9ed8-6dcef15a54bd",
				taskId: "saved-card",
				taskCreatedAt: 4,
				expectedRevision: 4,
			}),
		);
		expect(response).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
		expect(f.execute).toHaveBeenCalledWith(
			{ projectId: f.project.projectId, projectPath: f.project.repoPath },
			expect.objectContaining({ kind: "start", taskId: "saved-card", taskCreatedAt: 4, requireExactRevision: true }),
		);
	});

	it("invalidates grants on close instead of retaining a replay-capable receipt cache across restart", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		f.domain.close();
		expect(await f.domain.dispatch(grant, parseMobileRequest({ kind: "projects" }))).toEqual({
			kind: "error",
			code: "not_paired",
		});
	});

	it("does not create after revocation during a blocked state read", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		let release: (() => void) | undefined;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		f.loadState.mockImplementationOnce(async () => {
			await blocked;
			return f.state;
		});
		const request = parseMobileRequest({
			kind: "create",
			...project,
			operationId: crypto.randomUUID(),
			taskId: crypto.randomUUID(),
			taskCreatedAt: 7,
			expectedRevision: 4,
			title: null,
			prompt: "Never save",
		});
		const pending = f.domain.dispatch(grant, request);
		await vi.waitFor(() => expect(f.loadState).toHaveBeenCalledTimes(2));
		f.domain.revokeGrant(grant);
		release?.();
		expect(await pending).toEqual({ kind: "error", code: "not_paired" });
		expect(f.boardExecute).not.toHaveBeenCalled();
	});

	it("does not create after relay admission expires during a blocked state read", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		let release: (() => void) | undefined;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		f.loadState.mockImplementationOnce(async () => {
			await blocked;
			return f.state;
		});
		let admitted = true;
		const request = parseMobileRequest({
			kind: "create",
			...project,
			operationId: crypto.randomUUID(),
			taskId: crypto.randomUUID(),
			taskCreatedAt: 7,
			expectedRevision: 4,
			title: null,
			prompt: "Never save",
		});
		const pending = f.domain.dispatch(
			{
				...grant,
				assertAdmission: () => {
					if (!admitted) throw new Error("Companion request expired.");
				},
			},
			request,
		);
		await vi.waitFor(() => expect(f.loadState).toHaveBeenCalledTimes(2));
		admitted = false;
		release?.();
		expect(await pending).toEqual({ kind: "error", code: "unavailable" });
		expect(f.boardExecute).not.toHaveBeenCalled();
	});

	it("reconciles a postcommit Create throw from the exact board receipt without replay", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		f.boardExecute.mockImplementationOnce(async () => {
			throw new Error("publication after commit failed");
		});
		f.findBoardReceipt.mockResolvedValueOnce({ acceptedChange: true });
		const request = parseMobileRequest({
			kind: "create",
			...project,
			operationId: crypto.randomUUID(),
			taskId: crypto.randomUUID(),
			taskCreatedAt: 7,
			expectedRevision: 4,
			title: null,
			prompt: "Save once",
		});
		expect(await f.domain.dispatch(grant, request)).toMatchObject({
			kind: "mutation",
			operation: { status: "completed" },
		});
		expect(await f.domain.dispatch(grant, request)).toMatchObject({
			kind: "mutation",
			operation: { status: "completed" },
		});
		expect(f.boardExecute).toHaveBeenCalledTimes(1);
		expect(f.findBoardReceipt).toHaveBeenCalledOnce();
	});

	it("retains unknown lifecycle and input post-accept throws, reconciling lifecycle only when a receipt exists", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		activeTask(f);
		const snapshot = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
		if (snapshot.kind !== "snapshot") throw new Error("Expected snapshot");
		const observed = snapshot.tasks[0];
		if (!observed?.launchId || !observed.sessionInstanceId) throw new Error("Expected launch");
		const identity = {
			taskId: observed.taskId,
			taskCreatedAt: observed.taskCreatedAt,
			sessionInstanceId: observed.sessionInstanceId,
			launchId: observed.launchId,
		};
		f.execute.mockImplementation(async () => {
			throw new Error("after lifecycle acceptance");
		});
		const stop = parseMobileRequest({ kind: "stop", ...project, ...identity, operationId: crypto.randomUUID() });
		expect(await f.domain.dispatch(grant, stop)).toMatchObject({
			kind: "mutation",
			operation: { status: "unknown", outcomeCode: null },
		});
		f.getOperation.mockResolvedValueOnce({
			operation: { status: "completed", outcomeCode: "completed" },
		} as RuntimeTaskLifecycleResult);
		const second = parseMobileRequest({ ...stop, operationId: crypto.randomUUID() });
		expect(await f.domain.dispatch(grant, second)).toMatchObject({
			kind: "mutation",
			operation: { status: "completed" },
		});
		f.sendInput.mockImplementationOnce(async () => {
			throw new Error("after PTY delivery");
		});
		const input = parseMobileRequest({
			kind: "input",
			...project,
			...identity,
			operationId: crypto.randomUUID(),
			text: "hello",
			intent: "submit",
		});
		expect(await f.domain.dispatch(grant, input)).toMatchObject({
			kind: "mutation",
			operation: { status: "unknown", outcomeCode: null },
		});
		expect(await f.domain.dispatch(grant, input)).toMatchObject({
			kind: "mutation",
			operation: { status: "unknown" },
		});
		expect(f.sendInput).toHaveBeenCalledOnce();
	});

	it("projects delegation only for exact current Pi work or Claude/Codex user waits", async () => {
		const f = fixture();
		activeTask(f);
		const summary = f.state.sessions["active-task"];
		if (!summary?.sessionInstanceId) throw new Error("Expected active summary");
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		const snapshot = async () => {
			const response = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
			if (response.kind !== "snapshot") throw new Error("Expected snapshot");
			return response.tasks[0];
		};

		summary.agentId = "pi";
		summary.state = "running";
		summary.reviewReason = null;
		summary.nativeWorkEvidence = createTestTaskNativeWorkEvidence({
			provider: "pi",
			sessionInstanceId: summary.sessionInstanceId,
		});
		summary.backgroundSubagentCount = 4;
		expect((await snapshot())?.delegation).toEqual({ activeBackgroundCount: 4, waitingForUserCount: 0 });

		// A zero/unknown native observation clears the aggregate rather than advertising stale work.
		summary.backgroundSubagentCount = null;
		const cleared = await snapshot();
		expect(cleared).not.toHaveProperty("delegation");
		delete summary.backgroundSubagentCount;
		expect((await snapshot())?.delegation).toBeUndefined();
		summary.backgroundSubagentCount = 4;
		summary.nativeWorkEvidence = createTestTaskNativeWorkEvidence({
			provider: "pi",
			sessionInstanceId: "previous-launch",
		});
		expect((await snapshot())?.delegation).toBeUndefined();

		for (const agentId of ["claude", "codex"] as const) {
			summary.agentId = agentId;
			summary.nativeWorkEvidence = createTestTaskNativeWorkEvidence({
				provider: agentId,
				sessionInstanceId: summary.sessionInstanceId,
			});
			summary.subagentInteractions = [
				createTestTaskOutstandingInteraction({
					provider: agentId,
					status: "waiting",
					sessionInstanceId: summary.sessionInstanceId,
				}),
				createTestTaskOutstandingInteraction({
					provider: agentId,
					status: "response_submitted",
					sessionInstanceId: summary.sessionInstanceId,
				}),
				createTestTaskOutstandingInteraction({
					provider: agentId,
					status: "waiting",
					sessionInstanceId: "previous-launch",
				}),
			];
			expect((await snapshot())?.delegation).toEqual({ activeBackgroundCount: null, waitingForUserCount: 1 });
		}

		// Resolved and prior-launch interactions do not leave an input notification behind.
		summary.subagentInteractions = [
			createTestTaskOutstandingInteraction({
				provider: "codex",
				status: "response_submitted",
				sessionInstanceId: summary.sessionInstanceId,
			}),
		];
		expect((await snapshot())?.delegation).toBeUndefined();
	});

	it("offers plain chat only for an authoritative ready launch while Stop remains available", async () => {
		const f = fixture();
		activeTask(f);
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		const snapshot = async () => {
			const response = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
			if (response.kind !== "snapshot") throw new Error("Expected snapshot");
			return response.tasks[0];
		};
		const ready = await snapshot();
		expect(ready).toMatchObject({ canInput: true, canStop: true, indicator: "review_ready" });
		if (!ready?.launchId || !ready.sessionInstanceId) throw new Error("Expected live launch");
		const reply = (intent: "write" | "submit") =>
			parseMobileRequest({
				kind: "input",
				...project,
				taskId: ready.taskId,
				taskCreatedAt: ready.taskCreatedAt,
				sessionInstanceId: ready.sessionInstanceId,
				launchId: ready.launchId,
				operationId: crypto.randomUUID(),
				text: "ordinary chat",
				intent,
			});
		expect(await f.domain.dispatch(grant, reply("submit"))).toMatchObject({
			kind: "mutation",
			operation: { status: "completed" },
		});
		expect(await f.domain.dispatch(grant, reply("write"))).toMatchObject({
			kind: "mutation",
			operation: { status: "completed" },
		});
		expect(f.sendInput).toHaveBeenCalledTimes(2);
		const summary = f.state.sessions[ready.taskId];
		if (!summary) throw new Error("Expected summary");
		for (const interaction of [
			createTestTaskOutstandingInteraction({ kind: "permission", status: "waiting" }),
			createTestTaskOutstandingInteraction({ kind: "question", status: "waiting" }),
			createTestTaskOutstandingInteraction({ kind: "permission", status: "response_submitted" }),
		]) {
			summary.outstandingInteraction = interaction;
			expect(await snapshot()).toMatchObject({ canInput: false, canStop: true });
			expect(await f.domain.dispatch(grant, reply("submit"))).toMatchObject({
				kind: "mutation",
				operation: { status: "failed", outcomeCode: "invalid_transition" },
			});
		}
		summary.outstandingInteraction = null;
		summary.state = "running";
		// An optimistic fresh start does not establish provider work.
		summary.initialWorkConfirmation = { sessionInstanceId: ready.sessionInstanceId, deadlineAt: Date.now() + 45_000 };
		expect(await snapshot()).toMatchObject({ canInput: false, canStop: true, indicator: "running" });
		expect(await f.domain.dispatch(grant, reply("submit"))).toMatchObject({
			operation: { status: "failed", outcomeCode: "invalid_transition" },
		});
		summary.initialWorkConfirmation = null;
		summary.nativeWorkEvidence = createTestTaskNativeWorkEvidence({
			provider: "claude",
			sessionInstanceId: ready.sessionInstanceId,
		});
		expect(await snapshot()).toMatchObject({ canInput: true, canStop: true, indicator: "running" });
		expect(await f.domain.dispatch(grant, reply("submit"))).toMatchObject({
			operation: { status: "completed" },
		});
		expect(f.sendInput).toHaveBeenCalledTimes(3);
		summary.subagentInteractions = [createTestTaskOutstandingInteraction({ kind: "permission", status: "waiting" })];
		expect(await snapshot()).toMatchObject({ canInput: false, indicator: "approval_required" });
		expect(await f.domain.dispatch(grant, reply("submit"))).toMatchObject({
			operation: { status: "failed", outcomeCode: "invalid_transition" },
		});
		summary.subagentInteractions = [];
		summary.nativeWorkEvidence = createTestTaskNativeWorkEvidence({
			provider: "claude",
			sessionInstanceId: "previous-launch",
		});
		expect(await snapshot()).toMatchObject({ canInput: false, indicator: "unconfirmed" });
		summary.nativeWorkEvidence = null;
		summary.state = "awaiting_review";
		summary.reviewReason = "interrupted";
		expect(await snapshot()).toMatchObject({ canInput: false, indicator: "interrupted" });
		expect(await f.domain.dispatch(grant, reply("submit"))).toMatchObject({
			operation: { status: "failed", outcomeCode: "invalid_transition" },
		});
		expect(f.sendInput).toHaveBeenCalledTimes(3);
		summary.reviewReason = "hook";
		expect(await snapshot()).toMatchObject({ canInput: true, canStop: true });
	});

	it.each(["claude", "codex", "pi"] as const)(
		"delivers a multiline %s message as one guarded bracketed paste and never raw Enter bytes",
		async (agentId) => {
			const f = fixture();
			activeTask(f);
			const summary = f.state.sessions["active-task"];
			if (!summary?.sessionInstanceId) throw new Error("Expected live summary");
			summary.agentId = agentId;
			const grant = f.domain.createGrant();
			const project = await listedProject(f, grant);
			const view = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
			if (view.kind !== "snapshot") throw new Error("Expected snapshot");
			const task = view.tasks[0];
			if (!task?.launchId || !task.sessionInstanceId) throw new Error("Expected live launch");
			const writeInput = vi.fn(() => summary);
			f.manager.writeInput = writeInput;
			f.sendInput.mockImplementation(
				async (scope, input, beforeWrite) =>
					await handleSendTaskSessionInput(
						scope,
						{ ...input, replyToSessionInstanceId: input.sessionInstanceId },
						{
							getScopedTerminalManager: f.getTerminalManager,
							taskResourceOperations: new TaskResourceOperationCoordinator(),
							allowMobileWorkingReply: true,
							beforeWrite,
						},
					),
			);
			const input = {
				kind: "input" as const,
				...project,
				taskId: task.taskId,
				taskCreatedAt: task.taskCreatedAt,
				sessionInstanceId: task.sessionInstanceId,
				launchId: task.launchId,
				operationId: crypto.randomUUID(),
				text: "First line\n\nSecond 🌱 line",
				intent: "submit" as const,
				multiline: true as const,
			};
			expect(await f.domain.dispatch(grant, parseMobileRequest(input))).toMatchObject({
				kind: "mutation",
				operation: { status: "completed" },
			});
			expect(f.sendInput).toHaveBeenCalledExactlyOnceWith(
				{ projectId: f.project.projectId, projectPath: f.project.repoPath },
				{
					taskId: task.taskId,
					text: input.text,
					appendNewline: true,
					intent: "submit",
					sessionInstanceId: task.sessionInstanceId,
				},
				expect.any(Function),
			);
			expect(writeInput).toHaveBeenCalledExactlyOnceWith(
				task.taskId,
				Buffer.from("\x1b[200~First line\n\nSecond 🌱 line\x1b[201~\r"),
				{ explicitUserSubmission: true },
			);
			// A repeated operation ID is a receipt lookup, never a second native write.
			expect(await f.domain.dispatch(grant, parseMobileRequest(input))).toMatchObject({
				operation: { status: "completed" },
			});
			expect(writeInput).toHaveBeenCalledTimes(1);
			const unsafeWrite = { ...input, operationId: crypto.randomUUID(), intent: "write" as const };
			expect(await f.domain.dispatch(grant, unsafeWrite)).toMatchObject({
				operation: { status: "failed", outcomeCode: "invalid_transition" },
			});
			expect(writeInput).toHaveBeenCalledTimes(1);
			const unmarkedSubmit = { ...input, operationId: crypto.randomUUID(), multiline: undefined };
			expect(await f.domain.dispatch(grant, unmarkedSubmit)).toMatchObject({
				operation: { status: "failed", outcomeCode: "invalid_transition" },
			});
			expect(writeInput).toHaveBeenCalledTimes(1);
		},
	);

	it.each(["approval", "replacement", "unconfirmed", "interrupted"])(
		"blocks %s transitions at the final native write even when admission saw a working launch",
		async (transition) => {
			const f = fixture();
			activeTask(f);
			const working = f.state.sessions["active-task"];
			if (!working?.sessionInstanceId) throw new Error("Expected live summary");
			working.state = "running";
			working.nativeWorkEvidence = createTestTaskNativeWorkEvidence({
				provider: "claude",
				sessionInstanceId: working.sessionInstanceId,
			});
			const grant = f.domain.createGrant();
			const project = await listedProject(f, grant);
			const snapshot = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
			if (snapshot.kind !== "snapshot") throw new Error("Expected snapshot");
			const ready = snapshot.tasks[0];
			if (!ready?.launchId || !ready.sessionInstanceId) throw new Error("Expected live launch");
			const writeInput = vi.fn(() => f.state.sessions[ready.taskId] ?? null);
			f.manager.writeInput = writeInput;
			let release: (() => void) | undefined;
			const blocked = new Promise<void>((resolve) => {
				release = resolve;
			});
			let entered: (() => void) | undefined;
			const reached = new Promise<void>((resolve) => {
				entered = resolve;
			});
			f.sendInput.mockImplementation(
				async (scope, input, beforeWrite) =>
					await handleSendTaskSessionInput(scope, input, {
						getScopedTerminalManager: f.getTerminalManager,
						taskResourceOperations: new TaskResourceOperationCoordinator(),
						allowMobileWorkingReply: true,
						assertNativeInputAllowed: async () => {
							entered?.();
							await blocked;
						},
						beforeWrite,
					}),
			);
			const pending = f.domain.dispatch(
				grant,
				parseMobileRequest({
					kind: "input",
					...project,
					taskId: ready.taskId,
					taskCreatedAt: ready.taskCreatedAt,
					sessionInstanceId: ready.sessionInstanceId,
					launchId: ready.launchId,
					operationId: crypto.randomUUID(),
					text: "must not approve",
					intent: "submit",
				}),
			);
			await reached;
			const summary = f.state.sessions[ready.taskId];
			if (!summary) throw new Error("Expected summary");
			if (transition === "approval") {
				summary.outstandingInteraction = createTestTaskOutstandingInteraction({ kind: "permission" });
			} else if (transition === "replacement") {
				activeTask(f, ready.taskId, ready.taskCreatedAt, "replacement");
			} else if (transition === "interrupted") {
				summary.state = "awaiting_review";
				summary.reviewReason = "interrupted";
			} else {
				summary.nativeWorkEvidence = null;
			}
			release?.();
			expect(await pending).toMatchObject({ kind: "mutation", operation: { status: "unknown" } });
			expect(writeInput).not.toHaveBeenCalled();
		},
	);

	it("stops release the active output subscription", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		activeTask(f);
		const snapshot = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
		if (snapshot.kind !== "snapshot") throw new Error("Expected snapshot");
		const task = snapshot.tasks[0];
		if (!task?.sessionInstanceId || !task.launchId) throw new Error("Expected launch");
		const exact = {
			taskId: task.taskId,
			taskCreatedAt: task.taskCreatedAt,
			sessionInstanceId: task.sessionInstanceId,
			launchId: task.launchId,
		};
		const dispose = vi.fn();
		f.attach.mockImplementation(() => dispose);
		await f.domain.dispatch(grant, parseMobileRequest({ kind: "output", ...project, ...exact, cursor: null }));
		expect(
			await f.domain.dispatch(
				grant,
				parseMobileRequest({ kind: "stop", ...project, ...exact, operationId: crypto.randomUUID() }),
			),
		).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
		expect(dispose).toHaveBeenCalledOnce();
	});

	it("retains the newest UTF-8 output bytes, disposes replaced selections and expires idle tails", async () => {
		const f = fixture();
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		activeTask(f);
		const snapshot = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
		if (snapshot.kind !== "snapshot") throw new Error("Expected snapshot");
		const first = snapshot.tasks[0];
		if (!first?.launchId || !first.sessionInstanceId) throw new Error("Expected launch");
		const dispose = vi.fn();
		f.attach.mockImplementation((_id, listener) => {
			listener.onOutput(Buffer.from(`${"💡".repeat(1500)}TAIL`));
			return dispose;
		});
		const poll = (task: typeof first) =>
			parseMobileRequest({
				kind: "output",
				...project,
				taskId: task.taskId,
				taskCreatedAt: task.taskCreatedAt,
				sessionInstanceId: task.sessionInstanceId,
				launchId: task.launchId,
				cursor: null,
			});
		const output = await f.domain.dispatch(grant, poll(first));
		if (output.kind !== "output") throw new Error("Expected output");
		expect(output.chunks.join("").endsWith("TAIL")).toBe(true);
		expect(Buffer.byteLength(output.chunks.join(""), "utf8")).toBeLessThanOrEqual(4096);
		const listener = f.attach.mock.lastCall?.[1];
		if (!listener) throw new Error("Expected output listener");
		for (let index = 0; index < 40; index++) listener.onOutput(Buffer.from(`${"🚀".repeat(300)}${index}`));
		const bounded = await f.domain.dispatch(grant, poll(first));
		if (bounded.kind !== "output") throw new Error("Expected bounded output");
		expect(Buffer.byteLength(bounded.chunks.join(""), "utf8")).toBeLessThanOrEqual(32 * 1024);
		expect(bounded.chunks.length).toBeLessThanOrEqual(32);
		expect(bounded.chunks.join("").endsWith("39")).toBe(true);
		for (let index = 2; index <= 5; index++) {
			activeTask(f, "active-task", 4, `session-${index}`);
			const current = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
			if (current.kind !== "snapshot") throw new Error("Expected snapshot");
			const selected = current.tasks[0];
			if (!selected) throw new Error("Expected selected task");
			await f.domain.dispatch(grant, poll(selected));
			expect(dispose).toHaveBeenCalledTimes(index - 1);
		}
		activeTask(f, "another-task");
		vi.useFakeTimers();
		const another = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
		if (another.kind !== "snapshot") throw new Error("Expected snapshot");
		const selected = another.tasks.find((task) => task.taskId === "another-task");
		if (!selected) throw new Error("Expected selected task");
		await f.domain.dispatch(grant, poll(selected));
		expect(dispose).toHaveBeenCalledTimes(5);
		try {
			await vi.advanceTimersByTimeAsync(30_001);
			expect(dispose).toHaveBeenCalledTimes(6);
			await f.domain.dispatch(grant, poll(selected));
			f.domain.revokeGrant(grant);
			expect(dispose).toHaveBeenCalledTimes(7);
		} finally {
			vi.useRealTimers();
			f.domain.close();
		}
	});
});

describe("exact live settings", () => {
	const current = { agentId: "pi" as const, provider: "test", model: "model-a", thinking: "low" };
	const choice = { ...current, model: "model-b", thinking: "high" };
	const catalog = () => ({
		getDefaultAgentId: vi.fn(async () => "pi" as const),
		codexModels: vi.fn(async () => null),
		piModels: vi.fn<NonNullable<MobileRuntimeDomainDependencies["mobileLaunchCatalog"]>["piModels"]>(
			async (_scope, _explicit) => ({
				models: [
					{ provider: "test", id: "model-a", thinkingLevels: ["low", "high"] as ("low" | "high")[] },
					{ provider: "test", id: "model-b", thinkingLevels: ["low", "high"] as ("low" | "high")[] },
				],
				defaultModel: { provider: "test", id: "model-a" },
			}),
		),
	});
	async function setup(status: "ready" | "busy" | "unknown" | "rejected" = "ready") {
		const models = catalog();
		const control = vi.fn(async (_target: unknown, change: unknown, beforeDispatch: () => void) => {
			beforeDispatch();
			return { status, current: change ? choice : current };
		});
		const f = fixture({ mobileLaunchCatalog: models, liveSettings: control });
		activeTask(f);
		const summary = f.state.sessions["active-task"];
		if (!summary) throw new Error("Missing summary");
		summary.agentId = "pi";
		summary.resumeSessionId = "provider-uuid";
		const grant = f.domain.createGrant();
		const project = await listedProject(f, grant);
		const snapshot = await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...project }));
		if (snapshot.kind !== "snapshot") throw new Error("Expected snapshot");
		const row = snapshot.tasks[0];
		if (!row?.launchId || !row.sessionInstanceId) throw new Error("Expected exact launch");
		const identity = {
			...project,
			taskId: row.taskId,
			taskCreatedAt: row.taskCreatedAt,
			launchId: row.launchId,
			sessionInstanceId: row.sessionInstanceId,
		};
		return { f, models, control, grant, identity };
	}

	it("projects only catalog-validated effective settings; unsupported providers never invoke the bridge", async () => {
		const { f, models, control, grant, identity } = await setup();
		const read = await f.domain.dispatch(grant, parseMobileRequest({ kind: "liveSettings", ...identity }));
		expect(read).toMatchObject({
			kind: "liveSettings",
			status: "ready",
			current,
			catalog: { agentId: "pi", models: [{ id: "model-a" }, { id: "model-b" }] },
		});
		expect(parseMobileResponse(read)).toEqual(read);
		expect(models.piModels).toHaveBeenCalledWith(expect.anything(), true);
		expect(control.mock.calls[0]?.[0]).toMatchObject({
			projectPath: f.project.repoPath,
			resumeSessionId: "provider-uuid",
			sessionInstanceId: identity.sessionInstanceId,
		});
		const summary = f.state.sessions[identity.taskId];
		if (!summary) throw new Error("Missing summary");
		summary.agentId = "claude";
		summary.resumeSessionId = null;
		expect(await f.domain.dispatch(grant, parseMobileRequest({ kind: "liveSettings", ...identity }))).toMatchObject({
			kind: "liveSettings",
			status: "unsupported",
		});
		expect(control).toHaveBeenCalledTimes(1);
	});

	it("fails closed on stale identity, busy state and revoked grants", async () => {
		const { f, control, grant, identity } = await setup("busy");
		expect(await f.domain.dispatch(grant, parseMobileRequest({ kind: "liveSettings", ...identity }))).toMatchObject({
			status: "busy",
		});
		const mutate = (operationId = crypto.randomUUID()) =>
			parseMobileRequest({
				kind: "changeLiveSettings",
				...identity,
				operationId,
				expected: current,
				choice,
			});
		expect(await f.domain.dispatch(grant, mutate())).toMatchObject({
			operation: { status: "failed", outcomeCode: "busy" },
		});
		const summary = f.state.sessions[identity.taskId];
		if (!summary) throw new Error("Missing summary");
		summary.resumeSessionId = "different-provider-uuid";
		expect(await f.domain.dispatch(grant, mutate())).toMatchObject({ operation: { status: "failed" } });
		summary.resumeSessionId = "provider-uuid";
		f.identity.mockReturnValue({ sessionInstanceId: "replacement" });
		expect(await f.domain.dispatch(grant, mutate())).toMatchObject({ operation: { status: "failed" } });
		f.domain.revokeGrant(grant);
		expect(await f.domain.dispatch(grant, mutate())).toEqual({ kind: "error", code: "not_paired" });
		expect(control).toHaveBeenCalledTimes(3);
	});

	it("does not dispatch after identity/revocation changes during fresh discovery", async () => {
		const { f, models, control, grant, identity } = await setup();
		let release: (() => void) | undefined;
		models.piModels.mockImplementationOnce(
			async () =>
				await new Promise((resolve) => {
					release = () =>
						resolve({
							models: [{ provider: "test", id: "model-a", thinkingLevels: ["low"] }],
							defaultModel: { provider: "test", id: "model-a" },
						});
				}),
		);
		const request = parseMobileRequest({
			kind: "changeLiveSettings",
			...identity,
			operationId: crypto.randomUUID(),
			expected: current,
			choice,
		});
		const pending = f.domain.dispatch(grant, request);
		await vi.waitFor(() => expect(models.piModels).toHaveBeenCalledOnce());
		const summary = f.state.sessions[identity.taskId];
		if (!summary) throw new Error("Missing summary");
		summary.sessionInstanceId = "replacement";
		release?.();
		expect(await pending).toMatchObject({ operation: { status: "failed" } });
		expect(control).not.toHaveBeenCalled();
		summary.sessionInstanceId = identity.sessionInstanceId;
		models.piModels.mockImplementationOnce(
			async () =>
				await new Promise((resolve) => {
					release = () =>
						resolve({
							models: [{ provider: "test", id: "model-a", thinkingLevels: ["low"] }],
							defaultModel: { provider: "test", id: "model-a" },
						});
				}),
		);
		const revoked = f.domain.dispatch(grant, parseMobileRequest({ ...request, operationId: crypto.randomUUID() }));
		await vi.waitFor(() => expect(models.piModels).toHaveBeenCalledTimes(2));
		f.domain.revokeGrant(grant);
		release?.();
		expect(await revoked).toEqual({ kind: "error", code: "not_paired" });
		expect(control).not.toHaveBeenCalled();
	});

	it("does not retarget a provider UUID replaced during catalog discovery on the same PTY", async () => {
		const { f, models, control, grant, identity } = await setup();
		const summary = f.state.sessions[identity.taskId];
		if (!summary) throw new Error("Missing summary");
		let release: (() => void) | undefined;
		models.piModels.mockImplementationOnce(
			async () =>
				await new Promise((resolve) => {
					release = () =>
						resolve({
							models: [
								{ provider: "test", id: "model-a", thinkingLevels: ["low", "high"] },
								{ provider: "test", id: "model-b", thinkingLevels: ["low", "high"] },
							],
						});
				}),
		);
		const request = parseMobileRequest({
			kind: "changeLiveSettings",
			...identity,
			operationId: crypto.randomUUID(),
			expected: current,
			choice,
		});
		const pending = f.domain.dispatch(grant, request);
		await vi.waitFor(() => expect(models.piModels).toHaveBeenCalledOnce());
		summary.resumeSessionId = "replacement-uuid";
		release?.();
		expect(await pending).toMatchObject({ operation: { status: "failed" } });
		expect(control).not.toHaveBeenCalled();
	});

	it("blocks working turns and fallback catalogs before any native write", async () => {
		const { f, models, control, grant, identity } = await setup();
		const summary = f.state.sessions[identity.taskId];
		if (!summary) throw new Error("Missing summary");
		const request = parseMobileRequest({
			kind: "changeLiveSettings",
			...identity,
			operationId: crypto.randomUUID(),
			expected: current,
			choice,
		});
		summary.state = "running";
		expect(await f.domain.dispatch(grant, request)).toMatchObject({
			operation: { status: "failed", outcomeCode: "busy" },
		});
		expect(control).not.toHaveBeenCalled();
		summary.state = "awaiting_review";
		models.piModels.mockResolvedValueOnce({
			models: [{ provider: "test", id: "model-a", thinkingLevels: ["low"] }],
			defaultModel: { provider: "test", id: "model-a" },
			usingCachedModels: true,
		});
		expect(
			await f.domain.dispatch(grant, parseMobileRequest({ ...request, operationId: crypto.randomUUID() })),
		).toMatchObject({ operation: { status: "unknown" } });
		expect(control).not.toHaveBeenCalled();
	});

	it("rejects a stale expected value before native mutation without retrying it", async () => {
		const { f, control, grant, identity } = await setup();
		const stale = parseMobileRequest({
			kind: "changeLiveSettings",
			...identity,
			operationId: crypto.randomUUID(),
			expected: choice,
			choice: current,
		});
		expect(await f.domain.dispatch(grant, stale)).toMatchObject({
			operation: { status: "failed", outcomeCode: "invalid_transition" },
		});
		expect(control).toHaveBeenCalledOnce();
		expect(control.mock.calls[0]?.[1]).toBeUndefined();
		expect(await f.domain.dispatch(grant, stale)).toMatchObject({ operation: { status: "failed" } });
		expect(control).toHaveBeenCalledOnce();
	});

	it("does not claim completion after native ownership changes during acknowledgement", async () => {
		const { f, control, grant, identity } = await setup();
		const summary = f.state.sessions[identity.taskId];
		if (!summary) throw new Error("Missing summary");
		control.mockImplementationOnce(async (_target, _change, beforeDispatch) => {
			beforeDispatch();
			return { status: "ready", current };
		});
		control.mockImplementationOnce(async (_target, _change, beforeDispatch) => {
			beforeDispatch();
			summary.resumeSessionId = "new-provider-uuid";
			return { status: "ready", current: choice };
		});
		const request = parseMobileRequest({
			kind: "changeLiveSettings",
			...identity,
			operationId: crypto.randomUUID(),
			expected: current,
			choice,
		});
		expect(await f.domain.dispatch(grant, request)).toMatchObject({ operation: { status: "unknown" } });
		expect(await f.domain.dispatch(grant, request)).toMatchObject({ operation: { status: "unknown" } });
		expect(control).toHaveBeenCalledTimes(2);
	});

	it("rejects unadvertised settings, retains unknown readback and never replays an operation", async () => {
		const { f, control, grant, identity } = await setup();
		const request = parseMobileRequest({
			kind: "changeLiveSettings",
			...identity,
			operationId: crypto.randomUUID(),
			expected: current,
			choice,
		});
		const invalid = parseMobileRequest({
			...request,
			operationId: crypto.randomUUID(),
			choice: { ...choice, provider: "forged" },
		});
		expect(await f.domain.dispatch(grant, invalid)).toMatchObject({ operation: { status: "failed" } });
		expect(control).not.toHaveBeenCalled();
		control.mockImplementationOnce(async (_target, _change, beforeDispatch) => {
			beforeDispatch();
			return { status: "ready", current }; // Preflight confirms the expected value.
		});
		control.mockImplementationOnce(async (_target, _change, beforeDispatch) => {
			beforeDispatch();
			return { status: "ready", current }; // Positive readback, but not the chosen effective value.
		});
		expect(await f.domain.dispatch(grant, request)).toMatchObject({ operation: { status: "unknown" } });
		expect(await f.domain.dispatch(grant, request)).toMatchObject({ operation: { status: "unknown" } });
		if (request.kind !== "changeLiveSettings") throw new Error("Expected live change");
		expect(
			await f.domain.dispatch(
				grant,
				parseMobileRequest({
					kind: "operation",
					projectId: identity.projectId,
					projectToken: identity.projectToken,
					operationId: request.operationId,
				}),
			),
		).toMatchObject({ operation: { status: "unknown" } });
		expect(await f.domain.dispatch(grant, { ...request, expected: choice })).toEqual({
			kind: "error",
			code: "operation_conflict",
		});
		expect(control).toHaveBeenCalledTimes(2);
		const next = parseMobileRequest({ ...request, operationId: crypto.randomUUID() });
		expect(await f.domain.dispatch(grant, next)).toMatchObject({ operation: { status: "completed" } });
		expect(control).toHaveBeenCalledTimes(4);
	});
});
