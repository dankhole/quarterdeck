import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import * as http from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import * as companion from "../../../src/companion/runtime";
import * as config from "../../../src/config";
import type { ConversationProgressCursor, ConversationProgressReadResult } from "../../../src/conversation";
import type { TaskResourceOperationCoordinator } from "../../../src/core";
import {
	getQuarterdeckRuntimeHost,
	getQuarterdeckRuntimePort,
	setQuarterdeckRuntimeHost,
	setQuarterdeckRuntimePort,
} from "../../../src/core";
import { CodexStructuredOwnerRegistry } from "../../../src/execution/codex-structured-owner";
import * as nativeInput from "../../../src/execution/native-terminal-input";
import { StructuredOwnerRegistry } from "../../../src/execution/structured-owner-registry";
import { TaskExecutionOwnershipService } from "../../../src/execution/task-execution-ownership-service";
import * as hookOutbox from "../../../src/hook-transition-outbox";
import { LanguageNavigationManager } from "../../../src/language-navigation/manager";
import * as ownedProcesses from "../../../src/server/owned-process-shutdown";
import { ProjectTaskLifecycleService } from "../../../src/server/project-task-lifecycle-service";
import { RuntimeClientAccess } from "../../../src/server/runtime-client-access";
import { type CreateRuntimeServerDependencies, createRuntimeServer } from "../../../src/server/runtime-server";
import { RuntimeStartupCleanupError } from "../../../src/server/runtime-startup-cleanup";
import { createRuntimeShutdown } from "../../../src/server/shutdown-coordinator";
import * as taskProgress from "../../../src/server/task-progress-preview";
import * as state from "../../../src/state";
import * as relocationJournal from "../../../src/state/project-relocation-journal";
import type { TerminalSessionManager } from "../../../src/terminal";
import * as terminal from "../../../src/terminal";
import * as trpc from "../../../src/trpc";
import { createDefaultMockConfig } from "../../utilities/runtime-config-factory";
import {
	createTestTaskNativeWorkEvidence,
	createTestTaskOutstandingInteraction,
	createTestTaskSessionSummary,
} from "../../utilities/task-session-factory";

vi.mock("node:http", async (importOriginal) => ({
	...(await importOriginal<typeof http>()),
	createServer: vi.fn(),
}));

function createDependencies() {
	const persistenceClose = vi.fn(async () => {});
	const hubClose = vi.fn(async () => {});
	const diagnosticsClose = vi.fn(async () => {});
	const markFailed = vi.fn(async () => {});
	const deps: CreateRuntimeServerDependencies = {
		projectRegistry: {
			stopMaintenance: vi.fn(),
			setProjectOperationRunner: vi.fn(),
			setProjectRemovalPreparationHandler: vi.fn(),
			getActiveProjectId: () => null,
			getActiveRuntimeConfig: () => ({ workEnabled: false }),
			listManagedProjects: () => [],
			subscribeToTerminalManagerChanges: () => () => {},
		} as unknown as CreateRuntimeServerDependencies["projectRegistry"],
		runtimeStateHub: {
			close: hubClose,
			stopMetadata: vi.fn(async () => {}),
		} as unknown as CreateRuntimeServerDependencies["runtimeStateHub"],
		runtimeSessionPersistence: {
			disposeProject: vi.fn(async () => {}),
			persistRuntimeSessions: vi.fn(async () => {}),
			awaitRuntimeSessionsDurable: vi.fn(async () => {}),
			stopForShutdown: persistenceClose,
		},
		boardCommands: {
			setProjectOperationRunner: vi.fn(),
			subscribeToPostCommitEffects: () => () => {},
			subscribeToCommittedBoardChanges: () => () => {},
		} as unknown as CreateRuntimeServerDependencies["boardCommands"],
		diagnostics: {
			quarterdeckVersion: "test",
			registerSnapshotProvider: () => () => {},
			markReady: async () => {},
			markFailed,
			close: diagnosticsClose,
		} as unknown as CreateRuntimeServerDependencies["diagnostics"],
		warn: vi.fn(),
		resolveInteractiveShellCommand: () => ({ binary: "shell", args: [] }),
		hostIntegrations: {} as CreateRuntimeServerDependencies["hostIntegrations"],
		resolveProjectInputPath: (input) => input,
		assertPathIsDirectory: async () => {},
		probeGitRepository: async () => "repository",
		disposeProject: async () => ({ terminalManager: null, projectPath: null }),
		collectProjectWorktreeTaskIdsForRemoval: () => new Set(),
	};
	return { deps, persistenceClose, hubClose, diagnosticsClose, markFailed };
}

