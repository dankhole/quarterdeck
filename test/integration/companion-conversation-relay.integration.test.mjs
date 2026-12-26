import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createRelay } from "../../relay/relay.js";
import { MOBILE_MAX_CONVERSATION_BYTES } from "../../src/companion/mobile-protocol.ts";
import { createPhoneTransport } from "../../src/companion/phone-transport.ts";
import { createCompanionRuntime } from "../../src/companion/runtime.ts";
import { createConversationReadService } from "../../src/conversation/conversation-read-service.ts";
import { ProjectTaskLifecycleService } from "../../src/server/project-task-lifecycle-service.ts";
import { createRuntimeConversationReaders } from "../../src/server/runtime-server.ts";
import {
	loadProjectContext, loadProjectScopeById, loadProjectStateById,
	ProjectBoardCommandService, ProjectTaskLifecycleOperationStore,
} from "../../src/state/index.ts";
import { createTestTaskSessionSummary } from "../utilities/task-session-factory.ts";
import { createTempDir, withTemporaryHome } from "../utilities/temp-dir.ts";

const phoneOrigin = "https://phone.invalid";
const relayOrigin = "https://relay.invalid";
let localRelay;

// Only the real gateway's/phone's socket dials are redirected to a disposable
// loopback relay. No public relay, desktop app, provider CLI or real profile.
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

// IndexedDB keeps a structured-cloned, nonextractable device key across a phone reload.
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
			const request = { result: db };
			queueMicrotask(() => {
				if (!created) { created = true; request.onupgradeneeded?.(); }
				request.onsuccess?.();
			});
			return request;
		},
	});
}

async function mobile(phone, request) {
	const reply = await phone.request("/mobile", request);
	expect(reply.status).toBe(200);
	return reply.json();
}

async function writeHistory(provider, directory, checkout) {
	const roots = {
		claude: join(directory, "claude", "projects"),
		codex: join(directory, "codex", "sessions"),
	};
	let path;
	let sessionId;
	if (provider === "pi") {
		sessionId = "pi-synthetic-session";
		path = join(directory, "pi", "provider-selected.jsonl");
		const record = (id, parentId, type, extra = {}) =>
			JSON.stringify({ id, parentId, type, timestamp: "2026-08-24T12:00:00Z", ...extra });
		const text = (value) => [{ type: "text", text: value }];
		const message = (role, content) => ({ role, content, timestamp: 1, ...(role === "assistant" ? { stopReason: "stop" } : {}) });
		const lines = [
			JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: checkout, timestamp: "2026-08-24T12:00:00Z" }),
			record("u1", null, "message", { message: message("user", text("Inspect the failing test.")) }),
			record("a1", "u1", "message", { message: message("assistant", [
				{ type: "thinking", thinking: "private reasoning" },
				{ type: "toolCall", id: "tool", name: "read", arguments: { secret: "secret tool output" } },
				{ type: "text", text: "The assertion uses the wrong expected value." },
			]) }),
			record("off-branch", "u1", "message", { message: message("assistant", text("off-branch secret")) }),
			record("u2", "a1", "message", { message: message("user", "Please correct it.") }),
			record("a2", "u2", "message", { message: message("assistant", text("Fixed and the focused test now passes.")) }),
		];
		await mkdir(join(directory, "pi"), { recursive: true });
		await writeFile(path, `${lines.join("\n")}\n`);
	} else {
		sessionId = `${provider}-session-fixture`;
		path = provider === "claude"
			? join(roots.claude, "isolated-project", `${sessionId}.jsonl`)
			: join(roots.codex, "2026", "08", "24", `rollout-2026-08-24-${sessionId}.jsonl`);
		const history = await readFile(join(process.cwd(), "test", "fixtures", "conversation", provider, "normal.jsonl"));
		await mkdir(join(path, ".."), { recursive: true });
		await writeFile(path, history);
	}
	return { path, sessionId, roots };
}

