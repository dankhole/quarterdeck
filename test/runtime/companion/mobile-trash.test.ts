import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { mobileRequestSchema, parseMobileRequest, parseMobileResponse } from "../../../src/companion/mobile-protocol";
import { mobileRefreshIcon } from "../../../src/companion/mobile-refresh-icon";
import { MobileRuntimeDomain } from "../../../src/companion/mobile-runtime-domain";
import { mobileCss } from "../../../src/companion/mobile-shell";
import { mobileThreadStylesCss } from "../../../src/companion/mobile-thread-styles";
import {
	buildMobileTrashViewJs,
	mobileTrashCss,
	mobileTrashDialogHtml,
} from "../../../src/companion/mobile-trash-view";
import {
	type RuntimeTaskLifecycleResult,
	resolveTaskCardColor,
	runtimeProjectStateResponseSchema,
} from "../../../src/core";
import type { TerminalSessionManager } from "../../../src/terminal";
import { createTestTaskSessionSummary } from "../../utilities/task-session-factory";

const project = { projectId: "project-a", repoPath: "/private/a", displayName: "Project A" };
const taskId = "task-a";
const taskCreatedAt = 4;
const card = (id: string, title: string, createdAt = taskCreatedAt) => ({
	id,
	title,
	prompt: "Private prompt never shown in Trash",
	baseRef: "",
	createdAt,
	updatedAt: createdAt,
});

function fixture() {
	const state = runtimeProjectStateResponseSchema.parse({
		repoPath: project.repoPath,
		statePath: "/private/state",
		git: { currentBranch: null, defaultBranch: null, branches: [] },
		availability: { status: "available" },
		revision: 4,
		board: {
			columns: [
				{ id: "in_progress", title: "In Progress", cards: [card(taskId, "Working")] },
				{ id: "review", title: "Review", cards: [card("review-task", "Saved", 5)] },
				{ id: "trash", title: "Trash", cards: [card("discarded", "Discarded", 6)] },
			],
		},
		sessions: {
			[taskId]: createTestTaskSessionSummary({
				taskId,
				taskCreatedAt,
				sessionInstanceId: "session-1",
				pid: 42,
				agentId: "claude",
				state: "awaiting_review",
				reviewReason: "hook",
			}),
		},
	});
	const execute = vi.fn(
		async () =>
			({
				ok: true,
				operation: { status: "completed", outcomeCode: "completed" },
			}) as unknown as RuntimeTaskLifecycleResult,
	);
	const getOperation = vi.fn(async () => null as RuntimeTaskLifecycleResult | null);
	const loadState = vi.fn(async () => state);
	const identity = vi.fn((id: string) => (id === taskId ? { sessionInstanceId: "session-1" } : null));
	const manager = { getTaskSessionProcessIdentity: identity } as unknown as TerminalSessionManager;
	const domain = new MobileRuntimeDomain({
		listProjects: async () => [project],
		loadProject: async (id) => (id === project.projectId ? project : null),
		runProjectOperation: async (_scope, work) => await work(),
		loadState,
		boardCommands: { execute: vi.fn() },
		findBoardReceipt: vi.fn(async () => null),
		lifecycle: { execute, getOperation },
		getTerminalManager: vi.fn(async () => manager),
		sendInput: vi.fn(),
		isClosing: () => false,
	});
	return { domain, state, execute, getOperation, loadState, identity };
}

async function paired(f: ReturnType<typeof fixture>) {
	const grant = f.domain.createGrant();
	const listed = await f.domain.dispatch(grant, parseMobileRequest({ kind: "projects" }));
	if (listed.kind !== "projects" || !listed.projects[0]) throw new Error("Expected paired project");
	return { grant, scope: { projectId: project.projectId, projectToken: listed.projects[0].projectToken } };
}

