import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { ConversationReadService } from "../conversation/conversation-read-service.js";
import {
	deriveTaskIndicatorState,
	KeyedOperationCoordinator,
	type RuntimeProjectStateResponse,
	sessionSummaryMatchesTask,
} from "../core";
import { hasTaskSessionEvidence } from "../core/task-session-capabilities";
import type { ProjectTaskLifecycleService } from "../server/project-task-lifecycle-service";
import type { ProjectBoardCommandService, ProjectTaskLifecycleOperationStore } from "../state";
import { fingerprintBoardCommandPayload } from "../state/legacy-backlog-command-receipts";
import { replayProjectBoardCommand } from "../state/project-state";
import type { TerminalSessionManager } from "../terminal";
import type { RuntimeTrpcContext, RuntimeTrpcProjectScope } from "../trpc/app-router-context";
import { CompanionGateway } from "./gateway";
import type { CompanionCommand } from "./gateway-http";
import type { MobileLaunchCatalogSource } from "./mobile-launch-options.js";
import { type MobileGrant, MobileRuntimeDomain } from "./mobile-runtime-domain.js";
import { RelayGateway } from "./relay-gateway.js";
import { RelayProjectionBudget } from "./relay-projection-budget.js";

type Transport = "serve" | "relay";
type ManagementEnableInput =
	| { generation: string; transport?: "serve" | "relay"; origin: string; port: number; projectId: string }
	| { generation: string; transport: "relay" };

interface Project {
	projectId: string;
	repoPath: string;
	displayName?: string;
}
interface Dependencies {
	loadProject(id: string): Promise<Project | null>;
	runProjectOperation: RuntimeTrpcContext["runProjectOperation"];
	loadState(id: string): Promise<RuntimeProjectStateResponse>;
	conversationReads?: Pick<ConversationReadService, "readRecent">;
	/** Project-scoped picker metadata; passive reads must not spawn a provider. */
	mobileLaunchCatalog?: MobileLaunchCatalogSource;
	lifecycle: {
		execute(...args: Parameters<ProjectTaskLifecycleService["execute"]>): Promise<{ ok: boolean }>;
		getOperation?(
			...args: Parameters<ProjectTaskLifecycleService["getOperation"]>
		): ReturnType<ProjectTaskLifecycleService["getOperation"]>;
	};
	operationStore: {
		get(
			...args: Parameters<ProjectTaskLifecycleOperationStore["get"]>
		): Promise<Pick<
			NonNullable<Awaited<ReturnType<ProjectTaskLifecycleOperationStore["get"]>>>,
			"command" | "status"
		> | null>;
	};
	isClosing(): boolean;
	/** Runtime-owned presentation changes; a hint only asks the phone to read again. */
	subscribeMobileChanges?: (notify: () => void) => () => void;
	/** Full relay workflow dependencies. Omitted only by legacy Serve-focused unit fixtures. */
	listProjects?(): Promise<readonly Project[]>;
	boardCommands?: Pick<ProjectBoardCommandService, "execute">;
	getTerminalManager?(scope: RuntimeTrpcProjectScope): Promise<TerminalSessionManager>;
	sendInput?(
		scope: RuntimeTrpcProjectScope,
		input: {
			taskId: string;
			text: string;
			appendNewline: boolean;
			intent: "write" | "submit";
			sessionInstanceId: string;
		},
		assertGrant: () => void,
	): Promise<{ ok: boolean }>;
}

function digest(parts: unknown[]) {
	return createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
}

// Never resolve a phone ID as a runtime task ID. Bind it to the observed card incarnation and location.
function phoneId(project: Project, taskId: string, createdAt: number, revision: number, session: string | null) {
	return digest([project.projectId, project.repoPath, taskId, createdAt, revision, session]);
}

function sessionAlias(project: Project, taskId: string, session: string | null | undefined) {
	return session ? digest(["session", project.projectId, project.repoPath, taskId, session]) : null;
}

function visibleTasks(project: Project, state: RuntimeProjectStateResponse, budget?: RelayProjectionBudget) {
	const columns = state.board.columns.filter((column) => column.id !== "trash");
	for (const column of columns) budget?.admitColumn(column.cards.length);
	return columns.flatMap((column) => {
		const tasks = [];
		for (const card of column.cards) {
			const stored = state.sessions[card.id];
			const summary = stored && sessionSummaryMatchesTask(card, stored) ? stored : undefined;
			const sessionInstanceId = summary?.sessionInstanceId ?? null;
			const indicator = summary ? deriveTaskIndicatorState(summary) : null;
			const status = indicator?.publicStatus ?? column.id;
			const progress = status === "running" ? summary?.progressMessage?.trim() : null;
			const completed = summary?.latestHookActivity?.finalMessage || summary?.completedResponses.at(-1)?.text;
			const view = {
				id: phoneId(project, card.id, card.createdAt, state.revision, sessionInstanceId),
				title: card.title?.trim().slice(0, 200) || "Untitled task",
				columnId: column.id,
				indicator: indicator?.kind ?? null,
				state: status,
				preview: (progress || completed)?.slice(0, 500) || null,
				sessionInstanceId: sessionAlias(project, card.id, sessionInstanceId),
				canStart: column.id === "review" && !hasTaskSessionEvidence(summary) && stored?.pid == null,
				canStop: !!sessionInstanceId && summary?.pid != null,
			};
			budget?.admitView(view);
			tasks.push({ card, rawSession: sessionInstanceId, view });
		}
		return tasks;
	});
}