function stubRuntimeBoundaries(
	boundAddress: { address: string; family: string } = { address: "127.0.0.1", family: "IPv4" },
) {
	vi.spyOn(ownedProcesses, "stopRuntimeOwnedProcessTrees").mockImplementation(async ({ stopSessions }) => {
		stopSessions();
		return { status: "stopped" };
	});
	const httpClose = vi.fn((callback: () => void) => callback());
	const listen = vi.fn((_port: number, _host: string, callback: () => void) => callback());
	const server = Object.assign(new EventEmitter(), {
		listen,
		address: () => ({ port: 9999, ...boundAddress }),
		close: httpClose,
	});
	vi.spyOn(http, "createServer").mockReturnValue(server as unknown as http.Server);
	vi.spyOn(state, "listProjectIndexEntries").mockResolvedValue([]);
	const replayStart = vi.fn(() => {});
	const replayClose = vi.fn();
	const createOutboxReplayer = hookOutbox.createHookTransitionOutboxReplayer;
	vi.spyOn(hookOutbox, "createHookTransitionOutboxReplayer").mockImplementation((deps) => {
		const replayer = createOutboxReplayer(deps);
		return {
			...replayer,
			start: replayStart,
			close: async () => {
				await replayer.close();
				replayClose();
			},
		};
	});
	const terminalClose = vi.fn(async () => {});
	vi.spyOn(terminal, "createTerminalWebSocketBridge").mockReturnValue({
		close: terminalClose,
		getDiagnosticSnapshot: vi.fn(),
	});
	return { httpClose, terminalClose, listen, replayStart, replayClose };
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/** Real server + coordinator, with synthetic tree confirmation and lease publication. */
async function composeShutdown(deps: CreateRuntimeServerDependencies) {
	let writable = true;
	deps.persistenceAllowed = () => writable;
	const server = await createRuntimeServer(deps);
	const release = vi.fn(async () => "released" as const);
	const stopTree = vi.fn(async (interrupt: () => void) => {
		interrupt();
		await server.stopTaskOwnersForShutdown({ persistenceAllowed: writable });
		return { status: "stopped" as const };
	});
	const shutdown = createRuntimeShutdown(
		{
			warn: deps.warn,
			projectRegistry: { listManagedProjects: deps.projectRegistry.listManagedProjects },
			prepareForShutdown: (skipSessionCleanup) => server.prepareForShutdown({ skipSessionCleanup }),
			stopOwnedProcesses: stopTree,
			stopPersistenceForShutdown: server.stopPersistenceForShutdown,
			persistenceAllowed: deps.persistenceAllowed,
			closeRuntimeServer: () => server.close("after-shutdown"),
		},
		{
			markStopping: async () => {},
			fenceAndDrain: async () => {
				writable = false;
			},
			isCurrent: () => true,
			release,
		},
	);
	return { server, shutdown, stopTree, release };
}

function createNativeManagerFixture() {
	const write = vi.fn(() => createTestTaskSessionSummary({ taskId: "task" }));
	const manager = {
		getTaskSessionProcessIdentity: () => ({
			pid: 123,
			sessionInstanceId: "native-a",
			launchOperationId: null,
			agentId: "codex",
			binary: null,
			profileEnvironment: {},
		}),
		writeInput: write,
	} as unknown as terminal.TerminalSessionManager;
	vi.spyOn(state.ProjectExecutionOwnershipStore.prototype, "createNativeInputAuthorization").mockReturnValue({
		read: async () => null,
		isCurrent: () => true,
		dispose: () => {},
	});
	const createWriter = vi.spyOn(nativeInput, "createNativeTerminalInputWriter");
	return { manager, write, createWriter };
}

describe("runtime server composition", () => {
	const configuredPort = getQuarterdeckRuntimePort();
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
		setQuarterdeckRuntimePort(configuredPort);
	});

	it("publishes only the committed companion preference into the current active project config", async () => {
		stubRuntimeBoundaries();
		const { deps } = createDependencies();
		let active = createDefaultMockConfig();
		deps.projectRegistry.getActiveRuntimeConfig = () => active;
		deps.projectRegistry.setActiveRuntimeConfig = (next) => {
			active = next;
		};
		const otherProject = createDefaultMockConfig({
			projectConfigPath: "/synthetic/other/config.json",
			defaultBaseRef: "new-base",
			groupBranchesByFolder: true,
		});
		const locked = deferred();
		const writer = vi.spyOn(config, "updateRuntimeConfig").mockImplementation(async (_id, updates, onUpdated) => {
			await locked.promise;
			const previous = createDefaultMockConfig({ projectConfigPath: null });
			const next = { ...previous, remoteCompanionEnabled: updates.remoteCompanionEnabled === true };
			onUpdated?.(previous, next);
			expect(active).toEqual({ ...otherProject, remoteCompanionEnabled: true });
			return next;
		});
		const factory = vi.spyOn(companion, "createCompanionRuntime");
		const server = await createRuntimeServer(deps);
		try {
			const preference = factory.mock.lastCall?.[0].preference;
			if (!preference) throw Error("Missing composed preference");
			const saving = preference.save(true);
			expect(active.remoteCompanionEnabled).toBe(false);
			active = otherProject;
			locked.resolve();
			await saving;
			expect(writer).toHaveBeenCalledWith(null, { remoteCompanionEnabled: true }, expect.any(Function));
			expect(deps.projectRegistry.getActiveRuntimeConfig()).toEqual({
				...otherProject,
				remoteCompanionEnabled: true,
			});
		} finally {
			await server.close();
		}
	});

	it("opts only companion submits into the shared native-work reply gate", async () => {
		stubRuntimeBoundaries();
		const { deps } = createDependencies();
		const scope = { projectId: "synthetic-project", projectPath: "/synthetic/project" };
		const summary = createTestTaskSessionSummary({
			taskId: "task",
			taskCreatedAt: 1,
			agentId: "codex",
			state: "running",
			pid: 123,
			sessionInstanceId: "native-a",
			nativeWorkEvidence: createTestTaskNativeWorkEvidence({ provider: "codex", sessionInstanceId: "native-a" }),
		});
		const writeInput = vi.fn(() => summary);
		const manager = {
			store: { getSummary: () => summary, onChange: () => () => {} },
			getTaskSessionProcessIdentity: () => ({ pid: 123, agentId: "codex", sessionInstanceId: "native-a" }),
			writeInput,
		} as unknown as TerminalSessionManager;
		deps.projectRegistry.getTerminalManagerForProject = () => manager;
		vi.spyOn(state.ProjectExecutionOwnershipStore.prototype, "getOwnership").mockResolvedValue(null);
		const createCompanion = companion.createCompanionRuntime;
		const companionFactory = vi
			.spyOn(companion, "createCompanionRuntime")
			.mockImplementation((input) => createCompanion(input));
		const createApi = trpc.createRuntimeApi;
		const apiFactory = vi.spyOn(trpc, "createRuntimeApi").mockImplementation((input) => createApi(input));
		const server = await createRuntimeServer(deps);
		try {
			const sendInput = companionFactory.mock.lastCall?.[0].sendInput;
			const desktop = apiFactory.mock.results.at(-1)?.value;
			if (!sendInput || !desktop) throw new Error("Missing composed native input callers.");
			const request = {
				taskId: "task",
				sessionInstanceId: "native-a",
				text: "continue",
				appendNewline: true,
				intent: "submit" as const,
			};
			// An optimistic first-launch Running summary is not native foreground proof.
			summary.nativeWorkEvidence = null;
			expect(await sendInput(scope, request, () => {})).toMatchObject({ ok: false });
			expect(writeInput).not.toHaveBeenCalled();
			summary.nativeWorkEvidence = createTestTaskNativeWorkEvidence({
				provider: "codex",
				sessionInstanceId: "native-a",
			});
			const desktopReply = { ...request, replyToSessionInstanceId: "native-a" };
			expect(await desktop.sendTaskSessionInput(scope, desktopReply)).toMatchObject({ ok: false });
			expect(writeInput).not.toHaveBeenCalled();
			const sent = await sendInput(scope, request, () => {});
			expect(sent, JSON.stringify(sent)).toMatchObject({ ok: true });
			expect(writeInput).toHaveBeenCalledOnce();
			expect(writeInput).toHaveBeenCalledWith("task", Buffer.from("\x1b[200~continue\x1b[201~\r"), {
				explicitUserSubmission: true,
			});

			// A permission wait supersedes even the same proven native launch. Both
			// callers must reject before the final PTY write, not just hide a phone button.
			summary.outstandingInteraction = createTestTaskOutstandingInteraction({
				provider: "codex",
				kind: "permission",
				sessionInstanceId: "native-a",
			});
			expect(await sendInput(scope, request, () => {})).toMatchObject({ ok: false });
			expect(writeInput).toHaveBeenCalledOnce();
		} finally {
			await server.close();
		}
	});

	it("serves Electron renderer HTML only after explicit desktop admission", async () => {
		stubRuntimeBoundaries();
		const { deps } = createDependencies();
		const generation = randomUUID();
		const token = "a".repeat(43);
		deps.clientAccess = new RuntimeClientAccess({
			generation,
			management: {
				getPublicDescriptor: () => ({
					version: 1,
					generation,
					canonicalStateHome: "/synthetic/quarterdeck",
					process: { pid: process.pid, creationIdentity: "synthetic" },
					status: "ready",
					endpoint: { host: "127.0.0.1", port: 9999 },
					quarterdeckVersion: "test",
					runtimeProtocolVersion: 13,
					managementProtocolVersion: 1,
					capabilities: { transportVersion: 1, desktopProxy: true, desktopBridgeVersion: 1 },
					startedAt: new Date().toISOString(),
					readyAt: new Date().toISOString(),
				}),
				verifyManagementToken: () => false,
			},
		});
		deps.clientAccess.registerDesktopClient(token);
		const server = await createRuntimeServer(deps);
		try {
			const handler = vi.mocked(http.createServer).mock.calls[0]?.[0] as http.RequestListener;
			const headers: Record<string, string>[] = [
				{},
				{ origin: "app://quarterdeck", "x-quarterdeck-desktop-token": token },
			];
			for (const clientHeaders of headers) {
				const request = Object.assign(new EventEmitter(), {
					method: "GET",
					url: "/",
					headers: { host: "127.0.0.1:9999", ...clientHeaders },
					socket: { remoteAddress: "127.0.0.1" },
				});
				const response = Object.assign(new EventEmitter(), {
					setHeader: vi.fn(),
					writeHead: vi.fn(),
					end: vi.fn(),
				});
				await handler(request as unknown as http.IncomingMessage, response as unknown as http.ServerResponse);
				if (clientHeaders.origin) {
					expect(response.writeHead).toHaveBeenCalledWith(
						200,
						expect.objectContaining({ "Content-Type": "text/html; charset=utf-8" }),
					);
					expect(String(response.end.mock.calls[0]?.[0])).toMatch(/<html/i);
				} else expect(response.writeHead).toHaveBeenCalledWith(401, expect.anything());
			}
		} finally {
			await server.close();
		}
	});

	it.each([
		"/api/trpc/projects.list",
		"/",
		"/index.html",
		"/assets/main.js",
		"/api/runtime/client-bootstrap?capability=removed",
	])("fails closed for %s when a source/test caller omits client admission", async (url) => {
		stubRuntimeBoundaries();
		const { deps } = createDependencies();
		const server = await createRuntimeServer(deps);
		try {
			const handler = vi.mocked(http.createServer).mock.calls[0]?.[0] as http.RequestListener;
			const request = Object.assign(new EventEmitter(), {
				method: "GET",
				url,
				headers: { host: "127.0.0.1:9999", cookie: "quarterdeck_client_legacy=removed" },
				socket: { remoteAddress: "127.0.0.1" },
			});
			const response = Object.assign(new EventEmitter(), { setHeader: vi.fn(), writeHead: vi.fn(), end: vi.fn() });
			await handler(request as unknown as http.IncomingMessage, response as unknown as http.ServerResponse);
			expect(response.writeHead).toHaveBeenCalledWith(401, expect.anything());
			expect(response.end).toHaveBeenCalledWith(expect.stringContaining("QUARTERDECK_CLIENT_ACCESS_REQUIRED"));
		} finally {
			await server.close();
		}
	});

	it("serves hooks and starts replay before native handoff recovery without admitting clients", async () => {
		const { replayStart, replayClose } = stubRuntimeBoundaries();
		const actualHttp = await vi.importActual<typeof http>("node:http");
		vi.mocked(http.createServer).mockImplementation(actualHttp.createServer);
		const { deps } = createDependencies();
		deps.listenPort = 0;
		deps.diagnostics.recordEvent = vi.fn(() => null);
		const indexed = { projectId: "hook-project", repoPath: "/synthetic/project", statePath: "/synthetic/state" };
		vi.mocked(state.listProjectIndexEntries).mockResolvedValue([indexed]);
		vi.spyOn(state, "loadProjectScopeById").mockResolvedValue(indexed);
		vi.spyOn(relocationJournal, "readProjectRelocationJournal").mockResolvedValue(null);
		deps.projectRegistry.checkProjectAvailability = async () => ({ status: "available" });
		const ingest = vi.fn(async () => ({ ok: true as const }));
		vi.spyOn(trpc, "createHooksApi").mockReturnValue({ ingest });
		const relay = vi.spyOn(companion, "createCompanionRuntime");
		const releaseDeferred = vi.fn(async () => 0);
		deps.projectRegistry.releaseDeferredStartupRecoveries = releaseDeferred;
		const lifecycle = vi.spyOn(ProjectTaskLifecycleService.prototype, "recover").mockResolvedValue();
		const markReady = vi.spyOn(deps.diagnostics, "markReady");
		const entered = deferred();
		const resume = deferred();
		const recover = vi
			.spyOn(TaskExecutionOwnershipService.prototype, "recoverProject")
			.mockImplementation(async () => {
				entered.resolve();
				await resume.promise;
				return [];
			});
		const startup = createRuntimeServer(deps);
		try {
			await Promise.race([entered.promise, startup]);
			expect(replayStart).toHaveBeenCalledBefore(recover);
			const replayed = vi.mocked(hookOutbox.createHookTransitionOutboxReplayer).mock.lastCall?.[0]
				.onReplayPassCompleted;
			if (!replayed) throw new Error("Missing replay completion callback.");
			replayed({ pendingTasks: [] });
			expect(releaseDeferred).not.toHaveBeenCalled();
			const listener = vi.mocked(terminal.createTerminalWebSocketBridge).mock.lastCall?.[0].server;
			if (!listener) throw new Error("Missing terminal upgrade listener.");
			const upgrade = { url: "/api/runtime/ws" };
			const socket = { destroy: vi.fn() };
			listener.emit("upgrade", upgrade, socket, Buffer.alloc(0));
			expect(socket.destroy).toHaveBeenCalledOnce();
			expect(upgrade).toMatchObject({ __quarterdeckUpgradeHandled: true });
			expect(markReady).not.toHaveBeenCalled();
			expect(relay).not.toHaveBeenCalled();
			expect(lifecycle).not.toHaveBeenCalled();
			const origin = `http://127.0.0.1:${getQuarterdeckRuntimePort()}`;
			expect(terminal.getActiveHookHttpChannel()?.getNotifyUrl()).toBe(`${origin}/api/hooks/notify`);
			const request = {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ taskId: "task", projectId: indexed.projectId, event: "to_in_progress" }),
			};
			expect((await fetch(`${origin}/`)).status).toBe(503);
			expect((await fetch(`${origin}/api/trpc/hooks.ingest,work.getState`, request)).status).toBe(503);
			const result = await fetch(`${origin}/api/trpc/hooks.ingest`, request);
			expect(await result.json()).toMatchObject({ result: { data: { ok: true } } });
			expect(ingest).toHaveBeenCalledOnce();
			resume.resolve();
			await startup;
			replayed({ pendingTasks: [] });
			expect(releaseDeferred).toHaveBeenCalledExactlyOnceWith([]);
		} finally {
			resume.resolve();
			const server = await startup;
			vi.mocked(state.listProjectIndexEntries).mockResolvedValue([]);
			await server.close();
		}
		expect(replayClose).toHaveBeenCalled();
		expect(recover).toHaveBeenCalledOnce();
		expect(lifecycle).toHaveBeenCalledBefore(markReady);
		expect(markReady).toHaveBeenCalledBefore(relay);
		expect(terminal.getActiveHookHttpChannel()).toBeNull();
	});

	it("publishes the actual ephemeral listener port before readiness", async () => {
		const { listen } = stubRuntimeBoundaries();
		const { deps } = createDependencies();
		deps.listenPort = 0;
		deps.diagnostics.markReady = vi.fn(async () => {
			expect(getQuarterdeckRuntimePort()).toBe(9999);
		});
		const server = await createRuntimeServer(deps);
		try {
			expect(listen).toHaveBeenCalledWith(0, "127.0.0.1", expect.any(Function));
			expect(server.url).toBe("http://127.0.0.1:9999");
		} finally {
			await server.close();
		}
	});

	it("offers the best-effort hook endpoint to launches only between listening and shutdown", async () => {
		const { listen } = stubRuntimeBoundaries();
		listen.mockImplementation((_port: number, _host: string, callback: () => void) => {
			expect(terminal.getActiveHookHttpChannel()).toBeNull();
			callback();
		});
		const { deps } = createDependencies();
		deps.listenPort = 0;
		const server = await createRuntimeServer(deps);
		try {
			expect(terminal.getActiveHookHttpChannel()?.getNotifyUrl()).toBe("http://127.0.0.1:9999/api/hooks/notify");

			const handler = vi.mocked(http.createServer).mock.calls[0]?.[0] as http.RequestListener;
			const response = Object.assign(new EventEmitter(), {
				statusCode: 200,
				setHeader: vi.fn(),
				writeHead: vi.fn(function (this: { statusCode: number }, status: number) {
					this.statusCode = status;
				}),
				end: vi.fn(),
			});
			const request = Object.assign(new EventEmitter(), {
				method: "POST",
				url: "/api/hooks/notify?event=activity&source=claude",
				headers: { host: "127.0.0.1:9999", "content-type": "application/json" },
				socket: { remoteAddress: "127.0.0.1" },
			});
			await handler(request as unknown as http.IncomingMessage, response as unknown as http.ServerResponse);
			expect(response.writeHead).toHaveBeenCalledWith(401, expect.anything());
		} finally {
			await server.close();
		}
		expect(terminal.getActiveHookHttpChannel()).toBeNull();
	});

	it("publishes the hook endpoint from the bound IPv6 address rather than the configured host name", async () => {
		const configuredHost = getQuarterdeckRuntimeHost();
		setQuarterdeckRuntimeHost("localhost");
		stubRuntimeBoundaries({ address: "::1", family: "IPv6" });
		const { deps } = createDependencies();
		deps.listenPort = 0;
		try {
			const server = await createRuntimeServer(deps);
			try {
				expect(terminal.getActiveHookHttpChannel()?.getNotifyUrl()).toBe("http://[::1]:9999/api/hooks/notify");
			} finally {
				await server.close();
			}
		} finally {
			setQuarterdeckRuntimeHost(configuredHost);
		}
	});

	it("closes every constructed local owner after failure immediately after binding", async () => {
		const { httpClose, terminalClose, replayClose } = stubRuntimeBoundaries();
		const { deps, persistenceClose, hubClose, diagnosticsClose } = createDependencies();
		const failure = new Error("Diagnostic readiness failed");
		deps.diagnostics.markReady = vi.fn(async () => {
			throw failure;
		});
		deps.clientAccess = new RuntimeClientAccess({
			generation: "00000000-0000-4000-8000-000000000001",
			management: { getPublicDescriptor: () => null, verifyManagementToken: () => false },
		});
		const clear = vi.spyOn(deps.clientAccess, "clear");
		await expect(createRuntimeServer(deps)).rejects.toBe(failure);
		expect(replayClose).toHaveBeenCalled();
		expect(terminal.getActiveHookHttpChannel()).toBeNull();
		expect(httpClose).toHaveBeenCalledOnce();
		expect(terminalClose).toHaveBeenCalledOnce();
		expect(clear).toHaveBeenCalledOnce();
		// These outer composition owners are drained by bootstrap even if the server never returns.
		expect(persistenceClose).not.toHaveBeenCalled();
		expect(hubClose).not.toHaveBeenCalled();
		expect(diagnosticsClose).not.toHaveBeenCalled();
	});

	it("hands unstarted cleanup to bootstrap, preserving structured roots and the coordinator's session callback", async () => {
		const { httpClose } = stubRuntimeBoundaries();
		const { deps } = createDependencies();
		const register = vi.fn<NonNullable<CreateRuntimeServerDependencies["registerStartupCleanup"]>>();
		deps.registerStartupCleanup = register;
		const failed = new Error("Startup failed");
		deps.diagnostics.markReady = async () => {
			throw failed;
		};
		vi.spyOn(StructuredOwnerRegistry.prototype, "getOwnedProcessRootPids").mockReturnValue([303]);
		await expect(createRuntimeServer(deps)).rejects.toBe(failed);
		expect(register).toHaveBeenCalledOnce();
		expect(ownedProcesses.stopRuntimeOwnedProcessTrees).not.toHaveBeenCalled();
		expect(httpClose).not.toHaveBeenCalled();
		const cleanup = register.mock.calls[0]?.[0];
		if (!cleanup) throw new Error("Missing startup cleanup.");
		const stopSessions = vi.fn();
		await cleanup.prepare();
		expect(deps.runtimeStateHub.stopMetadata).toHaveBeenCalledOnce();
		expect(deps.runtimeStateHub.close).not.toHaveBeenCalled();
		await cleanup.stopOwnedProcesses(stopSessions);
		await cleanup.close();
		expect(ownedProcesses.stopRuntimeOwnedProcessTrees).toHaveBeenCalledOnce();
		expect(vi.mocked(ownedProcesses.stopRuntimeOwnedProcessTrees).mock.lastCall?.[0].getRootPids()).toEqual([303]);
		expect(stopSessions).toHaveBeenCalledOnce();
		expect(httpClose).toHaveBeenCalledOnce();
	});

	it("bounds standalone rollback and retains a late snapshot failure without touching caller persistence", async () => {
		const { httpClose } = stubRuntimeBoundaries();
		const { deps, persistenceClose } = createDependencies();
		const snapshot = deferred();
		const entered = deferred();
		const failed = new Error("Startup failed");
		const snapshotError = new Error("Snapshot failed");
		deps.diagnostics.markReady = async () => {
			vi.useFakeTimers();
			throw failed;
		};
		vi.mocked(ownedProcesses.stopRuntimeOwnedProcessTrees).mockImplementationOnce(async () => {
			entered.resolve();
			await snapshot.promise;
			throw snapshotError;
		});
		const startup = createRuntimeServer(deps).catch((error: unknown) => error);
		await entered.promise;
		await vi.advanceTimersByTimeAsync(60_000);
		const failure = await startup;
		if (!(failure instanceof RuntimeStartupCleanupError)) throw new Error("Expected a bounded startup failure.");
		expect(failure.cause).toBe(failed);
		expect(failure.shutdownOutcome).toMatchObject({ safeToReleaseOwnership: false, reasons: ["deadline"] });
		expect(httpClose).not.toHaveBeenCalled();
		snapshot.resolve();
		await expect(failure.completion).resolves.toEqual({
			reasons: ["processes_unconfirmed"],
			failures: [snapshotError],
		});
		expect(httpClose).toHaveBeenCalledOnce();
		expect(persistenceClose).not.toHaveBeenCalled();
		expect(ownedProcesses.stopRuntimeOwnedProcessTrees).toHaveBeenCalledOnce();
	});

	it("preserves unsafe ownership-release evidence when startup transport cleanup fails", async () => {
		const { httpClose, terminalClose } = stubRuntimeBoundaries();
		const { deps } = createDependencies();
		const startup = new Error("Startup failed");
		const transport = new Error("Transport cleanup failed");
		deps.diagnostics.markReady = vi.fn(async () => {
			throw startup;
		});
		terminalClose.mockRejectedValueOnce(transport);
		await expect(createRuntimeServer(deps)).rejects.toMatchObject({
			name: "RuntimeStartupCleanupError",
			cause: { errors: [startup, transport] },
			shutdownOutcome: { status: "incomplete", safeToReleaseOwnership: false, reasons: ["server_close_failed"] },
		});
		expect(httpClose).toHaveBeenCalledOnce();
	});

	it("records non-throwing process uncertainty during partial startup rollback", async () => {
		stubRuntimeBoundaries();
		const { deps } = createDependencies();
		deps.diagnostics.markReady = vi.fn(async () => {
			throw new Error("Startup failed");
		});
		deps.diagnostics.recordEvent = vi.fn(() => null);
		const report = {
			reason: "snapshot_failed" as const,
			targetCount: 0,
			coverageUncertain: true,
			blockerCount: 0,
			blockers: [],
		};
		vi.mocked(ownedProcesses.stopRuntimeOwnedProcessTrees).mockImplementationOnce(async ({ onUnconfirmed }) => {
			onUnconfirmed?.(report);
			return { status: "unconfirmed" };
		});
		await expect(createRuntimeServer(deps)).rejects.toMatchObject({
			shutdownOutcome: { reasons: ["processes_unconfirmed"] },
		});
		expect(deps.diagnostics.recordEvent).toHaveBeenCalledWith(
			"runtime.shutdown_processes_unconfirmed",
			report,
			{},
			{ level: "warn", essential: true },
		);
	});

	it("drains local transports without competing owner signals after the startup process snapshot rejects", async () => {
		const { httpClose, terminalClose } = stubRuntimeBoundaries();
		const structuredStop = vi.spyOn(StructuredOwnerRegistry.prototype, "stopAll");
		const languageStop = vi.spyOn(LanguageNavigationManager.prototype, "close");
		const { deps } = createDependencies();
		deps.diagnostics.markReady = vi.fn(async () => {
			throw new Error("Startup failed");
		});
		vi.mocked(ownedProcesses.stopRuntimeOwnedProcessTrees).mockRejectedValueOnce(new Error("Snapshot failed"));
		await expect(createRuntimeServer(deps)).rejects.toMatchObject({
			name: "RuntimeStartupCleanupError",
			shutdownOutcome: { status: "incomplete", safeToReleaseOwnership: false },
		});
		expect(httpClose).toHaveBeenCalledOnce();
		expect(terminalClose).toHaveBeenCalledOnce();
		expect(structuredStop).not.toHaveBeenCalled();
		expect(languageStop).not.toHaveBeenCalled();
	});

	it("reports native and structured live process owners independently of displayed task state", async () => {
		stubRuntimeBoundaries();
		const { deps } = createDependencies();
		const server = await createRuntimeServer(deps);
		vi.spyOn(CodexStructuredOwnerRegistry.prototype, "getOwnedProcessRootPids").mockReturnValue([303]);
		vi.spyOn(StructuredOwnerRegistry.prototype, "hasPendingLaunches").mockReturnValue(true);
		deps.projectRegistry.listManagedProjects = () => [
			{
				projectId: "project",
				projectPath: "/synthetic/project",
				terminalManager: {
					getOwnedProcessRootPids: () => [301, 302],
					hasPendingLaunchesForQuit: () => true,
					hasPendingOwnedProcessLaunches: () => false,
				} as terminal.TerminalSessionManager,
			},
		];
		try {
			expect(server.getQuitSummary()).toEqual({ liveProcessCount: 3, pendingLaunches: true });
			vi.mocked(StructuredOwnerRegistry.prototype.hasPendingLaunches).mockReturnValue(false);
			expect(server.hasPendingStructuredLaunches()).toBe(false);
			expect(server.getQuitSummary().pendingLaunches).toBe(true);
		} finally {
			await server.close();
		}
	});

	it("retries a failed hub close after the real HTTP listener has already closed", async () => {
		stubRuntimeBoundaries();
		const actualHttp = await vi.importActual<typeof http>("node:http");
		vi.mocked(http.createServer).mockImplementation(actualHttp.createServer);
		const { deps, hubClose, persistenceClose } = createDependencies();
		deps.listenPort = 0;
		hubClose.mockRejectedValueOnce(new Error("synthetic hub close failure"));
		const { shutdown, stopTree, release } = await composeShutdown(deps);
		const listener = vi.mocked(terminal.createTerminalWebSocketBridge).mock.lastCall?.[0].server;
		expect(listener?.listening).toBe(true);
		expect((await shutdown()).outcome).toMatchObject({ reasons: ["server_close_failed"] });
		expect(listener?.listening).toBe(false);
		expect(release).not.toHaveBeenCalled();
		expect((await shutdown()).outcome.status).toBe("clean");
		expect(hubClose).toHaveBeenCalledTimes(2);
		expect(stopTree).toHaveBeenCalledOnce();
		expect(persistenceClose).toHaveBeenCalledOnce();
		expect(release).toHaveBeenCalledOnce();
	});

	it.each([false, true])("rechecks only retained owners (project write failure: %s)", async (failWrite) => {
		const { httpClose } = stubRuntimeBoundaries();
		const { deps, persistenceClose } = createDependencies();
		const { server, shutdown, release } = await composeShutdown(deps);
		const stop = vi.spyOn(StructuredOwnerRegistry.prototype, "stopAll").mockResolvedValueOnce(1).mockResolvedValue(0);
		const languageStop = vi.spyOn(LanguageNavigationManager.prototype, "close");
		const project = { projectId: "owner-project", repoPath: "/synthetic/project" };
		vi.mocked(state.listProjectIndexEntries).mockResolvedValueOnce([project]);
		const finalize = vi.spyOn(server.executionOwnership, "shutdownProject").mockResolvedValue();
		if (failWrite) finalize.mockRejectedValueOnce(new Error("ownership journal write failed"));
		const first = await shutdown();
		expect(first.outcome).toMatchObject({
			reasons: failWrite ? ["processes_unconfirmed", "persistence_failed"] : ["processes_unconfirmed"],
		});
		expect(finalize).toHaveBeenCalledBefore(stop);
		expect(httpClose).not.toHaveBeenCalled();
		expect(release).not.toHaveBeenCalled();
		expect(deps.persistenceAllowed?.()).toBe(false);
		const retry = shutdown();
		expect(shutdown()).toBe(retry);
		const result = (await retry).outcome;
		if (failWrite) {
			expect(result).toMatchObject({ reasons: ["persistence_failed"] });
			expect(release).not.toHaveBeenCalled();
		} else {
			expect(result.status).toBe("clean");
			expect(release).toHaveBeenCalledOnce();
		}
		expect((await shutdown()).outcome).toEqual(result);
		expect(stop).toHaveBeenCalledTimes(2);
		expect(languageStop).toHaveBeenCalledOnce();
		expect(finalize).toHaveBeenCalledOnce();
		expect(persistenceClose).toHaveBeenCalledOnce();
		expect(httpClose).toHaveBeenCalledOnce();
	});

	it("keeps crash simulation non-signalling after persistence seals and during direct close", async () => {
		const { httpClose } = stubRuntimeBoundaries();
		const { deps, persistenceClose } = createDependencies();
		const { server, shutdown, stopTree, release } = await composeShutdown(deps);
		const stop = vi.spyOn(StructuredOwnerRegistry.prototype, "stopAll");
		const languageStop = vi.spyOn(LanguageNavigationManager.prototype, "close");
		const finalize = vi.spyOn(server.executionOwnership, "shutdownProject");
		expect((await shutdown(true)).outcome).toMatchObject({ reasons: ["session_cleanup_skipped"] });
		expect(httpClose).toHaveBeenCalledOnce();
		await server.close();
		expect(persistenceClose).toHaveBeenCalledOnce();
		expect(stopTree).not.toHaveBeenCalled();
		expect(finalize).not.toHaveBeenCalled();
		expect(stop).not.toHaveBeenCalled();
		expect(languageStop).not.toHaveBeenCalled();
		expect(release).not.toHaveBeenCalled();
	});

	it("still confirms retained owners without project writes when persistence is fenced", async () => {
		stubRuntimeBoundaries();
		const { deps } = createDependencies();
		const server = await createRuntimeServer(deps);
		const stop = vi.spyOn(StructuredOwnerRegistry.prototype, "stopAll");
		const finalize = vi.spyOn(server.executionOwnership, "shutdownProject");
		await server.prepareForShutdown();
		await server.stopPersistenceForShutdown();
		await server.stopTaskOwnersForShutdown();
		await server.close();
		expect(stop).toHaveBeenCalledOnce();
		expect(finalize).not.toHaveBeenCalled();
	});

	it("rejects orderly shutdown when a structured process could not be confirmed stopped", async () => {
		stubRuntimeBoundaries();
		const { deps } = createDependencies();
		const server = await createRuntimeServer(deps);
		vi.spyOn(StructuredOwnerRegistry.prototype, "stopAll").mockResolvedValue(1);
		await expect(server.close()).rejects.toThrow("One or more runtime shutdown steps failed");
	});

	it("retains a failed finalized persistence result across process-only retries", async () => {
		stubRuntimeBoundaries();
		const { deps, persistenceClose } = createDependencies();
		persistenceClose.mockRejectedValueOnce(new Error("synthetic durability failure"));
		const server = await createRuntimeServer(deps);
		await expect(server.stopPersistenceForShutdown()).rejects.toThrow("Runtime persistence shutdown failed");
		await expect(server.stopPersistenceForShutdown()).rejects.toThrow("Runtime persistence shutdown failed");
		expect(persistenceClose).toHaveBeenCalledOnce();
		await expect(server.close()).rejects.toThrow("One or more runtime shutdown steps failed");
	});

	it("fences and drains persistence independently without signaling owners or closing transports", async () => {
		const { httpClose, terminalClose } = stubRuntimeBoundaries();
		const { deps, persistenceClose, hubClose } = createDependencies();
		const gate = deferred();
		persistenceClose.mockImplementationOnce(async () => {
			await gate.promise;
		});
		const server = await createRuntimeServer(deps);
		const structuredStop = vi.spyOn(StructuredOwnerRegistry.prototype, "stopAll");
		const languageStop = vi.spyOn(LanguageNavigationManager.prototype, "close");
		try {
			let settled = false;
			const stopping = server.stopPersistenceForShutdown().then(() => {
				settled = true;
			});
			expect(persistenceClose).toHaveBeenCalledExactlyOnceWith({ skipPersistence: false });
			await Promise.resolve();
			expect(settled).toBe(false);
			expect(structuredStop).not.toHaveBeenCalled();
			expect(languageStop).not.toHaveBeenCalled();
			expect(httpClose).not.toHaveBeenCalled();
			expect(terminalClose).not.toHaveBeenCalled();
			expect(hubClose).not.toHaveBeenCalled();
			gate.resolve();
			await stopping;
			await server.stopPersistenceForShutdown();
			expect(persistenceClose).toHaveBeenCalledOnce();
		} finally {
			gate.resolve();
			await server.close();
		}
	});

	it("drains metadata before process capture and final persistence without closing the transport", async () => {
		stubRuntimeBoundaries();
		const { deps, hubClose, persistenceClose } = createDependencies();
		const drain = deferred();
		deps.runtimeStateHub.stopMetadata = vi.fn(() => drain.promise);
		const server = await createRuntimeServer(deps);
		try {
			const closing = server.close();
			expect(deps.runtimeStateHub.stopMetadata).toHaveBeenCalledOnce();
			expect(ownedProcesses.stopRuntimeOwnedProcessTrees).not.toHaveBeenCalled();
			expect(persistenceClose).not.toHaveBeenCalled();
			expect(hubClose).not.toHaveBeenCalled();
			drain.resolve();
			await closing;
			expect(hubClose).toHaveBeenCalledOnce();
		} finally {
			drain.resolve();
			await server.close();
		}
	});

	it("fences producers without signaling structured or language servers before the process snapshot", async () => {
		stubRuntimeBoundaries();
		const { deps } = createDependencies();
		const server = await createRuntimeServer(deps);
		const structuredStop = vi.spyOn(StructuredOwnerRegistry.prototype, "stopAll");
		const languageStop = vi.spyOn(LanguageNavigationManager.prototype, "close");
		try {
			await server.prepareForShutdown();
			expect(structuredStop).not.toHaveBeenCalled();
			expect(languageStop).not.toHaveBeenCalled();
			// Bootstrap's exact-ownership helper invokes this only after its snapshot.
			await server.stopTaskOwnersForShutdown();
			expect(structuredStop).toHaveBeenCalledOnce();
			expect(languageStop).toHaveBeenCalledOnce();
		} finally {
			await server.close();
		}
		expect(deps.projectRegistry.stopMaintenance).toHaveBeenCalledOnce();
	});

	it.each(["codex", "pi"] as const)(
		"drains an active %s progress read during shutdown without publishing or rearming its late result",
		async (provider) => {
			vi.useFakeTimers();
			stubRuntimeBoundaries();
			const { deps } = createDependencies();
			const store = new terminal.InMemorySessionSummaryStore();
			const previous = store.ensureEntry("task");
			store.update(
				"task",
				createTestTaskSessionSummary({
					taskId: "task",
					agentId: provider,
					state: "running",
					pid: 123,
					sessionInstanceId: "native-a",
					sessionLaunchPath: "/synthetic/project",
					resumeSessionId: "session-a",
					nativeWorkEvidence: createTestTaskNativeWorkEvidence({
						provider,
						sessionInstanceId: "native-a",
						providerSessionId: "session-a",
					}),
				}),
			);
			const terminalManager = {
				store,
				getTaskSessionProcessIdentity: () => ({
					pid: 123,
					sessionInstanceId: "native-a",
					agentId: provider,
					profileEnvironment: {},
					binary: null,
					launchOperationId: null,
				}),
			} as unknown as terminal.TerminalSessionManager;
			deps.projectRegistry.getTerminalManagerForProject = () => terminalManager;
			deps.projectRegistry.listManagedProjects = () => [
				{
					projectId: "project",
					projectPath: "/synthetic/project",
					terminalManager,
				},
			];
			let resolveRead!: (result: ConversationProgressReadResult) => void;
			const result = new Promise<ConversationProgressReadResult>((resolve) => {
				resolveRead = resolve;
			});
			const read = vi.fn(() => result);
			const cursor: ConversationProgressCursor = { read, beginEpoch: vi.fn(), pause: vi.fn() };
			const createPreview = taskProgress.createTaskProgressPreview;
			vi.spyOn(taskProgress, "createTaskProgressPreview").mockImplementation((input) =>
				createPreview({ ...input, createCursor: () => cursor }),
			);
			const createHooksApi = vi.spyOn(trpc, "createHooksApi");
			const server = await createRuntimeServer(deps);
			try {
				const hooks = createHooksApi.mock.calls[0][0];
				if (!hooks.conversationSourceHints || !hooks.observeProgress)
					throw new Error("Runtime must wire progress hints and observation into hook ingest.");
				hooks.conversationSourceHints.recordProviderHookHint({
					projectId: "project",
					taskId: "task",
					expectedProviderSessionId: "session-a",
					metadata: {
						source: provider,
						sessionId: "session-a",
						sessionInstanceId: "native-a",
						transcriptPath: "/synthetic/session-a.jsonl",
					},
				});
				hooks.observeProgress({ projectId: "project", taskId: "task", store, previous });
				expect(read).toHaveBeenCalledOnce();
				let prepared = false;
				const preparation = server.prepareForShutdown().then(() => {
					prepared = true;
				});
				await vi.advanceTimersByTimeAsync(0);
				expect(prepared).toBe(false);
				expect(cursor.pause).toHaveBeenCalledOnce();
				resolveRead({ text: "late", hasMore: true, sourceBytesExamined: 100 });
				await preparation;
				expect(prepared).toBe(true);
				expect(store.getSummary("task")?.progressMessage).toBeFalsy();
				expect(vi.getTimerCount()).toBe(0);
				await vi.advanceTimersByTimeAsync(taskProgress.PROGRESS_PREVIEW_INTERVAL_MS * 2);
				expect(read).toHaveBeenCalledOnce();
				expect(vi.getTimerCount()).toBe(0);
			} finally {
				resolveRead({ text: null, hasMore: false, sourceBytesExamined: 0 });
				await server.close();
			}
		},
	);

	it("passes the independent persistence owner to hook ingest", async () => {
		stubRuntimeBoundaries();
		const { deps, persistenceClose, hubClose } = createDependencies();
		const createHooksApi = vi.spyOn(trpc, "createHooksApi");
		const server = await createRuntimeServer(deps);
		try {
			expect(createHooksApi).toHaveBeenCalledWith(
				expect.objectContaining({
					persistSessionState: deps.runtimeSessionPersistence.persistRuntimeSessions,
					awaitSessionStateDurable: deps.runtimeSessionPersistence.awaitRuntimeSessionsDurable,
				}),
			);
		} finally {
			await server.close();
		}
		expect(persistenceClose).toHaveBeenCalledOnce();
		expect(hubClose).toHaveBeenCalledOnce();
	});

	it("drains persistence before closing transport and completes cleanup after a durability failure", async () => {
		const { httpClose, terminalClose } = stubRuntimeBoundaries();
		const { deps, persistenceClose, hubClose, diagnosticsClose, markFailed } = createDependencies();
		const persistenceError = new Error("session persistence failed");
		persistenceClose.mockImplementation(async () => {
			expect(hubClose).not.toHaveBeenCalled();
			throw persistenceError;
		});
		const server = await createRuntimeServer(deps);
		await expect(server.close()).rejects.toMatchObject({ errors: [{ errors: [persistenceError] }] });
		expect(hubClose).toHaveBeenCalledOnce();
		expect(terminalClose).toHaveBeenCalledOnce();
		expect(httpClose).toHaveBeenCalledOnce();
		expect(markFailed).toHaveBeenCalledWith(
			expect.objectContaining({ errors: [expect.objectContaining({ errors: [persistenceError] })] }),
		);
		expect(diagnosticsClose).toHaveBeenCalledOnce();
	});

	it("admits terminal bursts without Git probes and fences queued input after a folder change", async () => {
		stubRuntimeBoundaries();
		const { deps } = createDependencies();
		const scope = { projectId: "terminal-project", projectPath: "/synthetic/project" };
		const { manager, write, createWriter } = createNativeManagerFixture();
		deps.projectRegistry.getProjectPathById = () => scope.projectPath;
		deps.projectRegistry.getTerminalManagerForProject = () => manager;
		const checkAvailability = vi.fn(async () => ({ status: "available" as const }));
		deps.projectRegistry.checkProjectAvailability = checkAvailability;
		const indexedScope = vi.spyOn(state, "loadProjectScopeById").mockResolvedValue({
			projectId: scope.projectId,
			repoPath: scope.projectPath,
			statePath: "/synthetic/state",
		});
		vi.spyOn(relocationJournal, "readProjectRelocationJournal").mockResolvedValue(null);
		const server = await createRuntimeServer(deps);
		try {
			const bridge = vi.mocked(terminal.createTerminalWebSocketBridge).mock.calls[0][0];
			const writer = bridge.createTaskInputWriter?.({
				projectId: scope.projectId,
				taskId: "task",
				terminalManager: manager,
			});
			if (!writer) throw new Error("Runtime must install a guarded terminal writer.");
			await Promise.all(Array.from({ length: 100 }, (_, index) => writer.write(Buffer.from(String(index)))));
			expect(write).toHaveBeenCalledTimes(100);
			expect(checkAvailability).not.toHaveBeenCalled();
			const operations = createWriter.mock.calls[0][0].taskResourceOperations as TaskResourceOperationCoordinator;
			let release!: () => void;
			const barrier = new Promise<void>((resolve) => {
				release = resolve;
			});
			const relocating = operations.runProjectExclusive(scope.projectId, async () => await barrier);
			const queuedWrite = writer.write(Buffer.from("old location"));
			indexedScope.mockResolvedValue({
				projectId: scope.projectId,
				repoPath: "/synthetic/renamed",
				statePath: "/synthetic/state",
			});
			release();
			await relocating;
			await expect(queuedWrite).rejects.toThrow("project folder changed");
			expect(write).toHaveBeenCalledTimes(100);
			writer.dispose();
		} finally {
			await server.close();
		}
	});

	it("admits hook bursts without Git probes and still fences relocation", async () => {
		stubRuntimeBoundaries();
		const { deps } = createDependencies();
		const indexed = { projectId: "hook-project", repoPath: "/synthetic/project", statePath: "/synthetic/state" };
		const checkAvailability = vi.fn(async () => ({ status: "available" as const }));
		deps.projectRegistry.checkProjectAvailability = checkAvailability;
		const indexedScope = vi.spyOn(state, "loadProjectScopeById").mockResolvedValue(indexed);
		const relocation = vi.spyOn(relocationJournal, "readProjectRelocationJournal").mockResolvedValue(null);
		const unguardedIngest = vi.fn(async () => ({ ok: true as const }));
		vi.spyOn(trpc, "createHooksApi").mockReturnValue({ ingest: unguardedIngest });
		const server = await createRuntimeServer(deps);
		try {
			const ingest = vi.mocked(hookOutbox.createHookTransitionOutboxReplayer).mock.calls.at(-1)?.[0].ingest;
			if (!ingest) throw new Error("Runtime must replay the outbox through guarded hook ingest.");
			const hook = { taskId: "task", projectId: indexed.projectId, event: "to_in_progress" as const };

			const burst = await Promise.all(Array.from({ length: 20 }, async () => await ingest(hook)));
			expect(burst).toEqual(Array.from({ length: 20 }, () => ({ ok: true })));
			expect(unguardedIngest).toHaveBeenCalledTimes(20);
			expect(checkAvailability).not.toHaveBeenCalled();

			relocation.mockResolvedValueOnce(
				{} as Awaited<ReturnType<typeof relocationJournal.readProjectRelocationJournal>>,
			);
			await expect(ingest(hook)).resolves.toEqual({
				ok: false,
				error: "Project folder relocation is awaiting recovery.",
			});
			indexedScope
				.mockResolvedValueOnce(indexed)
				.mockResolvedValueOnce({ ...indexed, repoPath: "/synthetic/renamed" });
			await expect(ingest(hook)).resolves.toEqual({
				ok: false,
				error: "The project folder changed. Refresh and try again.",
			});
			expect(unguardedIngest).toHaveBeenCalledTimes(20);
		} finally {
			await server.close();
		}
	});

	it("preserves received byte order when project validations would finish in reverse", async () => {
		stubRuntimeBoundaries();
		const { deps } = createDependencies();
		const scope = { projectId: "terminal-project", projectPath: "/synthetic/project" };
		const { manager, write } = createNativeManagerFixture();
		deps.projectRegistry.getProjectPathById = () => scope.projectPath;
		deps.projectRegistry.getTerminalManagerForProject = () => manager;
		const entered = deferred();
		const first = deferred();
		const second = deferred();
		const third = deferred();
		const indexedScope = { projectId: scope.projectId, repoPath: scope.projectPath, statePath: "/synthetic/state" };
		const validation = vi
			.spyOn(state, "loadProjectScopeById")
			.mockImplementationOnce(async () => {
				entered.resolve();
				await first.promise;
				return indexedScope;
			})
			.mockImplementationOnce(async () => {
				await second.promise;
				return indexedScope;
			})
			.mockImplementationOnce(async () => {
				await third.promise;
				return indexedScope;
			});
		vi.spyOn(relocationJournal, "readProjectRelocationJournal").mockResolvedValue(null);
		const server = await createRuntimeServer(deps);
		try {
			const bridge = vi.mocked(terminal.createTerminalWebSocketBridge).mock.calls[0][0];
			const writer = bridge.createTaskInputWriter?.({
				projectId: scope.projectId,
				taskId: "task",
				terminalManager: manager,
			});
			if (!writer) throw new Error("Runtime must install a guarded terminal writer.");
			const writes = ["A", "B", "C"].map((data) => writer.write(Buffer.from(data)));
			await entered.promise;
			third.resolve();
			second.resolve();
			expect(validation).toHaveBeenCalledOnce();
			expect(write).not.toHaveBeenCalled();
			first.resolve();
			await Promise.all(writes);
			expect(write.mock.calls).toEqual([
				["task", Buffer.from("A")],
				["task", Buffer.from("B")],
				["task", Buffer.from("C")],
			]);
			writer.dispose();
		} finally {
			first.resolve();
			second.resolve();
			third.resolve();
			await server.close();
		}
	});

	it("drains input admitted before shutdown and rejects input received after its fence", async () => {
		stubRuntimeBoundaries();
		const { deps } = createDependencies();
		const scope = { projectId: "terminal-project", projectPath: "/synthetic/project" };
		const { manager, write, createWriter } = createNativeManagerFixture();
		deps.projectRegistry.getProjectPathById = () => scope.projectPath;
		deps.projectRegistry.getTerminalManagerForProject = () => manager;
		const entered = deferred();
		const release = deferred();
		vi.spyOn(state, "loadProjectScopeById").mockImplementation(async () => {
			entered.resolve();
			await release.promise;
			return { projectId: scope.projectId, repoPath: scope.projectPath, statePath: "/synthetic/state" };
		});
		vi.spyOn(relocationJournal, "readProjectRelocationJournal").mockResolvedValue(null);
		const server = await createRuntimeServer(deps);
		try {
			const bridge = vi.mocked(terminal.createTerminalWebSocketBridge).mock.calls[0][0];
			const writer = bridge.createTaskInputWriter?.({
				projectId: scope.projectId,
				taskId: "task",
				terminalManager: manager,
			});
			if (!writer) throw new Error("Runtime must install a guarded terminal writer.");
			const admitted = writer.write(Buffer.from("admitted"));
			await entered.promise;
			const operations = createWriter.mock.calls[0][0].taskResourceOperations as TaskResourceOperationCoordinator;
			const drainEntered = deferred();
			const waitForIdle = operations.waitForIdle.bind(operations);
			vi.spyOn(operations, "waitForIdle").mockImplementation(async () => {
				drainEntered.resolve();
				await waitForIdle();
			});
			let prepared = false;
			const preparation = server.prepareForShutdown().then(() => {
				prepared = true;
			});
			await drainEntered.promise;
			expect(prepared).toBe(false);
			await expect(writer.write(Buffer.from("late"))).rejects.toThrow("Runtime is shutting down");
			expect(write).not.toHaveBeenCalled();
			release.resolve();
			await Promise.all([admitted, preparation]);
			expect(prepared).toBe(true);
			expect(write).toHaveBeenCalledExactlyOnceWith("task", Buffer.from("admitted"));
			writer.dispose();
		} finally {
			release.resolve();
			await server.close();
		}
	});

	it("rejects terminal input when relocation recovery is pending or its journal is unreadable", async () => {
		stubRuntimeBoundaries();
		const { deps } = createDependencies();
		const scope = { projectId: "terminal-project", projectPath: "/synthetic/project" };
		const { manager, write } = createNativeManagerFixture();
		deps.projectRegistry.getProjectPathById = () => scope.projectPath;
		deps.projectRegistry.getTerminalManagerForProject = () => manager;
		vi.spyOn(state, "loadProjectScopeById").mockResolvedValue({
			projectId: scope.projectId,
			repoPath: scope.projectPath,
			statePath: "/synthetic/state",
		});
		const pending = vi.spyOn(relocationJournal, "readProjectRelocationJournal").mockResolvedValue({
			projectId: scope.projectId,
			operationId: "move",
			oldPath: scope.projectPath,
			newPath: "/synthetic/renamed",
			kind: "rename",
			folderOnly: true,
			directoryIdentity: { device: "1", inode: "2" },
			worktrees: [],
			taskWorkingDirectories: {},
			version: 1,
			phase: "prepared",
		});
		const server = await createRuntimeServer(deps);
		try {
			const bridge = vi.mocked(terminal.createTerminalWebSocketBridge).mock.calls[0][0];
			const writer = bridge.createTaskInputWriter?.({
				projectId: scope.projectId,
				taskId: "task",
				terminalManager: manager,
			});
			if (!writer) throw new Error("Runtime must install a guarded terminal writer.");
			await expect(writer.write(Buffer.from("pending"))).rejects.toThrow("awaiting recovery");
			pending.mockRejectedValueOnce(new Error("unreadable relocation journal"));
			await expect(writer.write(Buffer.from("uncertain"))).rejects.toThrow("unreadable relocation journal");
			expect(write).not.toHaveBeenCalled();
			writer.dispose();
		} finally {
			await server.close();
		}
	});
});
