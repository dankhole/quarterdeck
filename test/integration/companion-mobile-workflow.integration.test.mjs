import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createRelay } from "../../relay/relay.js";
import { createPhoneTransport } from "../../src/companion/phone-transport.ts";
import { createCompanionRuntime } from "../../src/companion/runtime.ts";
import { getTaskColumnId, resolveTaskCardColor } from "../../src/core/index.ts";
import { ProjectTaskLifecycleService } from "../../src/server/project-task-lifecycle-service.ts";
import {
	loadProjectContext,
	loadProjectScopeById,
	loadProjectStateById,
	ProjectBoardCommandService,
	ProjectTaskLifecycleOperationStore,
} from "../../src/state/index.ts";
import { createTestTaskOutstandingInteraction, createTestTaskSessionSummary } from "../utilities/task-session-factory.ts";
import { createTempDir, withTemporaryHome } from "../utilities/temp-dir.ts";

const phoneOrigin = "https://phone.invalid";
const relayOrigin = "https://relay.invalid";
let localRelay;

// The real gateway/phone use WSS. Only their socket dials are redirected to this
// disposable loopback HTTP relay; no TLS trust override, public relay or app is used.
function loopback(url) {
	const remote = new URL(url);
	expect(remote.origin).toBe("wss://relay.invalid");
	return `ws://127.0.0.1:${localRelay.server.address().port}${remote.pathname}${remote.search}`;
}
vi.mock("../../src/companion/relay-gateway.js", async (importOriginal) => {
	const original = await importOriginal();
	return {
		...original,
		RelayGateway: class extends original.RelayGateway {
			constructor(adapter) {
				super(adapter, { phone: phoneOrigin, relay: relayOrigin }, (url, options) => new WebSocket(loopback(url), options));
			}
		},
	};
});

// Browser IndexedDB stores a structured-cloned, nonextractable CryptoKey. The same
// store survives constructing a new phone transport after a page reload.
function stubPhoneStorage() {
	const values = new Map();
	let created = false;
	const db = {
		createObjectStore(name) { expect(name).toBe("grant"); },
		close() {},
		transaction(name) {
			expect(name).toBe("grant");
			const tx = {
				error: null,
				objectStore() {
					return {
						get(key) {
							const result = { result: structuredClone(values.get(key)) };
							queueMicrotask(() => tx.oncomplete?.());
							return result;
						},
						put(value, key) {
							expect(value.key).toMatchObject({ extractable: false, usages: ["deriveBits"] });
							values.set(key, structuredClone(value));
							queueMicrotask(() => tx.oncomplete?.());
							return { result: undefined };
						},
						delete(key) {
							values.delete(key);
							queueMicrotask(() => tx.oncomplete?.());
							return { result: undefined };
						},
					};
				},
			};
			return tx;
		},
	};
	vi.stubGlobal("indexedDB", {
		open() {
			const result = { result: db };
			queueMicrotask(() => {
				if (!created) { created = true; result.onupgradeneeded?.(); }
				result.onsuccess?.();
			});
			return result;
		},
	});
	return values;
}

async function response(transport, request) {
	const reply = await transport.request("/mobile", request);
	expect(reply.status).toBe(200);
	return await reply.json();
}

