import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_RUNTIME_CONFIG_STATE } from "../../../src/config";
import type {
	DiagnosticRecordEnvelope,
	RuntimeProjectStateResponse,
	RuntimeProjectsResponse,
	RuntimeStateStreamMessage,
	RuntimeTaskSessionSummary,
} from "../../../src/core";
import type {
	RuntimeStateStreamWorkNotificationMessage,
	RuntimeWorkNotification,
} from "../../../src/core/api/notification-presentation";
import type { RuntimeNotificationTaskCard } from "../../../src/core/api/streams";
import type { RuntimeDiagnostics } from "../../../src/diagnostics";
import { lockedFileSystem } from "../../../src/fs/locked-file-system";
import type { CreateRuntimeStateHubDependencies } from "../../../src/server";
import { RuntimeStateHubImpl } from "../../../src/server";
import * as metadata from "../../../src/server/project-metadata-monitor";
import * as state from "../../../src/state";
import { getProjectBoardPath, getProjectDirectoryPath } from "../../../src/state/project-state-utils";
import { InMemorySessionSummaryStore, TerminalSessionManager } from "../../../src/terminal";
import { createBoard, createReviewBoard } from "../../utilities/board-factory";
import {
	createTestTaskHookActivity,
	createTestTaskNativeWorkEvidence,
	createTestTaskOutstandingInteraction,
	createTestTaskSessionSummary,
} from "../../utilities/task-session-factory";
import { withTemporaryHome } from "../../utilities/temp-dir";

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
}

interface InitialSnapshot {
	currentProjectId: string | null;
	projects: RuntimeProjectsResponse["projects"];
	projectId: string | null;
	projectPath: string | null;
	projectState: RuntimeProjectStateResponse | null;
	projectStateError: string | null;
	notificationSummariesByProject: Record<string, RuntimeTaskSessionSummary[]>;
	notificationCardsByProject: Record<string, RuntimeNotificationTaskCard[]>;
	notificationRevisionsByProject: Record<string, number>;
}

interface RuntimeStateHubInternals {
	notificationPublicationStates: ReadonlyMap<string, { tail: Promise<void> }>;
	clients: {
		registerGlobalClient: (client: TestRuntimeClient) => void;
		registerProjectClient: (projectId: string, client: TestRuntimeClient, clientId: string) => void;
	};
	batcher: {
		queueDiagnosticRecord: (record: DiagnosticRecordEnvelope) => void;
	};
	diagnosticClientBySocket: WeakMap<TestRuntimeClient, { clientId: string; capability: string; connectionId: string }>;
	loadInitialSnapshot: (resolved: {
		projectId: string | null;
		projectPath: string | null;
	}) => Promise<InitialSnapshot>;
	handleConnection: (
		client: TestRuntimeClient & { on: (event: string, listener: () => void) => void; close: () => void },
		context: unknown,
	) => Promise<void>;
	enqueueConnectionCatchupForClient: (
		client: TestRuntimeClient,
		input: { projectId: string | null; projectIds: readonly string[] },
	) => void;
}

interface TestRuntimeClient {
	readyState: number;
	send: (payload: string) => void;
	terminate: () => void;
}

type TestRuntimeMessage = RuntimeStateStreamMessage | RuntimeStateStreamWorkNotificationMessage;

function createRuntimeClient(): { client: TestRuntimeClient; messages: TestRuntimeMessage[] } {
	const messages: TestRuntimeMessage[] = [];
	return {
		client: {
			readyState: 1,
			send: (payload) => {
				messages.push(JSON.parse(payload) as TestRuntimeMessage);
			},
			terminate: vi.fn(),
		},
		messages,
	};
}

function createDeferred<T>(): Deferred<T> {
	let resolve: Deferred<T>["resolve"] | null = null;
	let reject: Deferred<T>["reject"] | null = null;
	const promise = new Promise<T>((promiseResolve, promiseReject) => {
		resolve = promiseResolve;
		reject = promiseReject;
	});
	if (!resolve || !reject) {
		throw new Error("Failed to create deferred promise.");
	}
	return { promise, resolve, reject };
}

function createProjectsResponse(): RuntimeProjectsResponse {
	return {
		currentProjectId: "project-1",
		projects: [
			{
				id: "project-1",
				path: "/repo",
				name: "repo",
				boardRevision: 0,
				taskCounts: {
					in_progress: 0,
					review: 0,
					trash: 0,
				},
			},
		],
	};
}

function createProjectStateResponse(): RuntimeProjectStateResponse {
	return {
		repoPath: "/repo",
		statePath: "/state",
		git: {
			currentBranch: "main",
			defaultBranch: "main",
			branches: ["main"],
		},
		board: createBoard("Task"),
		sessions: {},
		revision: 1,
	};
}

function createDiagnosticsStub(): RuntimeDiagnostics {
	return {
		runtimeInstanceId: "runtime-test",
		recorder: {
			onRecord: () => () => undefined,
			onRecordingStateChange: () => () => undefined,
			getRecordingState: () => ({ active: false, startedAt: null, expiresAt: null, scope: null }),
		},
		registerSnapshotProvider: () => () => undefined,
		setBrowserSnapshotRequester: vi.fn(),
		issueBrowserCapability: () => "browser-capability",
		revokeBrowserCapability: vi.fn(),
		recordEvent: vi.fn(),
		getRecords: () => [],
	} as unknown as RuntimeDiagnostics;
}

function createDependencies(input: {
	buildProjectsPayload: (preferredCurrentProjectId: string | null) => Promise<RuntimeProjectsResponse>;
	buildProjectStateSnapshot: (projectId: string) => Promise<RuntimeProjectStateResponse>;
	listManagedProjects: CreateRuntimeStateHubDependencies["projectRegistry"]["listManagedProjects"];
}): CreateRuntimeStateHubDependencies {
	return {
		diagnostics: createDiagnosticsStub(),
		projectRegistry: {
			resolveProjectForStream: async () => ({
				projectId: null,
				projectPath: null,
			}),
			buildProjectsPayload: input.buildProjectsPayload,
			buildProjectStateSnapshot: input.buildProjectStateSnapshot,
			getActiveRuntimeConfig: () => DEFAULT_RUNTIME_CONFIG_STATE,
			loadScopedRuntimeConfig: async () => DEFAULT_RUNTIME_CONFIG_STATE,
			listManagedProjects: input.listManagedProjects,
			getProjectPathById: (projectId) => (projectId === "project-1" ? "/repo" : null),
		},
		boardCommands: {
			reconcileRuntimeMetadata: vi.fn(async () => createBoardCommandResult()),
		},
	};
}