export function createCompanionRuntime(deps: Dependencies) {
	let epoch = 0;
	const mobile =
		deps.listProjects && deps.boardCommands && deps.getTerminalManager && deps.sendInput
			? new MobileRuntimeDomain({
					listProjects: deps.listProjects,
					loadProject: deps.loadProject,
					runProjectOperation: deps.runProjectOperation,
					loadState: deps.loadState,
					conversationReads: deps.conversationReads,
					mobileLaunchCatalog: deps.mobileLaunchCatalog,
					boardCommands: deps.boardCommands,
					findBoardReceipt: async (scope, commandId, command) => {
						const state = await deps.loadState(scope.projectId);
						const receipt = await replayProjectBoardCommand(scope.projectPath, state.sessions, {
							commandId,
							fingerprint: fingerprintBoardCommandPayload([command]),
						});
						return receipt ? { acceptedChange: receipt.acceptedChange } : null;
					},
					lifecycle: {
						execute: async (...args) =>
							(await deps.lifecycle.execute(...args)) as Awaited<
								ReturnType<ProjectTaskLifecycleService["execute"]>
							>,
						getOperation: deps.lifecycle.getOperation?.bind(deps.lifecycle),
					},
					getTerminalManager: deps.getTerminalManager,
					sendInput: deps.sendInput,
					isClosing: deps.isClosing,
				})
			: null;
	let closing = false;
	const coordinator = new KeyedOperationCoordinator();
	const serialize = <T>(operation: () => Promise<T>) => coordinator.run("companion", operation);
	function assertCurrent(expected: number) {
		if (expected !== epoch || closing || deps.isClosing()) throw new Error("Companion request expired.");
	}
	async function withProject<T>(
		id: string,
		work: (project: Project, check: () => void) => Promise<T>,
		bound?: Project | null,
	) {
		const expected = epoch;
		const check = () => assertCurrent(expected);
		check();
		const project = await deps.loadProject(id);
		if (
			project?.projectId !== id ||
			(bound !== undefined && (!bound || bound.projectId !== id || project.repoPath !== bound.repoPath))
		)
			throw new Error("Unknown companion project.");
		return deps.runProjectOperation({ projectId: id, projectPath: project.repoPath }, async () => {
			check();
			return work(project, check);
		});
	}
	async function read(project: Project, transport: Transport) {
		const state = await deps.loadState(project.projectId);
		if (state.availability?.status !== "available" || state.repoPath !== project.repoPath)
			throw new Error("Project unavailable.");
		const projectName = project.displayName || basename(project.repoPath) || "Project";
		const budget = transport === "relay" ? new RelayProjectionBudget(projectName) : undefined;
		return { state, tasks: visibleTasks(project, state, budget), projectName };
	}
	const adapter = {
		snapshot: (id: string, bound?: Project | null, transport: Transport = "serve") =>
			withProject(
				id,
				async (project, check) => {
					const { tasks, projectName } = await read(project, transport);
					check();
					return {
						projectName,
						tasks: tasks.map((task) => task.view),
					};
				},
				bound,
			),
		action: (
			id: string,
			request: CompanionCommand,
			assertPhone: () => void,
			bound?: Project | null,
			transport: Transport = "serve",
		) =>
			withProject(
				id,
				async (project, check) => {
					const scope = { projectId: id, projectPath: project.repoPath };
					const operationId = `companion:${digest([request.operationId])}`;
					const prior = await deps.operationStore.get(scope, operationId);
					check();
					if (prior) {
						const c = prior.command;
						if (
							(c.kind !== "start" && c.kind !== "stop") ||
							c.kind !== request.kind ||
							sessionAlias(project, c.taskId, c.kind === "stop" ? c.sessionInstanceId : null) !==
								request.sessionInstanceId ||
							phoneId(
								project,
								c.taskId,
								c.taskCreatedAt,
								c.expectedRevision,
								c.kind === "stop" ? (c.sessionInstanceId ?? null) : null,
							) !== request.taskId
						)
							throw new Error("Operation conflict.");
						if (prior.status === "pending") {
							// Same command fingerprint joins an in-flight operation; a retry never synthesizes a new revision.
							assertPhone();
							if (!(await deps.lifecycle.execute(scope, c)).ok)
								throw new Error("Task action was not completed.");
						} else if (prior.status !== "completed" && prior.status !== "completed_with_warning")
							throw new Error("Task action was not completed.");
						return { ok: true };
					}
					const { state, tasks } = await read(project, transport);
					const task = tasks.find((t) => t.view.id === request.taskId);
					check();
					if (!task) throw new Error("Task no longer available.");
					if (
						task.view.sessionInstanceId !== request.sessionInstanceId ||
						!(request.kind === "start" ? task.view.canStart : task.view.canStop)
					)
						throw new Error("Action no longer available.");
					const identity = {
						operationId,
						taskId: task.card.id,
						taskCreatedAt: task.card.createdAt,
						expectedRevision: state.revision,
					};
					// After admission, Stop targets this exact session even if unrelated board edits commit.
					assertPhone();
					const result = await deps.lifecycle.execute(
						scope,
						request.kind === "start"
							? { ...identity, kind: "start", requireExactRevision: true }
							: { ...identity, kind: "stop", sessionInstanceId: task.rawSession },
					);
					if (!result.ok) throw new Error("Task action was not completed.");
					return { ok: true };
				},
				bound,
			),
	};
	let sharedProject: Project | null = null;
	const boundAdapter = (transport: Transport): ConstructorParameters<typeof CompanionGateway>[0] => ({
		snapshot: (id) => adapter.snapshot(id, sharedProject, transport),
		action: (id, request, assertPhone) => adapter.action(id, request, assertPhone, sharedProject, transport),
	});
	const serve = new CompanionGateway(boundAdapter("serve"));
	const mobileGrants = new Map<string, MobileGrant>();
	const relay = new RelayGateway({
		...boundAdapter("relay"),
		request: async (request, assertPhone, relayGrantId) => {
			assertPhone();
			if (!mobile) throw new Error("Mobile relay domain unavailable.");
			let grant = mobileGrants.get(relayGrantId);
			if (!grant) {
				grant = mobile.createGrant();
				mobileGrants.set(relayGrantId, grant);
			}
			const response = await mobile.dispatch({ ...grant, assertAdmission: assertPhone }, request);
			assertPhone();
			return response;
		},
		onGrantInvalidated: (relayGrantId) => {
			const grant = mobileGrants.get(relayGrantId);
			if (grant) mobile?.revokeGrant(grant);
			mobileGrants.delete(relayGrantId);
		},
	});
	const unsubscribeMobileChanges = deps.subscribeMobileChanges?.(() => relay.notifyMobileChange());
	let gateway: CompanionGateway | RelayGateway = serve;
	const status = () => {
		const value = gateway.status();
		const transport: Transport = gateway === relay ? "relay" : "serve";
		return { ...value, transport: value.enabled ? transport : undefined, relayAvailable: relay.available };
	};
	const fenceManagement = (input: { generation: string }) => {
		assertCurrent(epoch);
		if (input.generation !== gateway.status().generation)
			throw new Error("Companion settings changed. Refresh and try again.");
		epoch++;
	};
	const management = {
		status,
		enable: (input: ManagementEnableInput) =>
			serialize(async () => {
				fenceManagement(input);
				if (input.transport === "relay" && !("projectId" in input)) {
					if (!relay.available) throw new Error("Relay origins are not configured.");
					if (!mobile) throw new Error("Mobile relay domain unavailable.");
					if (gateway !== relay) {
						await gateway.disable(input);
						assertCurrent(epoch);
						sharedProject = null;
						await relay.enable({ generation: relay.status().generation });
						gateway = relay;
					} else {
						await relay.enable(input);
					}
					return status();
				}
				return withProject(input.projectId, async (project, check) => {
					const next = input.transport === "relay" ? relay : serve;
					if (next === relay && !relay.available) throw new Error("Relay origins are not configured.");
					if (next !== gateway) {
						await gateway.disable(input);
						check();
						sharedProject = null;
						await next.enable({ ...input, generation: next.status().generation });
						gateway = next;
					} else await next.enable(input);
					check();
					sharedProject = project;
					return status();
				});
			}),
		pair: (input: { generation: string }) =>
			serialize(async () => {
				fenceManagement(input);
				if (gateway === relay) {
					if (!mobile) throw new Error("Mobile relay domain unavailable.");
					return await relay.pair(input);
				}
				if (!sharedProject) throw new Error("Companion disabled.");
				return withProject(
					sharedProject.projectId,
					async (_project, check) => {
						const result = await gateway.pair(input);
						check();
						return result;
					},
					sharedProject,
				);
			}),
		revoke: (input: { generation: string }) =>
			serialize(async () => {
				fenceManagement(input);
				await gateway.revoke(input);
				return status();
			}),
		disable: (input: { generation: string }) =>
			serialize(async () => {
				fenceManagement(input);
				await gateway.disable(input);
				sharedProject = null;
				return status();
			}),
	};
	const shutdown = async () => {
		closing = true;
		epoch++;
		unsubscribeMobileChanges?.();
		mobile?.close();
		mobileGrants.clear();
		await serialize(async () => {
			sharedProject = null;
			await gateway.shutdown();
		});
	};
	// Acquire management before exclusive project admission (the same order as Enable).
	// Index IDs may be reused when a folder is removed and later re-added.
	function withProjectChange<T>(projectId: string, work: () => Promise<T>) {
		return serialize(async () => {
			if (sharedProject?.projectId === projectId) {
				epoch++;
				sharedProject = null;
				await gateway.shutdown();
			}
			return work();
		});
	}
	return { adapter, management, mobile, shutdown, withProjectChange };
}