it.each(["claude", "codex", "pi"])("reads a synthetic %s conversation across desktop relay → phone without widening authority", async (provider) => {
	await withTemporaryHome(async () => {
		const fixture = createTempDir(`quarterdeck-phone-conversation-${provider}-`);
		localRelay = createRelay(phoneOrigin);
		const phones = [];
		let runtime;
		try {
			const checkout = join(fixture.path, "checkout");
			await mkdir(checkout);
			const project = await loadProjectContext(checkout, { folderOnly: true });
			const history = await writeHistory(provider, fixture.path, checkout);
			const sessions = {};
			const reads = createConversationReadService({
				sessions: { resolveTaskSession: async (projectId, taskId) => {
					const summary = sessions[taskId];
					return projectId === project.projectId && summary ? {
						projectId, taskId, agentId: summary.agentId,
						providerSessionId: summary.resumeSessionId,
						sessionInstanceId: summary.sessionInstanceId,
						sessionLaunchPath: summary.sessionLaunchPath,
					} : null;
				} },
				roots: { claude: [history.roots.claude], codex: [history.roots.codex] },
				hints: { getHint: (_projectId, _taskId, providerSessionId) =>
					provider === "pi" && providerSessionId === history.sessionId
						? { providerId: "pi", providerSessionId, sessionInstanceId: "synthetic-launch", sourcePath: history.path }
						: null },
			});
			const readRecent = vi.spyOn(reads, "readRecent");
			const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => sessions });
			const lifecycle = new ProjectTaskLifecycleService({
				boardCommands, operationStore: new ProjectTaskLifecycleOperationStore(),
				startTaskSession: vi.fn(), stopTaskSession: vi.fn(),
				getTaskSessionSummary: (_scope, taskId) => sessions[taskId] ?? null,
			});
			runtime = createCompanionRuntime({
				loadProject: loadProjectScopeById,
				listProjects: async () => [{ projectId: project.projectId, repoPath: project.repoPath, displayName: "Synthetic" }],
				preference: { enabled: false, save: vi.fn() },
				boardCommands, lifecycle,
				conversationReads: reads,
				isClosing: () => false,
				runProjectOperation: (_scope, work) => work(),
				loadState: async (id) => {
					const state = await loadProjectStateById(id);
					if (!state) throw new Error("Synthetic project missing");
					return { ...state, sessions: { ...sessions }, availability: { status: "available" } };
				},
				getTerminalManager: async () => ({ attach: vi.fn() }),
				sendInput: vi.fn(),
			});
			localRelay.server.listen(0, "127.0.0.1");
			await once(localRelay.server, "listening");
			class BrowserSocket extends WebSocket {
				constructor(url) { super(loopback(url), { origin: phoneOrigin }); }
			}
			vi.stubGlobal("WebSocket", BrowserSocket);
			stubPhoneStorage();
			const manage = runtime.management;
			await manage.enable({ transport: "relay", generation: manage.status().preferenceGeneration });
			await vi.waitFor(() => expect(manage.status().relayAvailable).toBe(true));
			const invite = await manage.pair({ generation: manage.status().generation });
			const first = createPhoneTransport(relayOrigin, () => {});
			phones.push(first);
			expect((await first.request("/pair", { token: new URL(invite.url).hash.slice(1) })).status).toBe(200);
			const [listed] = (await mobile(first, { kind: "projects" })).projects;
			const scoped = (kind, extra = {}) => ({ kind, projectId: listed.projectId, projectToken: listed.projectToken, ...extra });
			const before = await mobile(first, scoped("snapshot"));
			const taskId = randomUUID();
			const createdAt = Date.now();
			expect(await mobile(first, scoped("create", {
				operationId: randomUUID(), taskId, taskCreatedAt: createdAt, expectedRevision: before.revision,
				title: "Synthetic review task", prompt: "Authoritative card prompt",
			}))).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
			const request = scoped("conversation", { taskId, taskCreatedAt: createdAt });
			const inactive = await mobile(first, request);
			expect(inactive).toMatchObject({ kind: "conversation", liveness: "historical", availability: "unavailable", entries: [],
				fallback: [{ label: "task_prompt", text: "Authoritative card prompt" }] });
			expect(readRecent).not.toHaveBeenCalled();
			// Neither project identity, project token nor exact card incarnation can be guessed from the phone.
			expect(await mobile(first, { ...request, projectToken: "incorrect" })).toMatchObject({ kind: "error", code: "project_changed" });
			expect(await mobile(first, { ...request, taskCreatedAt: createdAt + 1 })).toMatchObject({ kind: "error", code: "task_changed" });
			expect(await mobile(first, { ...request, projectId: "unlisted-project" })).toMatchObject({ kind: "error" });
			expect(readRecent).not.toHaveBeenCalled();
			expect((await first.request("/mobile", { ...request, sessionInstanceId: "forged" })).status).toBe(400);

			sessions[taskId] = createTestTaskSessionSummary({
				taskId, taskCreatedAt: createdAt, agentId: provider, resumeSessionId: history.sessionId,
				sessionInstanceId: "synthetic-launch", sessionLaunchPath: checkout,
				pid: 12345, // identity only: never launch a process
				state: "awaiting_review", updatedAt: createdAt,
				completedResponses: [{ text: "Authoritative saved reply", recordedAt: createdAt }],
			});
			const active = await mobile(first, request);
			expect(active).toMatchObject({ kind: "conversation", liveness: "current_launch_persisted", availability: "available", partial: false, fallback: [] });
			expect(active.generation).not.toBe(inactive.generation);
			expect(active.entries.filter((entry) => entry.role !== "boundary").map(({ role, text }) => ({ role, text }))).toEqual([
				{ role: "user", text: "Inspect the failing test." },
				{ role: "assistant", text: "The assertion uses the wrong expected value." },
				{ role: "user", text: "Please correct it." },
				{ role: "assistant", text: "Fixed and the focused test now passes." },
			]);
			const wire = JSON.stringify(active);
			for (const secret of ["private reasoning", "secret tool output", "/secret/path", "off-branch secret", "Authoritative saved reply", "unknown_future", history.path]) {
				expect(wire).not.toContain(secret);
			}
			expect(Buffer.byteLength(wire, "utf8")).toBeLessThanOrEqual(MOBILE_MAX_CONVERSATION_BYTES);
			expect(Object.keys(active).sort()).toEqual([
				"availability", "entries", "fallback", "generation", "kind", "liveness", "partial", "projectId", "projectToken", "taskCreatedAt", "taskId",
			]);
			const again = await mobile(first, request);
			expect(again.entries).toEqual(active.entries);
			expect(readRecent).toHaveBeenCalledTimes(1); // bounded poll cache, not another provider read
			first.close();
			const reloaded = createPhoneTransport(relayOrigin, () => {});
			phones.push(reloaded);
			// The existing phone transport currently permits reconnect from projects, not
			// conversation; keep the rest of the end-to-end checks independent of that gap.
			expect((await mobile(reloaded, { kind: "projects" })).projects).toHaveLength(1);
			expect((await mobile(reloaded, request)).entries).toEqual(active.entries);
			// A replacement provider launch invalidates the old generation and cannot display its history.
			sessions[taskId] = { ...sessions[taskId], resumeSessionId: "replacement-session", sessionInstanceId: "replacement-launch" };
			const replaced = await mobile(reloaded, request);
			expect(replaced).toMatchObject({ kind: "conversation", liveness: "current_launch_persisted", availability: "unavailable", entries: [] });
			expect(replaced.generation).not.toBe(active.generation);
			// A large authoritative fallback stays labeled, UTF-8 bounded, and distinct
			// from provider turns even when no provider session can be read.
			sessions[taskId] = {
				...sessions[taskId], resumeSessionId: null,
				completedResponses: [{ text: "界".repeat(10_000), recordedAt: createdAt }],
			};
			const bounded = await mobile(reloaded, request);
			expect(bounded).toMatchObject({ kind: "conversation", availability: "unavailable", partial: true, entries: [],
				fallback: [{ label: "task_prompt", text: "Authoritative card prompt" }, { label: "saved_reply" }] });
			expect(Buffer.byteLength(bounded.fallback[1].text, "utf8")).toBeLessThanOrEqual(4096);
			expect(Buffer.byteLength(JSON.stringify(bounded), "utf8")).toBeLessThanOrEqual(MOBILE_MAX_CONVERSATION_BYTES);
			const snapshot = await mobile(reloaded, scoped("snapshot"));
			expect(snapshot).toMatchObject({ kind: "snapshot", tasks: [{ taskId, taskCreatedAt: createdAt }] });
			await manage.revoke({ generation: manage.status().generation });
			await expect(reloaded.request("/mobile", request, AbortSignal.timeout(750))).rejects.toThrow();
			const revoked = createPhoneTransport(relayOrigin, () => {});
			phones.push(revoked);
			await expect(revoked.request("/mobile", request, AbortSignal.timeout(750))).rejects.toThrow();
			// A fresh grant cannot reuse the old project token. A direct conversation
			// read on reload should nevertheless resume that new grant like snapshot.
			const secondInvite = await manage.pair({ generation: manage.status().generation });
			const second = createPhoneTransport(relayOrigin, () => {});
			phones.push(second);
			expect((await second.request("/pair", { token: new URL(secondInvite.url).hash.slice(1) })).status).toBe(200);
			const [newProject] = (await mobile(second, { kind: "projects" })).projects;
			expect(newProject.projectToken).not.toBe(listed.projectToken);
			expect(await mobile(second, request)).toMatchObject({ kind: "error", code: "project_changed" });
			second.close();
			// A disconnected mutation must not dial or replay: only explicit reads
			// may resume the durable phone grant.
			await expect(second.request("/mobile", {
				...request, kind: "create", operationId: randomUUID(), taskId: randomUUID(),
				expectedRevision: snapshot.revision, title: "Never queued", prompt: "Never sent",
			})).rejects.toThrow("Pairing ended");
			const directRead = createPhoneTransport(relayOrigin, () => {});
			phones.push(directRead);
			// Currently PhoneTransport's disconnected read allowlist omits conversation.
			expect((await mobile(directRead, { ...request, projectToken: newProject.projectToken })).kind).toBe("conversation");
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

it.each(["pi", "claude", "codex"])("routes the production %s launch conversation reader through relay to the phone", async (provider) => {
	await withTemporaryHome(async () => {
		const fixture = createTempDir(`quarterdeck-composed-conversation-${provider}-`);
		const phones = [];
		let runtime;
		let relay;
		try {
			const checkout = join(fixture.path, "checkout");
			await mkdir(checkout);
			const project = await loadProjectContext(checkout, { folderOnly: true });
			const history = await writeHistory(provider, fixture.path, checkout);
			const sessions = {};
			const taskId = randomUUID();
			const createdAt = Date.now();
			const launch = "native-launch-a";
			const processIdentity = {
				pid: 12345, sessionInstanceId: launch, agentId: provider,
				profileEnvironment: {
					HOME: join(fixture.path, "unused-home"),
					CLAUDE_CONFIG_DIR: join(fixture.path, "claude"),
					CODEX_HOME: join(fixture.path, "codex"),
				},
			};
			const { hints, mobileConversationReads } = createRuntimeConversationReaders({
				resolveTaskSessionSummary: async (id, task) => id === project.projectId ? sessions[task] ?? null : null,
				getTerminalManagerForProject: (id) => id === project.projectId
					? { getTaskSessionProcessIdentity: () => processIdentity } : null,
			});
			const boardCommands = new ProjectBoardCommandService({ getAuthoritativeSessions: () => sessions });
			runtime = createCompanionRuntime({
				loadProject: loadProjectScopeById,
				listProjects: async () => [{ projectId: project.projectId, repoPath: project.repoPath, displayName: "Synthetic" }],
				boardCommands,
				lifecycle: { execute: vi.fn() },
				preference: { enabled: false, save: vi.fn() },
				conversationReads: mobileConversationReads,
				isClosing: () => false,
				runProjectOperation: (_scope, work) => work(),
				loadState: async (id) => {
					const state = await loadProjectStateById(id);
					if (!state) throw new Error("Synthetic project missing");
					return { ...state, sessions: { ...sessions }, availability: { status: "available" } };
				},
				getTerminalManager: async () => ({ attach: vi.fn() }),
				sendInput: vi.fn(),
			});
			localRelay = relay = createRelay(phoneOrigin);
			relay.server.listen(0, "127.0.0.1");
			await once(relay.server, "listening");
			class BrowserSocket extends WebSocket {
				constructor(url) { super(loopback(url), { origin: phoneOrigin }); }
			}
			vi.stubGlobal("WebSocket", BrowserSocket);
			stubPhoneStorage();
			const manage = runtime.management;
			await manage.enable({ transport: "relay", generation: manage.status().preferenceGeneration });
			await vi.waitFor(() => expect(manage.status().relayAvailable).toBe(true));
			const invite = await manage.pair({ generation: manage.status().generation });
			const phone = createPhoneTransport(relayOrigin, () => {});
			phones.push(phone);
			expect((await phone.request("/pair", { token: new URL(invite.url).hash.slice(1) })).status).toBe(200);
			const [listed] = (await mobile(phone, { kind: "projects" })).projects;
			const scoped = (kind, extra = {}) => ({ kind, projectId: listed.projectId, projectToken: listed.projectToken, ...extra });
			const snapshot = await mobile(phone, scoped("snapshot"));
			expect(await mobile(phone, scoped("create", {
				operationId: randomUUID(), taskId, taskCreatedAt: createdAt, expectedRevision: snapshot.revision,
				title: "Synthetic task", prompt: "Saved card prompt",
			}))).toMatchObject({ kind: "mutation", operation: { status: "completed" } });
			sessions[taskId] = createTestTaskSessionSummary({
				taskId, taskCreatedAt: createdAt, agentId: provider, pid: processIdentity.pid,
				resumeSessionId: history.sessionId, sessionInstanceId: launch, sessionLaunchPath: checkout,
				state: "awaiting_review", updatedAt: createdAt,
			});
			const request = scoped("conversation", { taskId, taskCreatedAt: createdAt });
			if (provider === "pi") {
				// Without a native authenticated hook hint, the exact current launch cannot discover Pi's file.
				expect(await mobile(phone, request)).toMatchObject({ availability: "unavailable", entries: [] });
				hints.recordProviderHookHint({
					projectId: project.projectId, taskId, expectedProviderSessionId: history.sessionId,
					metadata: { source: "pi", sessionId: history.sessionId, sessionInstanceId: launch, transcriptPath: history.path },
				});
			}
			const active = await mobile(phone, { ...request, refresh: true });
			expect(active).toMatchObject({ kind: "conversation", liveness: "current_launch_persisted", availability: "available", partial: false });
			expect(active.entries.filter((entry) => entry.role !== "boundary").map(({ role, text }) => ({ role, text }))).toEqual([
				{ role: "user", text: "Inspect the failing test." },
				{ role: "assistant", text: "The assertion uses the wrong expected value." },
				{ role: "user", text: "Please correct it." },
				{ role: "assistant", text: "Fixed and the focused test now passes." },
			]);
			for (const privateText of [history.path, "private reasoning", "secret tool output", "off-branch secret"]) {
				expect(JSON.stringify(active)).not.toContain(privateText);
			}
			// Revalidation must fail closed if the native process changes before the
			// persisted summary catches up, even though the history file still exists.
			processIdentity.sessionInstanceId = "replacement-launch";
			const stale = await mobile(phone, { ...request, refresh: true });
			expect(stale).toMatchObject({ availability: "unavailable", entries: [] });
			sessions[taskId] = { ...sessions[taskId], sessionInstanceId: "replacement-launch", pid: null };
			const stopped = await mobile(phone, request);
			expect(stopped).toMatchObject({ availability: "unavailable", entries: [] });
			expect(stopped.generation).not.toBe(active.generation);
		} finally {
			for (const phone of phones) phone.close();
			await runtime?.shutdown();
			await relay?.close();
			localRelay = undefined;
			vi.unstubAllGlobals();
			fixture.cleanup();
		}
	});
}, 30_000);
