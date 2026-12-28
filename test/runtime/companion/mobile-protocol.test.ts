import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
	MOBILE_MAX_CONVERSATION_BYTES,
	MOBILE_MAX_OUTPUT_BYTES,
	MOBILE_MAX_SNAPSHOT_BYTES,
	MOBILE_TASK_PAGE_SIZE,
	mobileRequestSchema,
	mobileResponseSchema,
	parseMobileRequest,
	parseMobileResponse,
} from "../../../src/companion/mobile-protocol";

const project = { projectId: "project-1", projectToken: "grant-location-token" };
const task = { taskId: "task-1", taskCreatedAt: 1234 };
const launch = { sessionInstanceId: "session-1", launchId: "launch-1" };
const operationId = randomUUID();
const card = {
	...task,
	title: "Saved",
	columnId: "review",
	indicator: null,
	state: "review",
	preview: null,
	sessionInstanceId: null,
	launchId: null,
	canStart: true,
	canStop: false,
	canInput: false,
};

describe("mobile relay protocol", () => {
	it("accepts the bounded project list and snapshot but does not leak paths, board or session fields", () => {
		expect(parseMobileRequest({ kind: "projects" })).toEqual({ kind: "projects" });
		expect(parseMobileRequest({ kind: "snapshot", ...project })).toMatchObject(project);
		expect(parseMobileResponse({ kind: "projects", projects: [{ ...project, name: "Project" }] }).kind).toBe(
			"projects",
		);
		const snapshot = { kind: "snapshot", ...project, projectName: "Project", revision: 2, tasks: [card] };
		expect(parseMobileResponse(snapshot)).toEqual(snapshot);
		expect(mobileResponseSchema.safeParse({ ...snapshot, repoPath: "secret" }).success).toBe(false);
		expect(mobileResponseSchema.safeParse({ ...snapshot, tasks: [{ ...card, prompt: "secret" }] }).success).toBe(
			false,
		);
		expect(
			mobileResponseSchema.safeParse({ kind: "projects", projects: [{ ...project, name: "X", path: "private" }] })
				.success,
		).toBe(false);
	});

	it("accepts strictly bounded read-only Activity discovery without mutation identities", () => {
		expect(parseMobileRequest({ kind: "activity" })).toEqual({ kind: "activity" });
		expect(mobileRequestSchema.safeParse({ kind: "activity", projectId: "other" }).success).toBe(false);
		const activity = {
			kind: "activity",
			partial: false,
			tasks: [
				{
					...project,
					projectName: "Project",
					taskId: task.taskId,
					taskCreatedAt: task.taskCreatedAt,
					title: "Saved",
					columnId: "review",
					indicator: "review_ready",
					state: "review",
					preview: null,
				},
			],
		};
		expect(parseMobileResponse(activity)).toEqual(activity);
		for (const field of [
			{ launchId: "secret" },
			{ canStart: true },
			{ sessionInstanceId: "private" },
			{ path: "/private" },
		]) {
			expect(
				mobileResponseSchema.safeParse({ ...activity, tasks: [{ ...activity.tasks[0], ...field }] }).success,
			).toBe(false);
		}
		expect(mobileResponseSchema.safeParse({ ...activity, tasks: Array(65).fill(activity.tasks[0]) }).success).toBe(
			false,
		);
		expect(
			mobileResponseSchema.safeParse({ ...activity, tasks: [{ ...activity.tasks[0], preview: "x".repeat(501) }] })
				.success,
		).toBe(false);
		expect(mobileResponseSchema.safeParse({ ...activity, partial: undefined }).success).toBe(false);
	});

	it("keeps bounded task discovery, exact focus, and legacy complete snapshots distinct", () => {
		const request = { kind: "taskPage", ...project, page: 0 };
		expect(parseMobileRequest(request)).toEqual(request);
		expect(parseMobileRequest({ ...request, focus: task })).toEqual({ ...request, focus: task });
		for (const invalid of [
			{ page: -1 },
			{ page: 0.5 },
			{ projectToken: undefined },
			{ focus: { taskId: task.taskId } },
			{ focus: { ...task, ...launch } },
			{ operationId },
			{ kind: "snapshot" },
		])
			expect(mobileRequestSchema.safeParse({ ...request, ...invalid }).success).toBe(false);
		const row = { ...task, title: "Saved", columnId: "review", indicator: null, state: "review" };
		const page = { ...request, projectName: "Demo", revision: 1, total: 1, rows: [row], focusedTask: card };
		expect(parseMobileResponse(page)).toEqual(page);
		for (const invalid of [
			{ kind: "snapshot" },
			{ tasks: [card] },
			{ rows: [card] },
			{ rows: [{ ...row, canStart: true }] },
			{ rows: [{ ...row, ...launch }] },
			{ rows: Array(MOBILE_TASK_PAGE_SIZE + 1).fill(row) },
			{ focusedTask: { ...card, prompt: "private" } },
		])
			expect(mobileResponseSchema.safeParse({ ...page, ...invalid }).success).toBe(false);
	});

	it("accepts optional task identity hints on all lists and rejects invalid or ambiguous hints", () => {
		const activityTask = {
			...project,
			...task,
			projectName: "Project",
			title: "Saved",
			columnId: "review",
			indicator: null,
			state: "review",
			preview: null,
		};
		for (const [response, row] of [
			[{ kind: "activity", partial: false }, activityTask],
			[{ kind: "snapshot", ...project, projectName: "Project", revision: 2 }, card],
			[
				{ kind: "trashList", ...project, revision: 2 },
				{ ...task, title: "Saved" },
			],
		] as const) {
			for (const fields of [
				{},
				{ branch: "feature/翻訳", shared: true },
				{ baseRef: "origin/main", taskColor: "#B3a5FF" },
			]) {
				const valid = { ...response, tasks: [{ ...row, ...fields }] };
				expect(parseMobileResponse(valid)).toEqual(valid);
			}
			for (const invalid of [
				{ branch: "topic", baseRef: "main" },
				{ baseRef: "\u001b[2Jmain" },
				{ branch: "main\u202espoof" },
				{ branch: "/private/root" },
				{ branch: "C:\\private\\root" },
				{ branch: "../root" },
				{ branch: "topic//child" },
				{ branch: "" },
				{ branch: "x".repeat(129) },
				{ shared: false },
				{ workingDirectory: "/private/root" },
				{ taskColor: "#abc" },
				{ taskColor: "#B3A5FF88" },
				{ taskColor: "#B3A5FF\n" },
				{ taskColor: "#B3A5FF;background:red" },
				{ taskColor: "url(https://example.invalid)" },
				{ taskColor: null },
				{ colorIndex: 63 },
			]) {
				expect(mobileResponseSchema.safeParse({ ...response, tasks: [{ ...row, ...invalid }] }).success).toBe(
					false,
				);
			}
		}
	});

	it("accepts only the positive Git hint on Project snapshots and Activity rows", () => {
		const activityTask = {
			...project,
			...task,
			projectName: "Project",
			title: "Saved",
			columnId: "review",
			indicator: null,
			state: "review",
			preview: null,
		};
		for (const [response, row] of [
			[{ kind: "snapshot", ...project, projectName: "Project", revision: 2 }, card],
			[{ kind: "activity", partial: false }, activityTask],
		] as const) {
			for (const fields of [{}, { hasUncommittedChanges: true }]) {
				const valid = { ...response, tasks: [{ ...row, ...fields }] };
				expect(parseMobileResponse(valid)).toEqual(valid);
			}
			for (const invalid of [
				{ hasUncommittedChanges: false },
				{ hasUncommittedChanges: 2 },
				{ hasUncommittedChanges: null },
				{ changedFiles: 2 },
				{ worktreePath: "/private/repository" },
				{ files: ["private.ts"] },
			]) {
				expect(mobileResponseSchema.safeParse({ ...response, tasks: [{ ...row, ...invalid }] }).success).toBe(
					false,
				);
			}
		}
		expect(
			mobileResponseSchema.safeParse({
				kind: "trashList",
				...project,
				revision: 2,
				tasks: [{ ...task, title: "Task", hasUncommittedChanges: true }],
			}).success,
		).toBe(false);
	});

	it("accepts the authenticated push opt-in only on a strict projects request", () => {
		expect(parseMobileRequest({ kind: "projects", push: true })).toEqual({ kind: "projects", push: true });
		expect(mobileRequestSchema.safeParse({ kind: "projects", push: false }).success).toBe(false);
		expect(mobileRequestSchema.safeParse({ kind: "projects", push: true, projectId: "not-allowed" }).success).toBe(
			false,
		);
	});

	it("projects only bounded opaque delegation aggregates and omits inactive values", () => {
		const active = { ...card, delegation: { activeBackgroundCount: 4, waitingForUserCount: 0 } };
		const waiting = { ...card, delegation: { activeBackgroundCount: null, waitingForUserCount: 2 } };
		const snapshot = { kind: "snapshot", ...project, projectName: "Project", revision: 2, tasks: [active, waiting] };
		expect(parseMobileResponse(snapshot)).toEqual(snapshot);
		for (const delegation of [
			{ activeBackgroundCount: null, waitingForUserCount: 0 },
			{ activeBackgroundCount: 0, waitingForUserCount: 0 },
			{ activeBackgroundCount: 1000, waitingForUserCount: 0 },
			{ activeBackgroundCount: null, waitingForUserCount: 33 },
			{ activeBackgroundCount: 1, waitingForUserCount: 0, providerAgentId: "private" },
		]) {
			expect(mobileResponseSchema.safeParse({ ...snapshot, tasks: [{ ...card, delegation }] }).success).toBe(false);
		}
		const budgeted = {
			...snapshot,
			tasks: Array.from({ length: 512 }, (_, index) => ({
				...active,
				taskId: `delegated-${index}`,
				preview: "x".repeat(500),
			})),
		};
		expect(new TextEncoder().encode(JSON.stringify(budgeted)).byteLength).toBeGreaterThan(MOBILE_MAX_SNAPSHOT_BYTES);
		expect(mobileResponseSchema.safeParse(budgeted).success).toBe(false);
	});

	it("scopes read-only conversations to an exact card without a launch or operation ID", () => {
		const request = { kind: "conversation", ...project, ...task };
		expect(parseMobileRequest(request)).toEqual(request);
		for (const field of ["taskCreatedAt", "projectToken", "taskId"] as const) {
			expect(mobileRequestSchema.safeParse({ ...request, [field]: undefined }).success).toBe(false);
		}
		expect(mobileRequestSchema.safeParse({ ...request, operationId }).success).toBe(false);
		const response = {
			...request,
			generation: "opaque-generation",
			liveness: "historical",
			entries: [
				{ id: "one", role: "user", text: "Hello" },
				{ id: "two", role: "assistant", text: "Reply", recordedAt: 123 },
				{ id: "three", role: "boundary", text: "", boundaryKind: "history_gap" },
			],
			availability: "degraded",
			partial: true,
			fallback: [],
		};
		expect(parseMobileResponse(response)).toEqual(response);
		expect(mobileResponseSchema.safeParse({ ...response, liveness: "live_stream" }).success).toBe(false);
		for (const extra of [{ sourcePath: "/private/history" }, { thinking: "secret" }, { toolResult: "secret" }]) {
			expect(
				mobileResponseSchema.safeParse({ ...response, entries: [{ ...response.entries[1], ...extra }] }).success,
			).toBe(false);
		}
		expect(
			mobileResponseSchema.safeParse({ ...response, entries: [{ id: "x", role: "tool", text: "secret" }] }).success,
		).toBe(false);
		expect(
			mobileResponseSchema.safeParse({
				...response,
				entries: [{ id: "x", role: "assistant", text: "x".repeat(32 * 1024 + 1) }],
			}).success,
		).toBe(false);
		const oversized = {
			...response,
			entries: Array.from({ length: 28 }, (_, i) => ({ id: `${i}`, role: "assistant", text: "€".repeat(4000) })),
		};
		expect(new TextEncoder().encode(JSON.stringify(oversized)).byteLength).toBeGreaterThan(
			MOBILE_MAX_CONVERSATION_BYTES,
		);
		expect(mobileResponseSchema.safeParse(oversized).success).toBe(false);
	});

	it("create only saves; separate start and exact-session stop require stable identities", () => {
		const create = {
			kind: "create",
			...project,
			operationId,
			taskId: randomUUID(),
			taskCreatedAt: 1234,
			expectedRevision: 4,
			prompt: "Implement mobile workflow",
			title: null,
		};
		expect(parseMobileRequest(create)).toEqual(create);
		expect(mobileRequestSchema.safeParse({ ...create, start: true }).success).toBe(false);
		expect(mobileRequestSchema.safeParse({ ...create, prompt: "x".repeat(4097) }).success).toBe(false);
		expect(mobileRequestSchema.safeParse({ ...create, prompt: "€".repeat(4096) }).success).toBe(false);
		expect(parseMobileRequest({ kind: "start", ...project, ...task, operationId, expectedRevision: 4 }).kind).toBe(
			"start",
		);
		const stop = { kind: "stop", ...project, ...task, ...launch, operationId };
		expect(parseMobileRequest(stop)).toEqual(stop);
		expect(mobileRequestSchema.safeParse({ ...stop, launchId: undefined }).success).toBe(false);
		expect(mobileRequestSchema.safeParse({ ...stop, sessionInstanceId: null }).success).toBe(false);
		expect(mobileRequestSchema.safeParse({ ...stop, projectToken: undefined }).success).toBe(false);
	});

	it("accepts a bounded workspace choice without allowing arbitrary snapshot or Create fields", () => {
		const snapshot = {
			kind: "snapshot",
			...project,
			projectName: "Project",
			revision: 4,
			tasks: [card],
			workspace: { baseRef: "feature/current" },
		};
		expect(parseMobileResponse(snapshot)).toEqual(snapshot);
		expect(parseMobileResponse({ ...snapshot, workspace: { baseRef: null } })).toMatchObject({
			workspace: { baseRef: null },
		});
		const create = {
			kind: "create",
			...project,
			operationId,
			taskId: randomUUID(),
			taskCreatedAt: 1234,
			expectedRevision: 4,
			prompt: "Create",
			title: null,
			workspace: { useWorktree: true, baseRef: "feature/current" },
		};
		expect(parseMobileRequest(create)).toEqual(create);
		expect(parseMobileRequest({ ...create, workspace: { useWorktree: false, baseRef: null } })).toMatchObject({
			workspace: { useWorktree: false, baseRef: null },
		});
		for (const workspace of [
			{},
			{ baseRef: "main", useWorktree: "true" },
			{ baseRef: "main", useWorktree: true, branch: "injected" },
			{ baseRef: "", useWorktree: true },
			{ baseRef: "   ", useWorktree: true },
		]) {
			expect(mobileRequestSchema.safeParse({ ...create, workspace }).success).toBe(false);
		}
		expect(
			mobileResponseSchema.safeParse({ ...snapshot, workspace: { baseRef: "main", path: "/secret" } }).success,
		).toBe(false);
	});

	it("permits LF only in an explicit submit to the exact launch; rejects terminal controls and raw multiline writes", () => {
		const input = { kind: "input", ...project, ...task, ...launch, operationId, text: "hello 🌱", intent: "submit" };
		expect(parseMobileRequest(input)).toEqual(input);
		for (const text of ["first\nsecond", "first\n\n🌱 second", "first\nsecond\n"]) {
			expect(parseMobileRequest({ ...input, text, multiline: true })).toEqual({ ...input, text, multiline: true });
			expect(mobileRequestSchema.safeParse({ ...input, text }).success).toBe(false);
			expect(mobileRequestSchema.safeParse({ ...input, text, multiline: true, intent: "write" }).success).toBe(
				false,
			);
		}
		expect(mobileRequestSchema.safeParse({ ...input, multiline: true }).success).toBe(false);
		for (const text of [
			"\u001b[31m",
			"first\n\u001b[201~second",
			"\u0003",
			"\r",
			"first\r\nsecond",
			"\u007f",
			"\u200b",
			"x".repeat(4097),
		]) {
			expect(
				mobileRequestSchema.safeParse({ ...input, text, multiline: text.includes("\n") || undefined }).success,
			).toBe(false);
		}
		expect(mobileRequestSchema.safeParse({ ...input, intent: "raw" }).success).toBe(false);
		expect(mobileRequestSchema.safeParse({ ...input, launchId: undefined }).success).toBe(false);
	});

	it("requires exact launch and full effective settings for live reads and changes", () => {
		const live = { kind: "liveSettings", ...project, ...task, ...launch };
		expect(parseMobileRequest(live)).toEqual(live);
		for (const key of ["projectToken", "taskCreatedAt", "sessionInstanceId", "launchId"] as const)
			expect(mobileRequestSchema.safeParse({ ...live, [key]: undefined }).success).toBe(false);
		const current = { agentId: "pi", model: "model-a", provider: "test", thinking: "low" };
		const change = {
			...live,
			kind: "changeLiveSettings",
			operationId,
			expected: current,
			choice: { ...current, thinking: "high" },
		};
		expect(parseMobileRequest(change)).toEqual(change);
		expect(mobileRequestSchema.safeParse({ ...change, expected: { agentId: "pi", model: "model-a" } }).success).toBe(
			false,
		);
		expect(mobileRequestSchema.safeParse({ ...change, choice: { ...current, secret: "private" } }).success).toBe(
			false,
		);
		const catalog = {
			agentId: "pi",
			levels: ["low"],
			models: [{ id: "model-a", provider: "test", label: "Model A", levels: ["low", "high"] }],
		};
		expect(parseMobileResponse({ ...live, status: "ready", current, catalog })).toMatchObject({ current });
		expect(mobileResponseSchema.safeParse({ ...live, status: "ready", current }).success).toBe(false);
		expect(mobileResponseSchema.safeParse({ ...live, status: "ready", catalog }).success).toBe(false);
		expect(mobileResponseSchema.safeParse({ ...live, status: "busy" }).success).toBe(true);
		for (const detail of [{ resumeSessionId: "private" }, { rawResponse: "secret" }, { path: "/private" }])
			expect(mobileResponseSchema.safeParse({ ...live, status: "ready", current, catalog, ...detail }).success).toBe(
				false,
			);
	});

	it("models bounded output pages and an explicit replacement after a cursor gap", () => {
		const read = { kind: "output", ...project, ...task, ...launch, cursor: "opaque-cursor" };
		expect(parseMobileRequest(read)).toEqual(read);
		expect(mobileRequestSchema.safeParse({ ...read, cursor: "c".repeat(513) }).success).toBe(false);
		const page = { ...read, status: "reset", cursor: "new-cursor", chunks: ["new screen\n"], hasMore: false };
		expect(parseMobileResponse(page)).toEqual(page);
		expect(mobileResponseSchema.safeParse({ ...page, chunks: ["\u001b[2J"] }).success).toBe(false);
		expect(
			mobileResponseSchema.safeParse({ ...page, chunks: ["€".repeat(MOBILE_MAX_OUTPUT_BYTES / 2)] }).success,
		).toBe(false);
		expect(mobileResponseSchema.safeParse({ ...page, status: "unavailable", chunks: [] }).success).toBe(false);
		expect(
			mobileResponseSchema.safeParse({ ...page, status: "unavailable", cursor: null, chunks: [], hasMore: false })
				.success,
		).toBe(true);
	});

	it("looks up operations in the project scope and represents unknown separately from failure", () => {
		const lookup = { kind: "operation", ...project, operationId };
		expect(parseMobileRequest(lookup)).toEqual(lookup);
		const unknown = { operationId, status: "unknown", outcomeCode: null };
		expect(parseMobileResponse({ kind: "operation", ...project, operation: unknown })).toMatchObject({
			operation: unknown,
		});
		expect(parseMobileResponse({ kind: "mutation", ...project, operation: unknown }).kind).toBe("mutation");
		expect(
			mobileResponseSchema.safeParse({ kind: "operation", projectId: project.projectId, operation: unknown })
				.success,
		).toBe(false);
		expect(
			mobileResponseSchema.safeParse({ kind: "operation", ...project, operation: { ...unknown, error: "secret" } })
				.success,
		).toBe(false);
		expect(parseMobileResponse({ kind: "error", code: "stale_session" })).toEqual({
			kind: "error",
			code: "stale_session",
		});
	});

	it("rejects oversized UTF-8 payloads, too many projects and too many cards", () => {
		const base = { kind: "snapshot", ...project, projectName: "Project", revision: 1 };
		expect(mobileResponseSchema.safeParse({ ...base, tasks: Array.from({ length: 513 }, () => card) }).success).toBe(
			false,
		);
		expect(
			mobileResponseSchema.safeParse({
				kind: "projects",
				projects: Array.from({ length: 257 }, (_, index) => ({ ...project, projectId: `${index}`, name: "X" })),
			}).success,
		).toBe(false);
		const largeCard = { ...card, preview: "€".repeat(500) };
		const oversized = {
			...base,
			tasks: Array.from({ length: 140 }, (_, index) => ({ ...largeCard, taskId: `${index}` })),
		};
		expect(new TextEncoder().encode(JSON.stringify(oversized)).byteLength).toBeGreaterThan(MOBILE_MAX_SNAPSHOT_BYTES);
		expect(mobileResponseSchema.safeParse(oversized).success).toBe(false);
	});
});