const mutation = (scope: { projectId: string; projectToken: string }, kind: "trash" | "restore", task = taskId) => ({
	kind,
	...scope,
	operationId: crypto.randomUUID(),
	taskId: task,
	taskCreatedAt: task === taskId ? taskCreatedAt : task === "discarded" ? 6 : 5,
	expectedRevision: 4,
});

async function snapshot(
	f: ReturnType<typeof fixture>,
	grant: ReturnType<MobileRuntimeDomain["createGrant"]>,
	scope: { projectId: string; projectToken: string },
) {
	return parseMobileResponse(await f.domain.dispatch(grant, parseMobileRequest({ kind: "snapshot", ...scope })));
}

describe("relay-only mobile Trash", () => {
	it("gives Trash a dedicated task list and reserves the sheet for confirmation", () => {
		expect(mobileTrashDialogHtml).toContain('aria-label="Back to project tasks"');
		expect(mobileTrashDialogHtml).toContain('class="phone-task-list" aria-label="Trashed tasks"');
		expect(mobileTrashDialogHtml).toContain('class="phone-task-card task-reference"');
		expect(mobileTrashDialogHtml).not.toContain('id="trash-confirm-warning"');
		expect(mobileTrashCss).toContain("height:100dvh");
		expect(mobileTrashCss).toContain("#trash-dialog:has(#trash-list-panel[hidden])");
		expect(mobileTrashCss).toContain("min-height:44px");
		expect(mobileTrashCss).toMatch(
			/#trash-list \.phone-task-mark--neutral\s*\{[^}]*margin-inline-start:-4px;[^}]*margin-inline-end:4px/,
		);
		expect(mobileTrashDialogHtml).not.toContain('class="phone-task-card phone-task-card--list"');
	});

	it("shares bottom-sheet confirmation layout with Stop without changing the full-screen Trash list", () => {
		expect(mobileTrashCss).toMatch(/#trash-dialog\s*\{[^}]*height:100dvh/);
		expect(mobileTrashDialogHtml).toContain('id="trash-list-panel"');
		expect(mobileTrashDialogHtml).toContain('id="cancel-trash-action" type="button">Cancel</button>');
		expect(mobileTrashDialogHtml).toContain('id="confirm-trash-action" type="button"');
		expect(mobileTrashDialogHtml).toContain('id="trash-confirm-title" class="phone-task-title"');
		expect(mobileTrashDialogHtml).toContain('id="trash-project-badge"');
		expect(mobileThreadStylesCss).toMatch(
			/:is\(#stop-confirm,#trash-dialog:has\(#trash-list-panel\[hidden\]\)\)\s*\{[^}]*width:min\(420px,calc\(100% - 24px\)\);[^}]*margin:0 auto max\(12px,env\(safe-area-inset-bottom\)\);[^}]*border-radius:20px/,
		);
		expect(mobileCss).toMatch(
			/dialog :is\([^)]*#stop-confirm-heading[^)]*#trash-title\)\s*\{[^}]*font-size:18px;[^}]*font-weight:var\(--qd-weight-dialog-display\)/,
		);
		expect(mobileTrashCss).toMatch(
			/#trash-dialog:has\(#trash-list-panel\[hidden\]\) #trash-heading\s*\{[^}]*padding:16px/,
		);
		expect(mobileThreadStylesCss).toMatch(
			/:is\(#stop-confirm \.stop-confirm-actions,#trash-dialog \.trash-dialog-actions\)\s*\{[^}]*grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/,
		);
		expect(mobileThreadStylesCss).toMatch(
			/:is\(#stop-confirm \.stop-confirm-actions button,#trash-dialog \.trash-dialog-actions button\)\s*\{[^}]*min-height:var\(--phone-control-target\)/,
		);
		expect(mobileThreadStylesCss).toMatch(
			/#trash-dialog #confirm-trash-action\[data-kind=restore\]\s*\{[^}]*background:var\(--phone-action\)/,
		);
		expect(mobileThreadStylesCss).toMatch(
			/:is\(#stop-confirm #confirm-stop,#trash-dialog #confirm-trash-action\)\s*\{[^}]*color:var\(--phone-error\)/,
		);
		expect(mobileTrashCss).toContain(":is(#close-trash,#refresh-trash) { display:none }");
	});

	it("keeps navigation, the title, raised project identity and icon-only refresh in one header", () => {
		const header = mobileTrashDialogHtml.match(/<header id="trash-heading">([\s\S]*?)<\/header>/)?.[1] ?? "";
		expect(header).toMatch(/id="close-trash".*id="trash-title".*id="trash-project-badge".*id="refresh-trash"/s);
		expect(header).toContain('<span class="sr-only">Project: </span>');
		expect(header).toContain('class="phone-identity-end"');
		expect(header).toContain(`aria-label="Refresh Trash" title="Refresh Trash">${mobileRefreshIcon}</button>`);
		expect(mobileTrashCss).toMatch(/#trash-heading\s*\{[^}]*flex-wrap:nowrap/);
		expect(mobileTrashCss).not.toContain("#trash-project {");
		expect(mobileCss).toMatch(
			/\.phone-project-badge \.phone-project-name\s*\{[^}]*text-overflow:ellipsis; white-space:nowrap/,
		);
		expect(mobileTrashCss).toMatch(/#trash-heading button[^}]*min-width:44px; min-height:44px/);
	});

	it("renders workspace indicators when the Trash script is mounted on its own", () => {
		class TrashNode {
			className = "";
			innerHTML = "";
			attributes = new Map<string, string>();
			children: TrashNode[] = [];
			styles = new Map<string, string>();
			style = {
				setProperty: (name: string, value: string) => this.styles.set(name, value),
				removeProperty: (name: string) => this.styles.delete(name),
			};
			constructor(
				readonly tag: string,
				public textContent = "",
			) {}
			append(...children: TrashNode[]) {
				this.children.push(...children);
			}
			replaceChildren(...children: TrashNode[]) {
				this.children = children;
			}
			setAttribute(name: string, value: string) {
				this.attributes.set(name, value);
			}
			querySelector(selector: string): TrashNode | null {
				return selector === ".phone-project-name"
					? (this.children.find((child) => child.className === "phone-project-name") ?? null)
					: null;
			}
		}
		const list = new TrashNode("ul");
		const badge = new TrashNode("p");
		const projectName = new TrashNode("span");
		projectName.className = "phone-project-name";
		badge.append(projectName);
		runInNewContext(
			`${buildMobileTrashViewJs()}
			trashEntries = [
				{ taskId: 'old', taskCreatedAt: 4, title: 'Old task', baseRef: 'origin/release', shared: true, taskColor: '#B3A5FF' },
				{ taskId: 'other', taskCreatedAt: 5, title: 'Other task' }
			];
			renderTrashEntries();
			renderTrashConfirmationTask(trashEntries[0]);`,
			{
				byId: (id: string) =>
					id === "trash-list" ? list : id === "trash-project-badge" ? badge : new TrashNode("div"),
				currentSnapshot: { projectId: "harbor", projectName: "Harbor" },
				snapshotProjectName: (snapshot: { projectName: string }) => snapshot.projectName,
				snapshotProjectId: (snapshot: { projectId: string }) => snapshot.projectId,
				node: (tag: string, text?: string) => new TrashNode(tag, text),
			},
		);
		expect(projectName.textContent).toBe("Harbor");
		expect(badge.styles.get("--phone-project-color")).toBe(resolveTaskCardColor("harbor"));
		expect(list.children.map((row) => row.className)).toEqual(Array(2).fill("phone-task-card phone-task-card--list"));
		expect(list.children[0].styles.get("--phone-task-tint")).toBe("#B3A5FF");
		expect(list.children[1].styles.has("--phone-task-tint")).toBe(false);
		const [marker, content, restore] = list.children[0].children;
		expect(marker.className).toBe("phone-task-mark phone-task-mark--neutral");
		expect(marker.innerHTML).toMatch(/<svg[^>]*width="16"/);
		const emptyMeta = list.children[1].children[1].children[1];
		expect(emptyMeta.className).toBe("phone-task-meta");
		expect(emptyMeta.children).toHaveLength(0);
		const [branch, shared] = content.children[1].children[0].children;
		expect(branch.children[0].textContent).toBe("from origin/release");
		expect(shared.textContent).toBe("Shared");
		expect(restore.attributes.get("aria-label")).toBe("Restore Old task, from origin/release, Shared");
	});

	it("advertises Trash without leaking its rows in the ordinary snapshot; lists only minimal trashed identities", async () => {
		const f = fixture();
		const { grant, scope } = await paired(f);
		const ordinary = await snapshot(f, grant, scope);
		if (ordinary.kind !== "snapshot") throw new Error("Expected snapshot");
		expect(ordinary.trashEnabled).toBe(true);
		expect(ordinary.tasks.map((task) => task.taskId)).toEqual([taskId, "review-task"]);
		expect(JSON.stringify(ordinary)).not.toContain("discarded");
		const listed = parseMobileResponse(
			await f.domain.dispatch(grant, parseMobileRequest({ kind: "trashList", ...scope })),
		);
		expect(listed).toEqual({
			kind: "trashList",
			...scope,
			revision: 4,
			tasks: [
				{ taskId: "discarded", taskCreatedAt: 6, title: "Discarded", taskColor: resolveTaskCardColor("discarded") },
			],
		});
		expect(JSON.stringify(listed)).not.toMatch(/Private prompt|session-1|resumeSessionId|launchId|preview/);
	});

	it("accepts only the narrow Trash grammar; exposes neither permanent delete nor other task access", async () => {
		const f = fixture();
		const { grant, scope } = await paired(f);
		const list = { kind: "trashList", ...scope };
		expect(mobileRequestSchema.safeParse(list).success).toBe(true);
		for (const extra of [{ taskId: "discarded" }, { prompt: "leak" }, { cursor: null }]) {
			expect(mobileRequestSchema.safeParse({ ...list, ...extra }).success).toBe(false);
		}
		expect(mobileRequestSchema.safeParse({ kind: "delete", ...scope, taskId: "discarded" }).success).toBe(false);
		expect(
			mobileRequestSchema.safeParse({ ...mutation(scope, "restore", "discarded"), sourceColumnId: "trash" }).success,
		).toBe(false);
		expect(
			mobileRequestSchema.safeParse({
				...mutation(scope, "trash"),
				sourceColumnId: "trash",
				sessionInstanceId: null,
				launchId: null,
			}).success,
		).toBe(false);
		for (const kind of ["conversation", "start"] as const) {
			const request = parseMobileRequest({
				kind,
				...scope,
				taskId: "discarded",
				taskCreatedAt: 6,
				...(kind === "start" ? { operationId: crypto.randomUUID(), expectedRevision: 4 } : {}),
			});
			expect(await f.domain.dispatch(grant, request)).toMatchObject(
				kind === "conversation"
					? { kind: "error", code: "task_changed" }
					: { kind: "mutation", operation: { status: "failed", outcomeCode: "stale_task" } },
			);
		}
		for (const kind of ["stop", "input", "output"] as const) {
			const request = parseMobileRequest({
				kind,
				...scope,
				taskId: "discarded",
				taskCreatedAt: 6,
				sessionInstanceId: "session-1",
				launchId: "opaque-launch",
				...(kind === "output" ? { cursor: null } : { operationId: crypto.randomUUID() }),
				...(kind === "input" ? { text: "hello", intent: "submit" } : {}),
			});
			expect(await f.domain.dispatch(grant, request)).toMatchObject(
				kind === "output"
					? { kind: "output", status: "unavailable", chunks: [] }
					: { kind: "mutation", operation: { status: "failed" } },
			);
		}
		expect(f.execute).not.toHaveBeenCalled();
	});

	it("trashes only the exact source and current launch via lifecycle, and retries by receipt without a second effect", async () => {
		const f = fixture();
		const { grant, scope } = await paired(f);
		const view = await snapshot(f, grant, scope);
		if (view.kind !== "snapshot") throw new Error("Expected snapshot");
		const working = view.tasks.find((task) => task.taskId === taskId);
		if (!working?.launchId || !working.sessionInstanceId) throw new Error("Expected live launch");
		const request = parseMobileRequest({
			...mutation(scope, "trash"),
			sourceColumnId: "in_progress",
			sessionInstanceId: working.sessionInstanceId,
			launchId: working.launchId,
		});
		expect(await f.domain.dispatch(grant, request)).toMatchObject({
			kind: "mutation",
			operation: { status: "completed" },
		});
		expect(f.execute).toHaveBeenCalledExactlyOnceWith(
			{ projectId: project.projectId, projectPath: project.repoPath },
			expect.objectContaining({
				kind: "trash",
				taskId,
				taskCreatedAt,
				sourceColumnId: "in_progress",
				expectedRevision: 4,
			}),
		);
		expect(await f.domain.dispatch(grant, request)).toMatchObject({
			kind: "mutation",
			operation: { status: "completed" },
		});
		expect(f.execute).toHaveBeenCalledTimes(1);
		expect(await f.domain.dispatch(grant, parseMobileRequest({ ...request, sourceColumnId: "review" }))).toEqual({
			kind: "error",
			code: "operation_conflict",
		});
	});

	it("fails closed on stale revision, wrong source/card incarnation, and replacement launch", async () => {
		const f = fixture();
		const { grant, scope } = await paired(f);
		const view = await snapshot(f, grant, scope);
		if (view.kind !== "snapshot") throw new Error("Expected snapshot");
		const working = view.tasks.find((task) => task.taskId === taskId);
		if (!working?.launchId || !working.sessionInstanceId) throw new Error("Expected live launch");
		const valid = {
			...mutation(scope, "trash"),
			sourceColumnId: "in_progress",
			sessionInstanceId: working.sessionInstanceId,
			launchId: working.launchId,
		};
		const failed = async (changes: Record<string, unknown>, outcomeCode: string) => {
			expect(
				await f.domain.dispatch(
					grant,
					parseMobileRequest({ ...valid, ...changes, operationId: crypto.randomUUID() }),
				),
			).toMatchObject({ kind: "mutation", operation: { status: "failed", outcomeCode } });
		};
		await failed({ expectedRevision: 3 }, "revision_conflict");
		await failed({ sourceColumnId: "review" }, "invalid_transition");
		await failed({ taskCreatedAt: 99 }, "stale_task");
		f.state.sessions[taskId] = createTestTaskSessionSummary({
			taskId,
			taskCreatedAt,
			sessionInstanceId: "replacement",
			pid: 43,
		});
		await failed({}, "invalid_transition");
		expect(f.execute).not.toHaveBeenCalled();
	});

	it("rejects a replaced live manager process even when the persisted launch still matches", async () => {
		const f = fixture();
		const { grant, scope } = await paired(f);
		const view = await snapshot(f, grant, scope);
		if (view.kind !== "snapshot") throw new Error("Expected snapshot");
		const working = view.tasks.find((task) => task.taskId === taskId);
		if (!working?.launchId || !working.sessionInstanceId) throw new Error("Expected live launch");
		f.identity.mockReturnValue({ sessionInstanceId: "replacement" });
		expect(
			await f.domain.dispatch(
				grant,
				parseMobileRequest({
					...mutation(scope, "trash"),
					sourceColumnId: "in_progress",
					sessionInstanceId: working.sessionInstanceId,
					launchId: working.launchId,
				}),
			),
		).toMatchObject({ kind: "mutation", operation: { status: "failed", outcomeCode: "invalid_transition" } });
		expect(f.execute).not.toHaveBeenCalled();
	});

	it("trashes a stopped task with retained session identity but no live launch ID", async () => {
		const f = fixture();
		const summary = f.state.sessions[taskId];
		if (!summary) throw new Error("Expected saved summary");
		summary.pid = null;
		f.identity.mockReturnValue(null);
		const { grant, scope } = await paired(f);
		const view = await snapshot(f, grant, scope);
		if (view.kind !== "snapshot") throw new Error("Expected snapshot");
		const stopped = view.tasks.find((task) => task.taskId === taskId);
		expect(stopped).toMatchObject({ sessionInstanceId: "session-1", launchId: null });
		const request = {
			...mutation(scope, "trash"),
			sourceColumnId: "in_progress",
			sessionInstanceId: stopped?.sessionInstanceId,
			launchId: null,
		};
		expect(await f.domain.dispatch(grant, parseMobileRequest(request))).toMatchObject({
			kind: "mutation",
			operation: { status: "completed" },
		});
		expect(f.execute).toHaveBeenCalledOnce();
		// A retained provider identity is not a live PTY: a fabricated launch is rejected.
		expect(
			await f.domain.dispatch(
				grant,
				parseMobileRequest({ ...request, launchId: "fabricated", operationId: crypto.randomUUID() }),
			),
		).toMatchObject({ kind: "mutation", operation: { status: "failed", outcomeCode: "invalid_transition" } });
		expect(f.execute).toHaveBeenCalledOnce();
	});

	it("restores only the exact trashed card at the observed revision, without launch credentials", async () => {
		const f = fixture();
		const { grant, scope } = await paired(f);
		const request = parseMobileRequest(mutation(scope, "restore", "discarded"));
		expect(await f.domain.dispatch(grant, request)).toMatchObject({
			kind: "mutation",
			operation: { status: "completed" },
		});
		expect(f.execute).toHaveBeenCalledExactlyOnceWith(
			{ projectId: project.projectId, projectPath: project.repoPath },
			expect.objectContaining({
				kind: "restore",
				taskId: "discarded",
				taskCreatedAt: 6,
				expectedRevision: 4,
			}),
		);
		expect(await f.domain.dispatch(grant, request)).toMatchObject({
			kind: "mutation",
			operation: { status: "completed" },
		});
		expect(f.execute).toHaveBeenCalledTimes(1);
		for (const changes of [
			{ expectedRevision: 3 },
			{ taskCreatedAt: 99 },
			{ taskId: "review-task", taskCreatedAt: 5 },
		]) {
			expect(
				await f.domain.dispatch(
					grant,
					parseMobileRequest({ ...request, ...changes, operationId: crypto.randomUUID() }),
				),
			).toMatchObject({ kind: "mutation", operation: { status: "failed" } });
		}
		expect(f.execute).toHaveBeenCalledTimes(1);
	});

	it("requires the current grant and project token for listing and effects", async () => {
		const f = fixture();
		const { grant, scope } = await paired(f);
		const wrong = { ...scope, projectToken: "another-token" };
		expect(await f.domain.dispatch(grant, parseMobileRequest({ kind: "trashList", ...wrong }))).toEqual({
			kind: "error",
			code: "project_changed",
		});
		const other = f.domain.createGrant();
		expect(await f.domain.dispatch(other, parseMobileRequest({ kind: "trashList", ...scope }))).toEqual({
			kind: "error",
			code: "project_changed",
		});
		f.domain.revokeGrant(grant);
		expect(await f.domain.dispatch(grant, parseMobileRequest({ kind: "trashList", ...scope }))).toEqual({
			kind: "error",
			code: "not_paired",
		});
		expect(await f.domain.dispatch(grant, parseMobileRequest(mutation(scope, "restore", "discarded")))).toEqual({
			kind: "error",
			code: "not_paired",
		});
		expect(f.execute).not.toHaveBeenCalled();
	});
});