it("runs desktop-wide relay pairing and a two-project phone workflow through runtime state and lifecycle ownership", async () => {
	await withTemporaryHome(async () => {
		const fixture = createTempDir("quarterdeck-mobile-relay-workflow-");
		localRelay = createRelay(phoneOrigin);
		const phones = [];
		let runtime;
		try {
			const projects = [];
			for (const name of ["Atlas", "Beacon"]) {
				const path = join(fixture.path, name);
				mkdirSync(path);
				const { projectId, repoPath } = await loadProjectContext(path, { folderOnly: true });
				projects.push({ projectId, repoPath, displayName: name });
			}
			const sessions = new Map(projects.map(({ projectId }) => [projectId, {}]));
			const boardCommands = new ProjectBoardCommandService({
				getAuthoritativeSessions: (scope) => sessions.get(scope.projectId),
			});
			const operationStore = new ProjectTaskLifecycleOperationStore();
			const boardExecute = vi.spyOn(boardCommands, "execute");
			const starts = vi.fn(async (scope, input, createdAt) => {
				const summary = createTestTaskSessionSummary({
					taskId: input.taskId,
					taskCreatedAt: createdAt,
					sessionInstanceId: randomUUID(),
					launchOperationId: input.launchOperationId,
					state: "awaiting_review", // settled chat with an exact live native session
					reviewReason: "hook",
					agentId: "claude",
					pid: 12345, // synthetic owner, never launched
					startedAt: Date.now(),
				});
				sessions.get(scope.projectId)[input.taskId] = summary;
				return { ok: true, summary };
			});
			const stops = vi.fn(async (scope, taskId, instance) => {
				const active = sessions.get(scope.projectId)[taskId];
				if (instance !== active?.sessionInstanceId) throw new Error("Stop did not target the exact session");
				delete sessions.get(scope.projectId)[taskId];
				return { summary: null, requestedSessionInstanceId: instance, didExit: true, outcome: "exited" };
			});
			const lifecycle = new ProjectTaskLifecycleService({
				boardCommands, operationStore, startTaskSession: starts, stopTaskSession: stops,
				getTaskSessionSummary: (scope, taskId) => sessions.get(scope.projectId)[taskId] ?? null,
			});
			const attach = vi.fn((taskId, listener) => {
				listener.onOutput(Buffer.from("\x1b[31msynthetic output\x1b[0m\n"));
				return () => {};
			});
			const sendInput = vi.fn(async (_scope, _input, assertGrant) => { assertGrant(); return { ok: true }; });
			let dirtyTask;
			runtime = createCompanionRuntime({
				peekTaskUncommittedChanges: (scope, card) =>
					dirtyTask && scope.projectId === dirtyTask.projectId && card.id === dirtyTask.taskId &&
					card.createdAt === dirtyTask.taskCreatedAt ? true : undefined,
				preference: { enabled: false, save: vi.fn() },
				loadProject: loadProjectScopeById,
				listProjects: async () => projects,
				boardCommands,
				lifecycle,
				isClosing: () => false,
				runProjectOperation: (_scope, work) => work(),
				loadState: async (id) => {
					const state = await loadProjectStateById(id);
					if (!state) throw new Error("Synthetic project missing");
					return { ...state, sessions: { ...sessions.get(id) }, availability: { status: "available" } };
				},
				getTerminalManager: async (scope) => ({
					store: { getSummary: (taskId) => sessions.get(scope.projectId)[taskId] ?? null },
					getTaskSessionProcessIdentity: (taskId) => {
						const session = sessions.get(scope.projectId)[taskId];
						return session ? { sessionInstanceId: session.sessionInstanceId } : null;
					},
					attach,
				}),
				sendInput,
				mobileLaunchCatalog: {
					getDefaultAgentId: async () => "claude",
					piModels: async () => null,
					codexModels: async () => null,
				},
			});
			localRelay.server.listen(0, "127.0.0.1");
			await once(localRelay.server, "listening");
			class BrowserSocket extends WebSocket {
				constructor(url) { super(loopback(url), { origin: phoneOrigin }); }
			}
			vi.stubGlobal("WebSocket", BrowserSocket);
			const savedGrant = stubPhoneStorage();
			const manage = runtime.management;
			const enabled = await manage.enable({ transport: "relay", generation: manage.status().preferenceGeneration });
			await vi.waitFor(() => expect(manage.status().relayAvailable).toBe(true));
			expect(enabled).toMatchObject({ enabled: true, transport: "relay", paired: false });
			expect(enabled).not.toHaveProperty("projectId");
			expect(enabled).not.toHaveProperty("port");
			const invite = await manage.pair({ generation: manage.status().generation });
			expect(new URL(invite.url).origin).toBe(phoneOrigin);
			const first = createPhoneTransport(relayOrigin, () => {});
			phones.push(first);
			expect(await (await first.request("/pair", { token: new URL(invite.url).hash.slice(1) })).json()).toEqual({ ok: true });
			const listed = await response(first, { kind: "projects" });
			expect(listed).toMatchObject({ kind: "projects", projects: [
				{ projectId: projects[0].projectId, name: "Atlas" },
				{ projectId: projects[1].projectId, name: "Beacon" },
			] });
			expect(manage.status().paired).toBe(true);
			const addedPath = join(fixture.path, "Cedar");
			mkdirSync(addedPath);
			const added = await loadProjectContext(addedPath, { folderOnly: true });
			projects.push({ projectId: added.projectId, repoPath: added.repoPath, displayName: "Cedar" });
			sessions.set(added.projectId, {});
			const currentProjects = await response(first, { kind: "projects" });
			expect(currentProjects.projects).toMatchObject([
				{ name: "Atlas" }, { name: "Beacon" }, { projectId: added.projectId, name: "Cedar" },
			]);
			const [atlas, beacon] = listed.projects;
			const projectRequest = (project, kind, extra = {}) => ({ kind, projectId: project.projectId, projectToken: project.projectToken, ...extra });
			const gitPath = join(fixture.path, "GitProject");
			mkdirSync(gitPath);
			execFileSync("git", ["-C", gitPath, "init", "-b", "trunk"], { stdio: "ignore" });
			writeFileSync(join(gitPath, "README.md"), "synthetic fixture\n");
			execFileSync("git", ["-C", gitPath, "add", "README.md"], { stdio: "ignore" });
			execFileSync("git", ["-C", gitPath, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture"], { stdio: "ignore" });
			const gitProject = await loadProjectContext(gitPath, { folderOnly: false });
			projects.push({ projectId: gitProject.projectId, repoPath: gitProject.repoPath, displayName: "GitProject" });
			sessions.set(gitProject.projectId, {});
			const gitListed = (await response(first, { kind: "projects" })).projects.find((project) => project.projectId === gitProject.projectId);
			expect(gitListed).toBeDefined();
			const gitBefore = await response(first, projectRequest(gitListed, "snapshot"));
			expect(gitBefore.launchAgentId).toBe("claude");
			expect(await response(first, projectRequest(gitListed, "models", { agentId: "claude" }))).toMatchObject({
				kind: "models",
				agentId: "claude",
				models: expect.arrayContaining([{ id: "sonnet", label: "Sonnet", levels: ["low", "medium", "high", "xhigh", "max"] }]),
				levels: ["low", "medium", "high", "xhigh", "max"],
			});
			const gitTaskId = randomUUID();
			expect(await response(first, projectRequest(gitListed, "create", {
				operationId: randomUUID(), taskId: gitTaskId, taskCreatedAt: Date.now(),
				expectedRevision: gitBefore.revision, title: "Shared checkout", prompt: "Stay on trunk",
			}))).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
			const gitCard = (await loadProjectStateById(gitProject.projectId)).board.columns.flatMap((column) => column.cards).find((card) => card.id === gitTaskId);
			expect(gitCard).toMatchObject({ baseRef: "trunk" });
			expect(gitCard?.workingDirectory).toBeUndefined();
			expect(starts).not.toHaveBeenCalled();
			const atlasBefore = await response(first, projectRequest(atlas, "snapshot"));
			const beaconBefore = await response(first, projectRequest(beacon, "snapshot"));
			expect(atlasBefore).toMatchObject({ kind: "snapshot", tasks: [] });
			expect(beaconBefore).toMatchObject({ kind: "snapshot", tasks: [] });
			const createdId = randomUUID();
			const create = projectRequest(beacon, "create", {
				operationId: randomUUID(), taskId: createdId, taskCreatedAt: Date.now(),
				expectedRevision: beaconBefore.revision, title: "From phone", prompt: "Synthetic safe prompt",
				launch: { agentId: "claude", model: "sonnet", thinking: "high" },
			});
			// Simulate publication failing after the board journal committed. The phone
			// must reconcile the exact durable receipt, never replay Create.
			boardExecute.mockImplementationOnce(async (...args) => {
				await ProjectBoardCommandService.prototype.execute.call(boardCommands, ...args);
				throw new Error("postcommit publication failed");
			});
			const created = await response(first, create);
			if (created.operation.status !== "completed") {
				const causes = await Promise.all(boardExecute.mock.results.map(async ({ value }) => await value.catch((error) => String(error))));
				throw new Error(`Create failed: ${JSON.stringify(created.operation)}; board: ${JSON.stringify(causes)}`);
			}
			expect(created.operation).toEqual(expect.objectContaining({ status: "completed", outcomeCode: "completed" }));
			expect(boardExecute).toHaveBeenCalledTimes(2); // Git and Beacon each create once; no receipt replay mutates.
			expect(starts).not.toHaveBeenCalled();
			expect(getTaskColumnId((await loadProjectStateById(beacon.projectId)).board, createdId)).toBe("review");
			const folderCard = (await loadProjectStateById(beacon.projectId)).board.columns.flatMap((column) => column.cards).find((card) => card.id === createdId);
			expect(folderCard).toMatchObject({ baseRef: "", agentId: "claude", claudeOptions: { model: "sonnet", effort: "high" } });
			expect(folderCard?.workingDirectory).toBeUndefined();
			expect((await response(first, projectRequest(atlas, "snapshot"))).tasks).toEqual([]);
			const saved = await response(first, projectRequest(beacon, "snapshot"));
			expect(saved.tasks).toMatchObject([{
				taskId: createdId,
				canStart: true,
				launch: { agentId: "claude", model: "sonnet", thinking: "high" },
			}]);

			// Trash is a reversible lifecycle transition. Exercise it against the unused,
			// saved Git card so this recovery path neither starts nor stops the live Beacon task.
			const gitSaved = await response(first, projectRequest(gitListed, "snapshot"));
			const gitSavedCard = gitSaved.tasks.find((task) => task.taskId === gitTaskId);
			const gitTaskColor = resolveTaskCardColor(gitTaskId, gitCard.colorIndex);
			const gitIdentity = { taskId: gitTaskId, title: "Shared checkout", baseRef: "trunk", shared: true, taskColor: gitTaskColor };
			expect(gitSavedCard).toMatchObject({ ...gitIdentity, canStart: true, sessionInstanceId: null, launchId: null });
			expect(gitSavedCard).not.toHaveProperty("branch");
			expect(await response(first, projectRequest(gitListed, "trash", {
				operationId: randomUUID(), taskId: gitTaskId, taskCreatedAt: gitSavedCard.taskCreatedAt,
				expectedRevision: gitSaved.revision, sourceColumnId: "review", sessionInstanceId: null, launchId: null,
			}))).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
			expect(boardExecute).toHaveBeenCalledTimes(2); // Trash goes through lifecycle steps, not direct board writes.
			// Lifecycle checks both terminal slots even for a saved card with no active session.
			const gitTerminalChecks = [
				[expect.objectContaining({ projectId: gitProject.projectId }), gitTaskId, undefined],
				[expect.objectContaining({ projectId: gitProject.projectId }), `__detail_terminal__:${gitTaskId}`, undefined],
			];
			expect(stops.mock.calls).toEqual(gitTerminalChecks);
			stops.mockClear();
			expect(getTaskColumnId((await loadProjectStateById(gitProject.projectId)).board, gitTaskId)).toBe("trash");
			const trashed = await response(first, projectRequest(gitListed, "trashList"));
			expect(trashed).toMatchObject({ revision: expect.any(Number), tasks: [{ ...gitIdentity, taskCreatedAt: gitSavedCard.taskCreatedAt }] });
			expect(await response(first, projectRequest(gitListed, "restore", {
				operationId: randomUUID(), taskId: gitTaskId, taskCreatedAt: gitSavedCard.taskCreatedAt, expectedRevision: trashed.revision,
			}))).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
			expect(boardExecute).toHaveBeenCalledTimes(2);
			expect(stops.mock.calls).toEqual(gitTerminalChecks);
			stops.mockClear();
			expect(getTaskColumnId((await loadProjectStateById(gitProject.projectId)).board, gitTaskId)).toBe("review");
			const restoredGit = await response(first, projectRequest(gitListed, "snapshot"));
			expect(restoredGit.tasks).toMatchObject([{ ...gitIdentity, canStart: true }]);
			expect(await response(first, { kind: "activity" })).toEqual({ kind: "activity", partial: false, tasks: [] });

			const card = saved.tasks[0];
			const start = projectRequest(beacon, "start", {
				operationId: randomUUID(), taskId: card.taskId, taskCreatedAt: card.taskCreatedAt, expectedRevision: saved.revision,
			});
			expect(await response(first, start)).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
			expect(starts).toHaveBeenCalledExactlyOnceWith(
				{ projectId: beacon.projectId, projectPath: projects[1].repoPath },
				expect.objectContaining({ taskId: createdId, prompt: "Synthetic safe prompt", resumeConversation: false }),
				card.taskCreatedAt, expect.objectContaining({ id: createdId, agentId: "claude", claudeOptions: { model: "sonnet", effort: "high" } }),
			);
			expect(getTaskColumnId((await loadProjectStateById(beacon.projectId)).board, createdId)).toBe("in_progress");
			const active = (await response(first, projectRequest(beacon, "snapshot"))).tasks[0];
			expect(active).toMatchObject({ canInput: true, canStop: true, sessionInstanceId: expect.any(String), launchId: expect.any(String) });
			// Save desktop task metadata without changing the fixture's live checkout.
			const gitBranch = "feature/saved-task";
			const gitWithBranch = await boardCommands.execute({ projectId: gitProject.projectId, projectPath: gitProject.repoPath }, {
				commandId: randomUUID(), expectedRevision: restoredGit.revision,
				command: { kind: "patch_task", taskId: gitTaskId, branch: gitBranch, updatedAt: Date.now() },
			});
			expect(await response(first, projectRequest(gitListed, "start", {
				operationId: randomUUID(), taskId: gitTaskId, taskCreatedAt: gitSavedCard.taskCreatedAt,
				expectedRevision: gitWithBranch.state.revision,
			}))).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
			const gitSnapshotRequest = projectRequest(gitListed, "snapshot");
			const beforeDirtySnapshot = await response(first, gitSnapshotRequest);
			const beforeDirtyActivity = await response(first, { kind: "activity" });
			// Supply cached desktop evidence without changing or scanning the checkout.
			dirtyTask = { projectId: gitProject.projectId, taskId: gitTaskId, taskCreatedAt: gitSavedCard.taskCreatedAt };
			const withDirtyFlag = (tasks) => tasks.map((task) => task.taskId === gitTaskId
				? { ...task, hasUncommittedChanges: true } : task);
			const dirtySnapshot = await response(first, gitSnapshotRequest);
			const activity = await response(first, { kind: "activity" });
			expect(dirtySnapshot).toEqual({ ...beforeDirtySnapshot, tasks: withDirtyFlag(beforeDirtySnapshot.tasks) });
			expect(activity).toEqual({ ...beforeDirtyActivity, tasks: withDirtyFlag(beforeDirtyActivity.tasks) });
			const dirtyCard = dirtySnapshot.tasks.find((task) => task.taskId === gitTaskId);
			expect(dirtyCard).toHaveProperty("hasUncommittedChanges", true);
			expect(dirtyCard).not.toHaveProperty("workingDirectory");
			for (const payload of [dirtySnapshot, activity]) {
				expect(JSON.stringify(payload)).not.toContain(JSON.stringify(gitProject.repoPath).slice(1, -1));
			}
			const beaconSnapshot = await response(first, projectRequest(beacon, "snapshot"));
			expect(beaconSnapshot.tasks.find((task) => task.taskId === createdId)).toEqual(active);
			expect(active).not.toHaveProperty("hasUncommittedChanges");
			expect(activity).toMatchObject({ kind: "activity", partial: false, tasks: expect.arrayContaining([
				{ projectId: beacon.projectId, projectToken: beacon.projectToken, projectName: "Beacon", taskId: createdId, taskCreatedAt: card.taskCreatedAt, shared: true, taskColor: resolveTaskCardColor(createdId, folderCard.colorIndex) },
				{ projectId: gitListed.projectId, projectToken: gitListed.projectToken, projectName: "GitProject", taskId: gitTaskId, taskCreatedAt: gitSavedCard.taskCreatedAt, branch: gitBranch, shared: true, hasUncommittedChanges: true, taskColor: gitTaskColor },
			].map((entry) => expect.objectContaining(entry))) });
			expect(activity.tasks).toHaveLength(2);
			const beaconActivity = activity.tasks.find((task) => task.taskId === createdId);
			expect(beaconActivity).not.toHaveProperty("branch");
			expect(beaconActivity).not.toHaveProperty("hasUncommittedChanges");
			for (const row of activity.tasks) {
				expect(row).not.toHaveProperty("baseRef");
				expect(row).not.toHaveProperty("workingDirectory");
				expect(row).not.toHaveProperty("sessionInstanceId");
				expect(row).not.toHaveProperty("launchId");
				expect(row).not.toHaveProperty("canInput");
			}
			const exact = { taskId: active.taskId, taskCreatedAt: active.taskCreatedAt, sessionInstanceId: active.sessionInstanceId, launchId: active.launchId };
			const output = await response(first, projectRequest(beacon, "output", { ...exact, cursor: null }));
			expect(output).toMatchObject({ kind: "output", status: "reset", chunks: ["synthetic output\n"], cursor: expect.any(String) });
			expect(attach).toHaveBeenCalledWith(createdId, expect.objectContaining({ onOutput: expect.any(Function) }));
			const input = projectRequest(beacon, "input", { ...exact, operationId: randomUUID(), text: "Safe follow-up", intent: "submit" });
			expect(await response(first, input)).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
			expect(sendInput).toHaveBeenCalledExactlyOnceWith(
				{ projectId: beacon.projectId, projectPath: projects[1].repoPath },
				{ taskId: createdId, text: "Safe follow-up", appendNewline: true, intent: "submit", sessionInstanceId: active.sessionInstanceId },
				expect.any(Function),
			);
			const multiline = projectRequest(beacon, "input", {
				...exact, operationId: randomUUID(), text: "First line\n\nSecond line", intent: "submit", multiline: true,
			});
			expect(await response(first, multiline)).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
			expect(sendInput).toHaveBeenNthCalledWith(2,
				{ projectId: beacon.projectId, projectPath: projects[1].repoPath },
				{ taskId: createdId, text: "First line\n\nSecond line", appendNewline: true, intent: "submit", sessionInstanceId: active.sessionInstanceId },
				expect.any(Function),
			);
			// Closing the browser drops the relay room; a newly constructed phone reads its
			// durable device grant and resumes without rescanning or replaying input.
			first.close();
			expect(savedGrant.get("device")?.key.extractable).toBe(false);
			const reloaded = createPhoneTransport(relayOrigin, () => {});
			phones.push(reloaded);
			expect(await response(reloaded, { kind: "activity" })).toEqual(activity);
			expect(await response(reloaded, { kind: "projects" })).toMatchObject({ kind: "projects", projects: [...currentProjects.projects, gitListed] });
			expect((await response(reloaded, projectRequest(beacon, "output", { ...exact, cursor: null }))).chunks).toContain("synthetic output\n");
			expect(sendInput).toHaveBeenCalledTimes(2);
			// An approval can arrive after the phone observed a ready chat. Keep Stop,
			// but neither advertise nor accept input for the same live PTY.
			sessions.get(beacon.projectId)[createdId].outstandingInteraction = createTestTaskOutstandingInteraction({
				kind: "permission",
				sessionInstanceId: exact.sessionInstanceId,
			});
			expect((await response(reloaded, projectRequest(beacon, "snapshot"))).tasks[0]).toMatchObject({
				canInput: false, canStop: true, indicator: "approval_required",
			});
			expect(await response(reloaded, projectRequest(beacon, "input", {
				...exact, operationId: randomUUID(), text: "not approval", intent: "submit",
			}))).toMatchObject({ kind: "mutation", operation: { status: "failed", outcomeCode: "invalid_transition" } });
			expect(sendInput).toHaveBeenCalledTimes(2);
			const stop = projectRequest(beacon, "stop", { ...exact, operationId: randomUUID() });
			expect(await response(reloaded, stop)).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
			expect(stops).toHaveBeenCalledExactlyOnceWith(
				{ projectId: beacon.projectId, projectPath: projects[1].repoPath }, createdId, active.sessionInstanceId,
			);
			expect((await response(reloaded, projectRequest(beacon, "snapshot"))).tasks[0].canStop).toBe(false);
			// The cache still reports dirty for this exact task after it moves to Trash.
			const gitTaskIdentity = { taskId: gitTaskId, taskCreatedAt: dirtyCard.taskCreatedAt };
			expect(await response(reloaded, projectRequest(gitListed, "stop", {
				...gitTaskIdentity, operationId: randomUUID(),
				sessionInstanceId: dirtyCard.sessionInstanceId, launchId: dirtyCard.launchId,
			}))).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
			const stoppedGit = await response(reloaded, gitSnapshotRequest);
			expect(await response(reloaded, projectRequest(gitListed, "trash", {
				...gitTaskIdentity, operationId: randomUUID(), expectedRevision: stoppedGit.revision,
				sourceColumnId: stoppedGit.tasks[0].columnId, sessionInstanceId: null, launchId: null,
			}))).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
			const dirtyTrash = await response(reloaded, projectRequest(gitListed, "trashList"));
			expect(dirtyTrash.tasks).toEqual([{ ...gitTaskIdentity, title: gitIdentity.title, shared: true, branch: gitBranch, taskColor: gitTaskColor }]);
			await manage.revoke({ generation: manage.status().generation });
			expect(manage.status()).toMatchObject({ enabled: true, paired: false });
			const revoked = createPhoneTransport(relayOrigin, () => {});
			phones.push(revoked);
			await expect(revoked.request("/mobile", { kind: "projects" }, AbortSignal.timeout(750))).rejects.toThrow();
			// Two exact-session stops, followed by Trash checking both now-empty terminal slots.
			expect(stops.mock.calls).toEqual([
				[{ projectId: beacon.projectId, projectPath: projects[1].repoPath }, createdId, active.sessionInstanceId],
				[{ projectId: gitProject.projectId, projectPath: gitProject.repoPath }, gitTaskId, dirtyCard.sessionInstanceId],
				...gitTerminalChecks,
			]);
		} finally {
			for (const phone of phones) phone.close();
			await runtime?.shutdown();
			await localRelay.close();
			localRelay = undefined;
			vi.unstubAllGlobals();
			fixture.cleanup();
		}
	});
}, 30_000);