function createBoardCommandResult() {
	return {
		state: createProjectStateResponse(),
		changed: false,
		acceptedChange: false,
		replayed: false,
	};
}

describe("RuntimeStateHub", () => {
	afterEach(() => vi.restoreAllMocks());
	it("drains admitted metadata writes, rejects late observations and keeps clients until transport close", async () => {
		const createMonitor = vi.spyOn(metadata, "createProjectMetadataMonitor");
		const deps = createDependencies({
			buildProjectsPayload: async () => createProjectsResponse(),
			buildProjectStateSnapshot: async () => createProjectStateResponse(),
			listManagedProjects: () => [],
		});
		const write = createDeferred<void>();
		vi.mocked(deps.boardCommands.reconcileRuntimeMetadata).mockImplementation(async () => {
			await write.promise;
			return createBoardCommandResult();
		});
		const hub = new RuntimeStateHubImpl(deps);
		const { client } = createRuntimeClient();
		(hub as unknown as RuntimeStateHubInternals).clients.registerGlobalClient(client);
		try {
			const observer = createMonitor.mock.calls[0][0].onTaskMetadataObserved;
			if (!observer) throw new Error("Missing metadata persistence callback");
			observer("project-1", "/repo", []);
			const stopped = vi.fn();
			const drain = hub.stopMetadata().then(stopped);
			observer("project-1", "/repo", []);
			expect(deps.boardCommands.reconcileRuntimeMetadata).toHaveBeenCalledOnce();
			const monitor = createMonitor.mock.results[0].value;
			await monitor.updateProjectState({ projectId: "project-1", projectPath: "/repo", board: createBoard("Task") });
			expect(monitor.getDiagnosticSnapshot().projects).toEqual([]);
			expect(stopped).not.toHaveBeenCalled();
			write.resolve();
			await drain;
			expect(client.terminate).not.toHaveBeenCalled();
		} finally {
			write.resolve();
			await hub.close();
		}
		expect(client.terminate).toHaveBeenCalledOnce();
	});

	it("streams notification-only baselines without project viewers and grants one renewable socket", async () => {
		const deps = createDependencies({
			buildProjectsPayload: async () => ({ currentProjectId: null, projects: [] }),
			buildProjectStateSnapshot: vi.fn(async () => createProjectStateResponse()),
			listManagedProjects: () => [],
		});
		const resolve = vi.spyOn(deps.projectRegistry, "resolveProjectForStream");
		const capability = vi.spyOn(deps.diagnostics, "issueBrowserCapability");
		const hub = new RuntimeStateHubImpl(deps);
		const generation = randomUUID();
		hub.configureNotificationPresentation(generation);
		const internals = hub as unknown as RuntimeStateHubInternals;
		const makeClient = () => {
			const emitter = new EventEmitter();
			const created = createRuntimeClient();
			const client = Object.assign(created.client, {
				on: emitter.on.bind(emitter),
				close: vi.fn(() => {
					created.client.readyState = 3;
					emitter.emit("close");
				}),
			});
			return { ...created, client, emitter };
		};
		const first = makeClient(),
			second = makeClient();
		try {
			await internals.handleConnection(first.client, { notificationOnly: true, requestedProjectId: "project-1" });
			await internals.handleConnection(second.client, { notificationOnly: true });
			expect(resolve).not.toHaveBeenCalled();
			expect(deps.projectRegistry.buildProjectStateSnapshot).not.toHaveBeenCalled();
			expect(capability).not.toHaveBeenCalled();
			expect(first.messages[0]).toMatchObject({
				type: "snapshot",
				projectState: null,
				notificationCardsByProject: {},
				notificationPresentation: { owner: "browser", runtimeGeneration: generation },
				notificationPreferences: { enabled: DEFAULT_RUNTIME_CONFIG_STATE.audibleNotificationsEnabled },
			});
			const grant = first.messages.find(
				(message) => message.type === "notification_presentation" && message.granted,
			);
			if (grant?.type !== "notification_presentation") throw new Error("Expected desktop grant");
			expect(second.messages.at(-1)).toMatchObject({ type: "notification_presentation", granted: false });
			first.emitter.emit(
				"message",
				Buffer.from(
					JSON.stringify({
						type: "notification_presentation_renew",
						runtimeGeneration: generation,
						epoch: grant.state.epoch,
					}),
				),
			);
			expect(first.messages.at(-1)).toMatchObject({ type: "notification_presentation", granted: true });
			const renderer = createRuntimeClient();
			internals.clients.registerGlobalClient(renderer.client);
			const event: RuntimeWorkNotification = {
				eventId: "1".repeat(64),
				kind: "direct_ask",
				target: { profileId: "work-profile", itemId: "item" },
			};
			hub.publishWorkNotification(event);
			hub.publishWorkNotification(event);
			expect(first.messages.filter(({ type }) => type === "work_notification")).toEqual([
				{ type: "work_notification", event },
			]);
			expect(second.messages.some(({ type }) => type === "work_notification")).toBe(false);
			expect(renderer.messages.some(({ type }) => type === "work_notification")).toBe(false);
			first.client.close();
			const released = second.messages.at(-1);
			if (released?.type !== "notification_presentation") throw new Error("Expected lease release");
			expect(released.state.owner).toBe("browser");
			second.emitter.emit(
				"message",
				Buffer.from(
					JSON.stringify({
						type: "notification_presentation_renew",
						runtimeGeneration: generation,
						epoch: released.state.epoch,
					}),
				),
			);
			expect(second.messages.at(-1)).toMatchObject({ type: "notification_presentation", granted: true });
			// Reacquiring the lease doesn't replay already delivered events.
			hub.publishWorkNotification(event);
			const next = { ...event, eventId: "2".repeat(64) };
			hub.publishWorkNotification(next);
			expect(second.messages.filter(({ type }) => type === "work_notification")).toEqual([
				{ type: "work_notification", event: next },
			]);
			hub.broadcastLogLevel("warn");
			expect(second.messages.at(-1)).toMatchObject({ type: "notification_preferences" });
			second.emitter.emit(
				"message",
				Buffer.from(
					JSON.stringify({
						type: "notification_presentation_renew",
						runtimeGeneration: generation,
						epoch: released.state.epoch,
						arbitrary: true,
					}),
				),
			);
			expect(second.client.close).toHaveBeenCalled();
		} finally {
			await hub.close();
		}
	});

	it("preserves display names and newer location metadata when pairing summaries with a board snapshot", async () => {
		const projects = createProjectsResponse();
		const project = projects.projects[0];
		if (!project) throw new Error("Expected a project fixture.");
		projects.projects[0] = {
			...project,
			path: "/new",
			name: "Saved name",
			displayName: "Saved name",
			metadataRevision: 4,
			availability: { status: "unavailable", reason: "missing" },
		};
		const state = {
			...createProjectStateResponse(),
			repoPath: "/old",
			metadataRevision: 3,
			availability: { status: "available" as const },
		};
		const hub = new RuntimeStateHubImpl(
			createDependencies({
				buildProjectsPayload: async () => projects,
				buildProjectStateSnapshot: async () => state,
				listManagedProjects: () => [],
			}),
		);
		try {
			const snapshot = await (hub as unknown as RuntimeStateHubInternals).loadInitialSnapshot({
				projectId: "project-1",
				projectPath: "/old",
			});
			expect(snapshot.projects[0]).toMatchObject({
				name: "Saved name",
				displayName: "Saved name",
				path: "/new",
				metadataRevision: 4,
				availability: { status: "unavailable", reason: "missing" },
				boardRevision: state.revision,
			});
		} finally {
			await hub.close();
		}
	});

	it("registers a client only after its snapshot and immediately schedules durable catch-up", async () => {
		const hub = new RuntimeStateHubImpl(
			createDependencies({
				buildProjectsPayload: vi.fn(async () => createProjectsResponse()),
				buildProjectStateSnapshot: vi.fn(async () => createProjectStateResponse()),
				listManagedProjects: vi.fn(() => []),
			}),
		);
		const internals = hub as unknown as RuntimeStateHubInternals;
		const snapshotDeferred = createDeferred<InitialSnapshot>();
		const timeline: string[] = [];
		const originalRegisterGlobalClient = internals.clients.registerGlobalClient.bind(internals.clients);
		const originalRegisterProjectClient = internals.clients.registerProjectClient.bind(internals.clients);
		vi.spyOn(internals, "loadInitialSnapshot").mockReturnValue(snapshotDeferred.promise);
		vi.spyOn(internals, "enqueueConnectionCatchupForClient").mockImplementation(() => {
			timeline.push("catch-up");
		});
		vi.spyOn(internals.clients, "registerGlobalClient").mockImplementation((client) => {
			timeline.push("register-global");
			originalRegisterGlobalClient(client);
		});
		vi.spyOn(internals.clients, "registerProjectClient").mockImplementation((projectId, client, clientId) => {
			timeline.push("register-project");
			originalRegisterProjectClient(projectId, client, clientId);
		});
		const client = {
			readyState: 1,
			send: (payload: string) => {
				const message = JSON.parse(payload) as RuntimeStateStreamMessage;
				timeline.push(`send-${message.type}`);
			},
			terminate: vi.fn(),
			close: vi.fn(),
			on: vi.fn(),
		};

		try {
			const connection = internals.handleConnection(client, {
				requestedProjectId: "project-1",
				clientId: "client-1",
				isDocumentVisible: true,
			});
			await vi.waitFor(() => expect(internals.loadInitialSnapshot).toHaveBeenCalledOnce());
			expect(timeline).toEqual([]);

			snapshotDeferred.resolve({
				currentProjectId: "project-1",
				projects: createProjectsResponse().projects,
				projectId: "project-1",
				projectPath: "/repo",
				projectState: createProjectStateResponse(),
				projectStateError: null,
				notificationSummariesByProject: {},
				notificationCardsByProject: {},
				notificationRevisionsByProject: {},
			});
			await connection;

			expect(timeline.slice(0, 4)).toEqual(["send-snapshot", "register-global", "register-project", "catch-up"]);
			expect(timeline.indexOf("send-ui_preferences")).toBeGreaterThan(timeline.indexOf("catch-up"));
		} finally {
			await hub.close();
		}
	});

	it("skips durable connection catch-up when nothing was published while the snapshot loaded", async () => {
		const buildProjectsPayload = vi.fn(async () => createProjectsResponse());
		const snapshotGate = createDeferred<RuntimeProjectStateResponse>();
		const buildProjectStateSnapshot = vi.fn(() => snapshotGate.promise);
		const dependencies = createDependencies({
			buildProjectsPayload,
			buildProjectStateSnapshot,
			listManagedProjects: vi.fn(() => []),
		});
		dependencies.projectRegistry.resolveProjectForStream = async () => ({
			projectId: "project-1",
			projectPath: "/repo",
		});
		const hub = new RuntimeStateHubImpl(dependencies);
		const internals = hub as unknown as RuntimeStateHubInternals;
		const connect = () => {
			const runtimeClient = createRuntimeClient();
			return {
				...runtimeClient,
				connection: internals.handleConnection(
					{ ...runtimeClient.client, on: vi.fn(), close: vi.fn() },
					{ requestedProjectId: "project-1", clientId: "client-1", isDocumentVisible: true },
				),
			};
		};
		try {
			const quiet = connect();
			await vi.waitFor(() => expect(buildProjectStateSnapshot).toHaveBeenCalledOnce());
			snapshotGate.resolve(createProjectStateResponse());
			await quiet.connection;
			await new Promise((resolveWait) => setTimeout(resolveWait, 0));
			expect(buildProjectsPayload).toHaveBeenCalledOnce();
			expect(buildProjectStateSnapshot).toHaveBeenCalledOnce();

			// A publication between snapshot load and registration is caught up.
			const nextSnapshot = createDeferred<RuntimeProjectStateResponse>();
			buildProjectStateSnapshot.mockImplementationOnce(() => nextSnapshot.promise);
			const raced = connect();
			await vi.waitFor(() => expect(buildProjectStateSnapshot).toHaveBeenCalledTimes(2));
			hub.broadcastRuntimeProjectStateSnapshot("project-1", { ...createProjectStateResponse(), revision: 9 });
			nextSnapshot.resolve(createProjectStateResponse());
			await raced.connection;
			await vi.waitFor(() =>
				expect(raced.messages).toContainEqual(
					expect.objectContaining({ type: "project_state_updated", projectId: "project-1" }),
				),
			);
			expect(buildProjectStateSnapshot).toHaveBeenCalledTimes(3);
		} finally {
			await hub.close();
		}
	});

	it("delivers operation errors only to clients viewing the originating project", async () => {
		const hub = new RuntimeStateHubImpl(
			createDependencies({
				buildProjectsPayload: vi.fn(async () => createProjectsResponse()),
				buildProjectStateSnapshot: vi.fn(async () => createProjectStateResponse()),
				listManagedProjects: vi.fn(() => []),
			}),
		);
		const ownProject = createRuntimeClient();
		const otherProject = createRuntimeClient();
		const global = createRuntimeClient();
		const { clients } = hub as unknown as RuntimeStateHubInternals;
		clients.registerProjectClient("project-1", ownProject.client, "client-1");
		clients.registerProjectClient("project-2", otherProject.client, "client-2");
		clients.registerGlobalClient(global.client);
		try {
			hub.broadcastProjectError("project-1", "AI title generation failed. Try again.");
			expect(ownProject.messages).toEqual([{ type: "error", message: "AI title generation failed. Try again." }]);
			expect(otherProject.messages).toEqual([]);
			expect(global.messages).toEqual([]);
		} finally {
			await hub.close();
		}
	});

	it("broadcasts an already-committed authoritative snapshot without rebuilding it", async () => {
		const buildProjectStateSnapshot = vi.fn(async () => createProjectStateResponse());
		const hub = new RuntimeStateHubImpl(
			createDependencies({
				buildProjectsPayload: vi.fn(async () => createProjectsResponse()),
				buildProjectStateSnapshot,
				listManagedProjects: vi.fn(() => []),
			}),
		);
		const projectClient = createRuntimeClient();
		const globalClient = createRuntimeClient();
		(hub as unknown as RuntimeStateHubInternals).clients.registerProjectClient(
			"project-1",
			projectClient.client,
			"client-1",
		);
		(hub as unknown as RuntimeStateHubInternals).clients.registerGlobalClient(globalClient.client);
		const committed = { ...createProjectStateResponse(), revision: 7 };

		try {
			hub.broadcastRuntimeProjectStateSnapshot("project-1", committed);

			expect(buildProjectStateSnapshot).not.toHaveBeenCalled();
			expect(projectClient.messages).toEqual([
				expect.objectContaining({
					type: "project_state_updated",
					projectId: "project-1",
					projectState: committed,
				}),
			]);
			await vi.waitFor(() => {
				expect(globalClient.messages).toContainEqual(
					expect.objectContaining({
						type: "projects_updated",
						projects: [
							expect.objectContaining({
								id: "project-1",
								boardRevision: 7,
								taskCounts: { in_progress: 0, review: 1, trash: 0 },
							}),
						],
					}),
				);
			});
		} finally {
			await hub.close();
		}
	});

	it("replaces background notifications on restore, rename, pin changes, and deletion using the board at send time", async () => {
		const projectId = "project-1";
		const initial = createProjectStateResponse();
		const card = initial.board.columns.find((column) => column.id === "review")?.cards[0];
		if (!card) throw new Error("Expected a Review card in the fixture");
		const boardWith = (columnId: "review" | "trash" | null, title: string | null = null, pinned?: boolean) => ({
			columns: initial.board.columns.map((column) => ({
				...column,
				cards: column.id === columnId ? [{ ...card, title, pinned }] : [],
			})),
		});
		const store = new InMemorySessionSummaryStore();
		store.ensureEntry(card.id);
		store.update(card.id, { taskCreatedAt: card.createdAt, state: "awaiting_review", reviewReason: "hook" });
		const terminalManager = new TerminalSessionManager(store);
		const buildProjectStateSnapshot = vi.fn(async () => initial);
		const lockedBoardRead = vi.spyOn(state, "loadProjectBoardById").mockResolvedValue(boardWith("trash"));
		const cachedBoardRead = vi.spyOn(state.projectBoardReadCache, "loadBoard");
		const hub = new RuntimeStateHubImpl(
			createDependencies({
				buildProjectsPayload: vi.fn(async () => createProjectsResponse()),
				buildProjectStateSnapshot,
				listManagedProjects: () => [{ projectId, projectPath: "/repo", terminalManager }],
			}),
		);
		const global = createRuntimeClient();
		const otherProject = createRuntimeClient();
		const { clients, notificationPublicationStates } = hub as unknown as RuntimeStateHubInternals;
		clients.registerGlobalClient(global.client);
		clients.registerGlobalClient(otherProject.client);
		clients.registerProjectClient("project-2", otherProject.client, "client-2");
		const flush = async () => await notificationPublicationStates.get(projectId)?.tail;
		const notifications = () => global.messages.filter((message) => message.type === "task_notification");
		try {
			await hub.broadcastRuntimeProjectNotificationsUpdated(projectId);
			expect(notifications()[0]).toMatchObject({ notificationRevision: 1, replace: true, summaries: [], cards: [] });

			lockedBoardRead.mockResolvedValue(initial.board);
			hub.broadcastRuntimeProjectStateSnapshot(projectId, { ...initial, revision: 2 });
			await flush();
			expect(notifications()[1]).toMatchObject({
				notificationRevision: 2,
				replace: true,
				summaries: [{ taskId: card.id, reviewReason: "hook" }],
				cards: [{ taskId: card.id, columnId: "review", title: null }],
			});

			hub.broadcastRuntimeProjectStateSnapshot(projectId, { ...initial, revision: 3 });
			await flush();
			expect(notifications()).toHaveLength(2);
			expect(lockedBoardRead).toHaveBeenCalledTimes(2);

			const renamed = boardWith("review", "Generated title");
			lockedBoardRead.mockResolvedValue(renamed);
			hub.broadcastRuntimeProjectStateSnapshot(projectId, { ...initial, board: renamed, revision: 4 });
			hub.broadcastRuntimeProjectStateSnapshot(projectId, { ...initial, board: renamed, revision: 5 });
			await flush();
			// An older publication that finishes enrichment late must not publish its prior title.
			hub.broadcastRuntimeProjectStateSnapshot(projectId, { ...initial, revision: 3 });
			await flush();
			expect(notifications()).toHaveLength(3);
			expect(notifications()[2]).toMatchObject({ replace: true, cards: [{ title: "Generated title" }] });
			expect(cachedBoardRead).not.toHaveBeenCalled();

			// A live delta can expose an intervening pin before the board reverts to the last replacement.
			const pinned = boardWith("review", "Generated title", true);
			hub.trackTerminalManager(projectId, terminalManager);
			cachedBoardRead.mockResolvedValueOnce(boardWith("review", "Intervening title", true));
			store.update(card.id, { warningMessage: "An unrelated warning" });
			await vi.waitFor(() => expect(notifications()).toHaveLength(4));
			expect(notifications()[3]).toMatchObject({ cards: [{ title: "Intervening title", pinned: true }] });
			expect(notifications()[3]).not.toHaveProperty("replace");
			hub.broadcastRuntimeProjectStateSnapshot(projectId, { ...initial, board: renamed, revision: 6 });
			await flush();
			expect(notifications()[4]).toMatchObject({ replace: true, cards: [{ title: "Generated title" }] });
			expect(notifications()[4]).not.toHaveProperty("cards.0.pinned");

			// A pin-only board publication must reach inactive clients even without a session change.
			lockedBoardRead.mockResolvedValue(pinned);
			hub.broadcastRuntimeProjectStateSnapshot(projectId, { ...initial, board: pinned, revision: 7 });
			await flush();
			expect(notifications()[5]).toMatchObject({ replace: true, cards: [{ pinned: true }] });

			const deleted = boardWith(null);
			lockedBoardRead.mockResolvedValue(deleted);
			hub.broadcastRuntimeProjectStateSnapshot(projectId, { ...initial, board: deleted, revision: 8 });
			await flush();
			expect(notifications()).toHaveLength(7);
			expect(notifications()[6]).toMatchObject({ replace: true, summaries: [], cards: [] });
			const revisions = notifications().map((message) => message.notificationRevision);
			expect(revisions).toEqual([...new Set(revisions)].sort((left, right) => left - right));
			expect(otherProject.messages.filter((message) => message.type === "task_notification")).toEqual(
				notifications(),
			);
			expect(buildProjectStateSnapshot).not.toHaveBeenCalled();
			expect(cachedBoardRead).toHaveBeenCalledExactlyOnceWith(projectId);
		} finally {
			await hub.close();
		}
	});

	it("delivers live diagnostic batches only to the explicitly subscribed connection", async () => {
		vi.useFakeTimers();
		const dependencies = createDependencies({
			buildProjectsPayload: vi.fn(async () => createProjectsResponse()),
			buildProjectStateSnapshot: vi.fn(async () => createProjectStateResponse()),
			listManagedProjects: vi.fn(() => []),
		});
		dependencies.diagnostics = {
			...dependencies.diagnostics,
			hasBrowserLiveSubscribers: () => true,
			isBrowserLiveSubscribed: (_clientId: string, capability: string) => capability === "subscribed-capability",
		} as unknown as RuntimeDiagnostics;
		const hub = new RuntimeStateHubImpl(dependencies);
		const subscribed = createRuntimeClient();
		const passive = createRuntimeClient();
		const internals = hub as unknown as RuntimeStateHubInternals;
		internals.clients.registerGlobalClient(subscribed.client);
		internals.clients.registerGlobalClient(passive.client);
		internals.diagnosticClientBySocket.set(subscribed.client, {
			clientId: "subscribed",
			capability: "subscribed-capability",
			connectionId: "connection-1",
		});
		internals.diagnosticClientBySocket.set(passive.client, {
			clientId: "passive",
			capability: "passive-capability",
			connectionId: "connection-2",
		});
		const record: DiagnosticRecordEnvelope = {
			version: 1,
			id: "runtime:1",
			sequence: 1,
			timestamp: 1,
			monotonicOffsetMs: 1,
			runtimeInstanceId: "runtime",
			source: "runtime",
			kind: "event",
			level: "warn",
			name: "runtime.test",
			context: {},
			payload: {},
		};

		try {
			internals.batcher.queueDiagnosticRecord(record);
			await vi.advanceTimersByTimeAsync(150);

			expect(subscribed.messages).toEqual([{ type: "diagnostic_record_batch", records: [record] }]);
			expect(passive.messages).toEqual([]);
		} finally {
			await hub.close();
			vi.useRealTimers();
		}
	});

	it("keeps activity local while fanning semantic review changes and project counts across clients", async () => {
		vi.useFakeTimers();
		const board = createBoard("Tracked task");
		const cachedBoardRead = vi.spyOn(state.projectBoardReadCache, "loadBoard").mockResolvedValue(board);
		const lockedBoardRead = vi.spyOn(state, "loadProjectBoardById");
		let isProjectedReview = true;
		const buildProjectsPayload = vi.fn(async (preferredCurrentProjectId: string | null) => ({
			currentProjectId: preferredCurrentProjectId,
			projects: [
				{
					id: "project-1",
					path: "/repo-1",
					name: "repo-1",
					boardRevision: 1,
					taskCounts: {
						in_progress: isProjectedReview ? 0 : 1,
						review: isProjectedReview ? 1 : 0,
						trash: 0,
					},
				},
				{
					id: "project-2",
					path: "/repo-2",
					name: "repo-2",
					boardRevision: 0,
					taskCounts: { in_progress: 0, review: 0, trash: 0 },
				},
			],
		}));
		const hub = new RuntimeStateHubImpl(
			createDependencies({
				buildProjectsPayload,
				buildProjectStateSnapshot: vi.fn(async () => createProjectStateResponse()),
				listManagedProjects: vi.fn(() => []),
			}),
		);
		const project1Client = createRuntimeClient();
		const project2Client = createRuntimeClient();
		const clients = (hub as unknown as RuntimeStateHubInternals).clients;
		clients.registerGlobalClient(project1Client.client);
		clients.registerProjectClient("project-1", project1Client.client, "client-1");
		clients.registerGlobalClient(project2Client.client);
		clients.registerProjectClient("project-2", project2Client.client, "client-2");

		const initialSummary = createTestTaskSessionSummary({
			taskId: "task-1",
			state: "running",
			agentId: "codex",
			sessionInstanceId: "process-1",
			sessionLaunchPath: "/repo-1",
			pid: 1234,
			startedAt: Date.now(),
			nativeWorkEvidence: createTestTaskNativeWorkEvidence(),
		});
		const store = new InMemorySessionSummaryStore();
		store.ensureEntry("task-1");
		store.update("task-1", initialSummary);
		hub.trackTerminalManager("project-1", new TerminalSessionManager(store));

		try {
			store.update("task-1", {
				lastHookAt: 2,
				latestHookActivity: createTestTaskHookActivity({
					activityText: "Reading files",
					hookEventName: "PreToolUse",
					toolName: "Read",
				}),
			});
			await vi.advanceTimersByTimeAsync(150);

			expect(project1Client.messages.map((message) => message.type)).toEqual(["task_sessions_updated"]);
			expect(project2Client.messages).toEqual([]);
			expect(cachedBoardRead).not.toHaveBeenCalled();
			expect(buildProjectsPayload).not.toHaveBeenCalled();

			project1Client.messages.length = 0;
			project2Client.messages.length = 0;
			const permissionActivity = createTestTaskHookActivity({
				activityText: "Waiting for approval",
				hookEventName: "PermissionRequest",
			});
			store.update("task-1", {
				state: "awaiting_review",
				reviewReason: "hook",
				outstandingInteraction: createTestTaskOutstandingInteraction({
					provider: "codex",
					kind: "permission",
					requestEventName: "PermissionRequest",
				}),
				lastHookAt: 3,
				latestHookActivity: permissionActivity,
			});
			await vi.advanceTimersByTimeAsync(150);
			await vi.waitFor(() => {
				expect(project2Client.messages.some((message) => message.type === "task_notification")).toBe(true);
				expect(project2Client.messages.some((message) => message.type === "projects_updated")).toBe(true);
			});

			expect(project1Client.messages.some((message) => message.type === "task_sessions_updated")).toBe(true);
			expect(project2Client.messages.some((message) => message.type === "task_sessions_updated")).toBe(false);
			for (const client of [project1Client, project2Client]) {
				const notification = client.messages.find((message) => message.type === "task_notification");
				expect(notification).toMatchObject({
					type: "task_notification",
					projectId: "project-1",
					notificationRevision: 1,
					summaries: [
						{
							taskId: "task-1",
							state: "awaiting_review",
							reviewReason: "hook",
							latestHookActivity: permissionActivity,
						},
					],
				});
				const projectsUpdate = client.messages.find((message) => message.type === "projects_updated");
				expect(projectsUpdate).toMatchObject({
					type: "projects_updated",
					currentProjectId: "project-1",
					projects: [
						{
							id: "project-1",
							taskCounts: { in_progress: 0, review: 1, trash: 0 },
						},
						{
							id: "project-2",
							taskCounts: { in_progress: 0, review: 0, trash: 0 },
						},
					],
				});
			}
			expect(cachedBoardRead).toHaveBeenCalledWith("project-1");
			expect(lockedBoardRead).not.toHaveBeenCalled();
			expect(buildProjectsPayload).toHaveBeenCalledOnce();
			expect(buildProjectsPayload).toHaveBeenCalledWith("project-1");

			project1Client.messages.length = 0;
			project2Client.messages.length = 0;
			isProjectedReview = false;
			store.update("task-1", {
				state: "running",
				reviewReason: null,
				outstandingInteraction: null,
				nativeWorkEvidence: createTestTaskNativeWorkEvidence(),
			});
			await vi.advanceTimersByTimeAsync(150);
			await vi.waitFor(() => {
				expect(project2Client.messages.some((message) => message.type === "task_notification")).toBe(true);
				expect(project2Client.messages.some((message) => message.type === "projects_updated")).toBe(true);
			});

			expect(project1Client.messages).toContainEqual(
				expect.objectContaining({
					type: "task_sessions_updated",
					summaries: [expect.objectContaining({ taskId: "task-1", state: "running" })],
				}),
			);
			for (const client of [project1Client, project2Client]) {
				expect(client.messages).toContainEqual(
					expect.objectContaining({
						type: "task_notification",
						projectId: "project-1",
						notificationRevision: 2,
						summaries: [expect.objectContaining({ taskId: "task-1", state: "running" })],
					}),
				);
				expect(client.messages).toContainEqual(
					expect.objectContaining({
						type: "projects_updated",
						projects: [
							expect.objectContaining({
								id: "project-1",
								taskCounts: { in_progress: 1, review: 0, trash: 0 },
							}),
							expect.anything(),
						],
					}),
				);
			}

			project1Client.messages.length = 0;
			project2Client.messages.length = 0;
			isProjectedReview = true;
			store.update("task-1", {
				state: "awaiting_review",
				reviewReason: "hook",
				lastHookAt: 4,
				latestHookActivity: createTestTaskHookActivity({
					activityText: "Ready for review",
					hookEventName: "Stop",
				}),
				outstandingInteraction: null,
			});
			await vi.advanceTimersByTimeAsync(150);

			expect(project1Client.messages).toContainEqual(
				expect.objectContaining({
					type: "task_ready_for_review",
					projectId: "project-1",
					taskId: "task-1",
				}),
			);
			expect(project2Client.messages.some((message) => message.type === "task_ready_for_review")).toBe(false);

			// Further activity in the same completed turn is not another completion edge.
			store.update("task-1", { lastHookAt: 5 });
			await vi.advanceTimersByTimeAsync(150);
			expect(project1Client.messages.filter((message) => message.type === "task_ready_for_review")).toHaveLength(1);
			store.update("task-1", { state: "running", reviewReason: null });
			await vi.advanceTimersByTimeAsync(150);
			store.update("task-1", { state: "awaiting_review", reviewReason: "hook", lastHookAt: 6 });
			await vi.advanceTimersByTimeAsync(150);
			expect(project1Client.messages.filter((message) => message.type === "task_ready_for_review")).toHaveLength(2);
		} finally {
			cachedBoardRead.mockRestore();
			await hub.close();
			vi.useRealTimers();
		}
	});

	it("reuses a warm board to remove Trash notifications and omits cards on a read failure", async () => {
		await withTemporaryHome(async () => {
			const projectId = "project-1";
			const board = createReviewBoard("unrelated-task", "Unrelated task", "task-1");
			await mkdir(getProjectDirectoryPath(projectId), { recursive: true });
			await writeFile(getProjectBoardPath(projectId), JSON.stringify(board));
			state.projectBoardReadCache.forget(projectId);
			const warmBoard = await state.projectBoardReadCache.loadBoard(projectId);
			const cachedBoardRead = vi.spyOn(state.projectBoardReadCache, "loadBoard");
			const lockedBoardRead = vi.spyOn(state, "loadProjectBoardById");
			const projectLocks = vi.spyOn(lockedFileSystem, "withLock");
			const hub = new RuntimeStateHubImpl(
				createDependencies({
					buildProjectsPayload: vi.fn(async () => createProjectsResponse()),
					buildProjectStateSnapshot: vi.fn(async () => createProjectStateResponse()),
					listManagedProjects: vi.fn(() => []),
				}),
			);
			const client = createRuntimeClient();
			(hub as unknown as RuntimeStateHubInternals).clients.registerGlobalClient(client.client);
			const store = new InMemorySessionSummaryStore();
			store.ensureEntry("task-1");
			store.update(
				"task-1",
				createTestTaskSessionSummary({
					taskId: "task-1",
					state: "running",
					nativeWorkEvidence: createTestTaskNativeWorkEvidence(),
				}),
			);
			hub.trackTerminalManager(projectId, new TerminalSessionManager(store));
			try {
				for (const [index, nextState] of (["awaiting_review", "running"] as const).entries()) {
					store.update("task-1", {
						state: nextState,
						reviewReason: nextState === "awaiting_review" ? "hook" : null,
					});
					await vi.waitFor(() =>
						expect(client.messages.filter((message) => message.type === "task_notification")).toHaveLength(
							index + 1,
						),
					);
					expect(await cachedBoardRead.mock.results[index]?.value).toBe(warmBoard);
					const notification = client.messages.filter((message) => message.type === "task_notification")[index];
					expect(notification).toMatchObject({
						projectId,
						summaries: [],
						removedTaskIds: ["task-1"],
						cards: [],
					});
				}
				expect(cachedBoardRead).toHaveBeenCalledTimes(2);
				expect(lockedBoardRead).not.toHaveBeenCalled();
				expect(projectLocks).not.toHaveBeenCalled();

				cachedBoardRead.mockRejectedValueOnce(new Error("synthetic board read failure"));
				store.update("task-1", { state: "awaiting_review", reviewReason: "hook" });
				await vi.waitFor(() =>
					expect(client.messages.filter((message) => message.type === "task_notification")).toHaveLength(3),
				);
				const notifications = client.messages.filter((message) => message.type === "task_notification");
				expect(notifications.map((message) => message.notificationRevision)).toEqual([1, 2, 3]);
				expect(notifications[2]).toMatchObject({
					projectId,
					summaries: [expect.objectContaining({ taskId: "task-1", state: "awaiting_review" })],
				});
				expect(notifications[2]).not.toHaveProperty("cards");
				expect(lockedBoardRead).not.toHaveBeenCalled();
			} finally {
				await hub.close();
				state.projectBoardReadCache.forget(projectId);
			}
		});
	});

	it("attaches card data to snapshots, catch-up, and replacements without changing locked reads or pruning", async () => {
		const projectId = "project-1";
		const board = createReviewBoard("task-1", "Saved Review task", "trashed");
		const review = board.columns.find((column) => column.id === "review");
		const card = review?.cards[0];
		if (!review || !card) throw new Error("Expected a Review card in the fixture");
		review.cards.push({ ...card, id: "replaced" });
		const lockedBoardRead = vi.spyOn(state, "loadProjectBoardById").mockResolvedValue(board);
		const cachedBoardRead = vi.spyOn(state.projectBoardReadCache, "loadBoard");
		const store = new InMemorySessionSummaryStore();
		for (const [taskId, taskCreatedAt] of [
			["task-1", card.createdAt],
			["replaced", card.createdAt - 1],
			["trashed", card.createdAt],
		] as const) {
			store.ensureEntry(taskId);
			store.update(taskId, createTestTaskSessionSummary({ taskId, taskCreatedAt, state: "awaiting_review" }));
		}
		const terminalManager = new TerminalSessionManager(store);
		const hub = new RuntimeStateHubImpl(
			createDependencies({
				buildProjectsPayload: vi.fn(async () => createProjectsResponse()),
				buildProjectStateSnapshot: vi.fn(async () => createProjectStateResponse()),
				listManagedProjects: () => [{ projectId, projectPath: "/repo", terminalManager }],
			}),
		);
		const internals = hub as unknown as RuntimeStateHubInternals;
		const { client, messages } = createRuntimeClient();
		const socket = Object.assign(client, { on: vi.fn(), close: vi.fn() });
		const expectedCards = [
			{ taskId: card.id, createdAt: card.createdAt, title: null, promptPreview: card.prompt, columnId: "review" },
		];
		try {
			await internals.handleConnection(socket, {});
			expect(messages[0]).toMatchObject({
				type: "snapshot",
				notificationSummariesByProject: { [projectId]: [{ taskId: card.id }] },
				notificationCardsByProject: { [projectId]: expectedCards },
				notificationRevisionsByProject: {},
			});
			await vi.waitFor(() =>
				expect(messages.filter((message) => message.type === "task_notification")).toHaveLength(1),
			);
			expect(lockedBoardRead).toHaveBeenCalledTimes(2);
			await hub.broadcastRuntimeProjectNotificationsUpdated(projectId);
			expect(lockedBoardRead).toHaveBeenCalledTimes(3);
			expect(lockedBoardRead.mock.calls).toEqual([[projectId], [projectId], [projectId]]);
			expect(cachedBoardRead).not.toHaveBeenCalled();
			const notifications = messages.filter((message) => message.type === "task_notification");
			expect(notifications.map((message) => message.notificationRevision)).toEqual([1, 2]);
			for (const notification of notifications) {
				expect(notification).toMatchObject({
					replace: true,
					summaries: [{ taskId: card.id }],
					cards: expectedCards,
				});
			}

			lockedBoardRead.mockRejectedValue(new Error("synthetic board read failure"));
			const fallback = await internals.loadInitialSnapshot({ projectId: null, projectPath: null });
			expect(fallback.notificationSummariesByProject[projectId]).toHaveLength(3);
			expect(fallback.notificationCardsByProject).toEqual({});
			await hub.broadcastRuntimeProjectNotificationsUpdated(projectId);
			expect(messages.at(-1)).toMatchObject({ type: "task_notification", replace: true, notificationRevision: 3 });
			expect(messages.at(-1)).not.toHaveProperty("cards");
		} finally {
			await hub.close();
		}
	});

	it("serializes notification board reads so revisions cannot overtake one another", async () => {
		vi.useFakeTimers();
		const firstBoardRead = createDeferred<ReturnType<typeof createBoard>>();
		const board = createBoard("Tracked task");
		const cachedBoardRead = vi
			.spyOn(state.projectBoardReadCache, "loadBoard")
			.mockImplementationOnce(async () => await firstBoardRead.promise)
			.mockResolvedValue(board);
		const lockedBoardRead = vi.spyOn(state, "loadProjectBoardById");
		const hub = new RuntimeStateHubImpl(
			createDependencies({
				buildProjectsPayload: vi.fn(async () => createProjectsResponse()),
				buildProjectStateSnapshot: vi.fn(async () => createProjectStateResponse()),
				listManagedProjects: vi.fn(() => []),
			}),
		);
		const client = createRuntimeClient();
		(hub as unknown as RuntimeStateHubInternals).clients.registerGlobalClient(client.client);
		const store = new InMemorySessionSummaryStore();
		store.ensureEntry("task-1");
		store.update(
			"task-1",
			createTestTaskSessionSummary({
				taskId: "task-1",
				state: "running",
				agentId: "codex",
				sessionInstanceId: "process-1",
				sessionLaunchPath: "/repo",
				pid: 1234,
				nativeWorkEvidence: createTestTaskNativeWorkEvidence(),
			}),
		);
		hub.trackTerminalManager("project-1", new TerminalSessionManager(store));

		try {
			store.update("task-1", {
				state: "awaiting_review",
				reviewReason: "hook",
				latestHookActivity: createTestTaskHookActivity({ hookEventName: "Stop" }),
			});
			await vi.advanceTimersByTimeAsync(150);
			expect(cachedBoardRead).toHaveBeenCalledTimes(1);

			store.update("task-1", {
				state: "running",
				reviewReason: null,
				nativeWorkEvidence: createTestTaskNativeWorkEvidence(),
				latestHookActivity: createTestTaskHookActivity({ hookEventName: "UserPromptSubmit" }),
			});
			await vi.advanceTimersByTimeAsync(150);
			// The second async board read is deliberately held behind the first;
			// otherwise revision 2 could arrive before revision 1 and make revision
			// 1's task delta permanently disappear in the browser.
			expect(cachedBoardRead).toHaveBeenCalledTimes(1);

			firstBoardRead.resolve(board);
			await vi.waitFor(() => expect(cachedBoardRead).toHaveBeenCalledTimes(2));
			await vi.waitFor(() => {
				const notifications = client.messages.filter((message) => message.type === "task_notification");
				expect(notifications).toHaveLength(2);
				expect(notifications.map((message) => message.notificationRevision)).toEqual([1, 2]);
				expect(notifications.map((message) => message.summaries[0]?.state)).toEqual(["awaiting_review", "running"]);
			});
			expect(lockedBoardRead).not.toHaveBeenCalled();
		} finally {
			await hub.close();
			vi.useRealTimers();
		}
	});

	it("broadcasts console verbosity with the current diagnostic recording state", async () => {
		const hub = new RuntimeStateHubImpl(
			createDependencies({
				buildProjectsPayload: vi.fn(async () => createProjectsResponse()),
				buildProjectStateSnapshot: vi.fn(async () => createProjectStateResponse()),
				listManagedProjects: vi.fn(() => []),
			}),
		);
		const client = {
			readyState: 1,
			send: vi.fn(),
			terminate: vi.fn(),
		};

		try {
			(hub as unknown as RuntimeStateHubInternals).clients.registerGlobalClient(client);

			hub.broadcastLogLevel("error");

			expect(client.send).toHaveBeenCalledOnce();
			const payload = client.send.mock.calls[0]?.[0];
			if (typeof payload !== "string") {
				throw new Error("Expected a JSON websocket payload.");
			}
			expect(JSON.parse(payload)).toEqual({
				type: "diagnostic_capture_state",
				consoleLogLevel: "error",
				recording: {
					active: false,
					startedAt: null,
					expiresAt: null,
					scope: null,
				},
			});
		} finally {
			await hub.close();
		}
	});

	it("starts independent initial snapshot loads before awaiting project state", async () => {
		const projectsDeferred = createDeferred<RuntimeProjectsResponse>();
		const projectStateDeferred = createDeferred<RuntimeProjectStateResponse>();
		const buildProjectsPayload = vi.fn((_preferredCurrentProjectId: string | null) => projectsDeferred.promise);
		const buildProjectStateSnapshot = vi.fn((_projectId: string) => projectStateDeferred.promise);
		const listManagedProjects = vi.fn(() => []);
		const hub = new RuntimeStateHubImpl(
			createDependencies({
				buildProjectsPayload,
				buildProjectStateSnapshot,
				listManagedProjects,
			}),
		);

		try {
			const snapshotPromise = (hub as unknown as RuntimeStateHubInternals).loadInitialSnapshot({
				projectId: "project-1",
				projectPath: "/repo",
			});

			await Promise.resolve();

			expect(buildProjectsPayload).toHaveBeenCalledWith("project-1");
			expect(buildProjectStateSnapshot).toHaveBeenCalledWith("project-1");
			expect(listManagedProjects).toHaveBeenCalledOnce();

			projectsDeferred.resolve(createProjectsResponse());
			projectStateDeferred.reject(new Error("state failed"));

			const snapshot = await snapshotPromise;
			expect(snapshot.currentProjectId).toBe("project-1");
			expect(snapshot.projects).toEqual(createProjectsResponse().projects);
			expect(snapshot.projectState).toBeNull();
			expect(snapshot.projectStateError).toBe("state failed");
			expect(snapshot.notificationSummariesByProject).toEqual({});
		} finally {
			await hub.close();
		}
	});

	it("pairs initial project counts with the exact included board revision", async () => {
		const projectState = { ...createProjectStateResponse(), revision: 7 };
		const hub = new RuntimeStateHubImpl(
			createDependencies({
				buildProjectsPayload: vi.fn(async () => ({
					currentProjectId: "project-1",
					projects: [
						{
							id: "project-1",
							path: "/repo",
							name: "repo",
							boardRevision: 8,
							taskCounts: { in_progress: 0, review: 1, trash: 0 },
						},
					],
				})),
				buildProjectStateSnapshot: vi.fn(async () => projectState),
				listManagedProjects: vi.fn(() => []),
			}),
		);

		try {
			const snapshot = await (hub as unknown as RuntimeStateHubInternals).loadInitialSnapshot({
				projectId: "project-1",
				projectPath: "/repo",
			});

			expect(snapshot.projectState?.revision).toBe(7);
			expect(snapshot.projects).toEqual([
				expect.objectContaining({
					id: "project-1",
					boardRevision: 7,
					taskCounts: { in_progress: 0, review: 1, trash: 0 },
				}),
			]);
		} finally {
			await hub.close();
		}
	});

	it("loads the project list and notification summaries concurrently when no project is selected", async () => {
		const projectsDeferred = createDeferred<RuntimeProjectsResponse>();
		const buildProjectsPayload = vi.fn((_preferredCurrentProjectId: string | null) => projectsDeferred.promise);
		const buildProjectStateSnapshot = vi.fn(async () => createProjectStateResponse());
		const listManagedProjects = vi.fn(() => []);
		const hub = new RuntimeStateHubImpl(
			createDependencies({
				buildProjectsPayload,
				buildProjectStateSnapshot,
				listManagedProjects,
			}),
		);

		try {
			const snapshotPromise = (hub as unknown as RuntimeStateHubInternals).loadInitialSnapshot({
				projectId: null,
				projectPath: null,
			});

			await Promise.resolve();

			expect(buildProjectsPayload).toHaveBeenCalledWith(null);
			expect(buildProjectStateSnapshot).not.toHaveBeenCalled();
			expect(listManagedProjects).toHaveBeenCalledOnce();

			projectsDeferred.resolve({
				currentProjectId: null,
				projects: [],
			});

			const snapshot = await snapshotPromise;
			expect(snapshot).toMatchObject({
				currentProjectId: null,
				projects: [],
				projectId: null,
				projectPath: null,
				projectState: null,
				projectStateError: null,
				notificationSummariesByProject: {},
			});
		} finally {
			await hub.close();
		}
	});
});
