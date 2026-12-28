import { createHash, randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { ConversationReadResult } from "../conversation/contracts.js";
import type { ConversationReadService } from "../conversation/conversation-read-service.js";
import type { RuntimeProjectBoardCommand } from "../core";
import {
	canSendMobileTaskInput,
	deriveTaskIndicatorState,
	type RuntimeProjectStateResponse,
	type RuntimeTaskLifecycleCommand,
	type RuntimeTaskLifecycleResult,
	type RuntimeTaskSessionSummary,
	sessionSummaryMatchesTask,
} from "../core";
import type { RuntimeBoardCard } from "../core/api/board.js";
import { runtimeProjectBoardCommandSchema } from "../core/api/project-board-command.js";
import type { AppThemeId } from "../core/app-themes.js";
import { hasTaskSessionEvidence } from "../core/task-session-capabilities";
import type { ProjectBoardCommandService } from "../state";
import type { TerminalSessionManager } from "../terminal";
import type { LiveSettingsControl, LiveSettingsValue } from "../terminal/live-settings.js";
import type { RuntimeTrpcProjectScope } from "../trpc/app-router-context";
import {
	MOBILE_ACTIVITY_MAX_PROJECTS,
	MOBILE_ACTIVITY_MAX_SCANNED_CARDS,
	projectMobileActivity,
} from "./mobile-activity-projection.js";
import { conversationGeneration, projectMobileConversation } from "./mobile-conversation-projection.js";
import {
	type MobileLaunchCatalog,
	type MobileLaunchCatalogSource,
	mobileLaunchCatalogSchema,
	mobileLaunchChoiceSchema,
	projectMobileSavedLaunch,
	readMobileLaunchCatalog,
	resolveMobileLaunchChoice,
} from "./mobile-launch-options.js";
import {
	MOBILE_MAX_SNAPSHOT_TASKS,
	MOBILE_TASK_PAGE_SIZE,
	type MobileDiscoveryRow,
	type MobileOperation,
	type MobileProject,
	type MobileRequest,
	type MobileResponse,
	type MobileTask,
	mobileLiveSettingsValueSchema,
} from "./mobile-protocol.js";
import {
	fitMobileTaskIdentityBudget,
	type PeekTaskUncommittedChanges,
	projectMobileTaskIdentity,
} from "./mobile-task-identity-projection.js";

interface Project {
	projectId: string;
	repoPath: string;
	displayName?: string;
}

export interface MobileRuntimeDomainDependencies {
	getTheme?: () => AppThemeId;
	listProjects(): Promise<readonly Project[]>;
	loadProject(id: string): Promise<Project | null>;
	runProjectOperation<T>(scope: RuntimeTrpcProjectScope, operation: () => Promise<T>): Promise<T>;
	loadState(id: string): Promise<RuntimeProjectStateResponse>;
	/** Optional for isolated callers; production reads board/sessions without hydrating managers or Git. */
	loadActivityState?(
		id: string,
	): Promise<
		Pick<RuntimeProjectStateResponse, "repoPath" | "board" | "sessions" | "availability" | "metadataRevision">
	>;
	peekTaskUncommittedChanges?: PeekTaskUncommittedChanges;
	/** Validated, bounded provider history. No terminal output is used as a message source. */
	conversationReads?: Pick<ConversationReadService, "readRecent">;
	/** Explicit model reads only; snapshot reads the configured default without discovery. */
	mobileLaunchCatalog?: MobileLaunchCatalogSource;
	/** Exact-session native live control. No terminal commands or launch-preference fallback. */
	liveSettings?: LiveSettingsControl;
	boardCommands: Pick<ProjectBoardCommandService, "execute">;
	/** Read an exact committed board receipt without replaying the command. */
	findBoardReceipt(
		scope: RuntimeTrpcProjectScope,
		commandId: string,
		command: RuntimeProjectBoardCommand,
	): Promise<{ acceptedChange: boolean } | null>;
	lifecycle: {
		execute(
			scope: RuntimeTrpcProjectScope,
			command: RuntimeTaskLifecycleCommand,
		): Promise<RuntimeTaskLifecycleResult>;
		getOperation?(scope: RuntimeTrpcProjectScope, operationId: string): Promise<RuntimeTaskLifecycleResult | null>;
	};
	getTerminalManager(scope: RuntimeTrpcProjectScope): Promise<TerminalSessionManager>;
	sendInput(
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
	isClosing(): boolean;
}

export interface MobileGrant {
	/** Random, runtime-memory-only grant identity. It is never sent to the phone. */
	id: string;
	/** Per-request relay admission: checks expiry and transport after every prerequisite await. */
	assertAdmission?: () => void;
}

interface GrantState {
	active: boolean;
	/** No TTL/LRU: evicting a receipt could turn a retry into a duplicate mutation. */
	operations: Map<string, StoredOperation>;
}

interface StoredOperation {
	fingerprint: string;
	projectId: string;
	operation: MobileOperation;
}

interface OutputState {
	dispose: (() => void) | null;
	idleTimer: NodeJS.Timeout | null;
	projectId: string;
	taskId: string;
	taskCreatedAt: number;
	sessionInstanceId: string;
	launchId: string;
	sequence: number;
	chunks: string[];
	bytes: number;
}

const OUTPUT_MAX_BYTES = 32 * 1024;
const OUTPUT_MAX_CHUNKS = 32;
const OUTPUT_IDLE_MS = 30_000;
// Freshness policy, not authorization: scope/identity/grant are checked on every request.
// An open mobile thread polls every few seconds. Keep only a small coalescing window so
// late provider writes arrive on its next ordinary poll while bounding read amplification.
const CONVERSATION_CACHE_MS = 2_000;

interface CachedConversationRead {
	generation: string;
	read: Promise<ConversationReadResult | null>;
	until: number;
	pending: boolean;
}

function digest(parts: unknown[]): string {
	return createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
}

function opaqueProjectToken(grant: MobileGrant, project: Project): string {
	return digest(["mobile-project", grant.id, project.projectId, project.repoPath]);
}

function opaqueLaunchId(
	grant: MobileGrant,
	project: Project,
	taskId: string,
	taskCreatedAt: number,
	session: string,
): string {
	return digest(["mobile-launch", grant.id, project.projectId, project.repoPath, taskId, taskCreatedAt, session]);
}

function cursorFor(state: OutputState): string | null {
	return state.sequence > 0 ? digest(["mobile-output", state.launchId, state.sequence]) : null;
}

function operationKey(projectId: string, operationId: string): string {
	return JSON.stringify([projectId, operationId]);
}

function lifecycleOperationId(grant: MobileGrant, operationId: string): string {
	return `mobile:${digest([grant.id, operationId])}`;
}

function boardOperationId(grant: MobileGrant, operationId: string): string {
	return `mobile-create:${digest([grant.id, operationId])}`;
}

function mobileOperation(operationId: string, result: RuntimeTaskLifecycleResult): MobileOperation {
	return {
		operationId,
		status: result.operation.status,
		outcomeCode: result.operation.outcomeCode,
	};
}

function unknownOperation(operationId: string): MobileOperation {
	return { operationId, status: "unknown", outcomeCode: null };
}

/** Compare full effective settings, including Pi's provider. Never infer an omitted field from launch preferences. */
function sameLiveSettings(left: LiveSettingsValue, right: LiveSettingsValue): boolean {
	return (
		left.agentId === right.agentId &&
		left.model === right.model &&
		left.provider === right.provider &&
		left.thinking === right.thinking
	);
}

async function readFreshLiveCatalog(source: MobileLaunchCatalogSource, scope: RuntimeTrpcProjectScope) {
	// Explicit discovery may fall back to the last successful catalog on failure.
	// A fallback cannot authorize a change or claim a fresh effective settings view.
	return await readMobileLaunchCatalog(
		{
			...source,
			piModels: async (projectScope, explicit) => {
				const response = await source.piModels(projectScope, explicit);
				return response?.usingCachedModels || response?.unavailableReason ? null : response;
			},
		},
		scope,
		"pi",
		true,
	);
}

function authorizedLiveValue(value: LiveSettingsValue, catalog: MobileLaunchCatalog, agentId: string): boolean {
	if (
		!mobileLiveSettingsValueSchema.safeParse(value).success ||
		catalog.agentId !== agentId ||
		value.agentId !== agentId
	)
		return false;
	return catalog.models.some(
		(model) => model.id === value.model && model.provider === value.provider && model.levels.includes(value.thinking),
	);
}

/** Retain the newest text up to the byte limit without splitting Unicode code points. */
function outputTail(text: string, maxBytes: number): string {
	let bytes = 0;
	let start = text.length;
	while (start > 0) {
		const unit = text.charCodeAt(start - 1);
		const prior = start > 1 ? text.charCodeAt(start - 2) : 0;
		const characterStart =
			unit >= 0xdc00 && unit <= 0xdfff && prior >= 0xd800 && prior <= 0xdbff ? start - 2 : start - 1;
		const size = Buffer.byteLength(text.slice(characterStart, start), "utf8");
		if (bytes + size > maxBytes) break;
		bytes += size;
		start = characterStart;
	}
	return text.slice(start);
}

function safeOutput(text: string): string {
	// Mobile output is presentation only. Never give a phone raw terminal escapes or control protocols.
	return (
		text
			// biome-ignore lint/suspicious/noControlCharactersInRegex: Strip terminal escape protocols before phone presentation.
			.replace(/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[()][0-2AB])/g, "")
			.replace(/[\p{Cc}\p{Cf}]/gu, (value) => (value === "\n" || value === "\t" ? value : ""))
	);
}

function delegationView(
	summary: RuntimeTaskSessionSummary | undefined,
	indicator: ReturnType<typeof deriveTaskIndicatorState> | null,
): MobileTask["delegation"] {
	if (!summary?.sessionInstanceId || summary.pid == null) return undefined;
	const sessionInstanceId = summary.sessionInstanceId;

	const activeBackgroundCount =
		summary.agentId === "pi" &&
		indicator?.publicStatus === "running" &&
		summary.nativeWorkEvidence?.provider === "pi" &&
		summary.nativeWorkEvidence.sessionInstanceId === sessionInstanceId
			? (summary.backgroundSubagentCount ?? null)
			: null;
	const waitingForUserCount =
		(summary.agentId === "claude" || summary.agentId === "codex") && indicator?.publicStatus === "needs_input"
			? (summary.subagentInteractions?.filter(
					(interaction) =>
						interaction.status === "waiting" &&
						interaction.provider === summary.agentId &&
						interaction.sessionInstanceId === sessionInstanceId,
				).length ?? 0)
			: 0;

	return activeBackgroundCount !== null || waitingForUserCount > 0
		? { activeBackgroundCount, waitingForUserCount }
		: undefined;
}

function mobileWorkspaceBaseRef(state: RuntimeProjectStateResponse): string | null {
	if (state.git.folderOnly) return null;
	const current = state.git.currentBranch;
	if (current?.trim()) return current;
	const fallback = state.git.defaultBranch;
	return fallback?.trim() ? fallback : null;
}

function getCurrentTask(state: RuntimeProjectStateResponse, taskId: string, taskCreatedAt: number) {
	for (const column of state.board.columns) {
		if (column.id !== "review" && column.id !== "in_progress") continue;
		for (const card of column.cards) {
			if (card.id !== taskId || card.createdAt !== taskCreatedAt) continue;
			const saved = state.sessions[card.id];
			return {
				card,
				columnId: column.id,
				summary: saved && sessionSummaryMatchesTask(card, saved) ? saved : undefined,
			};
		}
	}
	return null;
}

function taskProjection(
	grant: MobileGrant,
	project: Project,
	state: RuntimeProjectStateResponse,
	peekTaskUncommittedChanges?: PeekTaskUncommittedChanges,
) {
	const scope = { projectId: project.projectId, repoPath: state.repoPath, metadataRevision: state.metadataRevision };
	const columns: { id: MobileTask["columnId"]; cards: RuntimeBoardCard[] }[] = [];
	let total = 0;
	for (const { id, cards } of state.board.columns) {
		if (id !== "review" && id !== "in_progress") continue;
		columns.push({ id, cards });
		total += cards.length;
	}

	function row(card: RuntimeBoardCard, columnId: MobileTask["columnId"]) {
		const stored = state.sessions[card.id];
		const summary = stored && sessionSummaryMatchesTask(card, stored) ? stored : undefined;
		const indicator = summary ? deriveTaskIndicatorState(summary) : null;
		const display: MobileDiscoveryRow = {
			taskId: card.id,
			taskCreatedAt: card.createdAt,
			title: card.title?.trim().slice(0, 200) || "Untitled task",
			columnId,
			indicator: indicator?.kind ?? null,
			state: indicator?.publicStatus ?? "review",
			...projectMobileTaskIdentity(card, state.repoPath),
			...(card.pinned === true ? { pinned: true } : {}),
			...(peekTaskUncommittedChanges?.(scope, card) === true ? { hasUncommittedChanges: true } : {}),
		};
		return { display, summary, indicator };
	}

	function detail(card: RuntimeBoardCard, columnId: MobileTask["columnId"]): MobileTask {
		const { display, summary, indicator } = row(card, columnId);
		const sessionInstanceId = summary?.sessionInstanceId ?? null;
		const launched = Boolean(sessionInstanceId && summary?.pid != null);
		const progress = indicator?.publicStatus === "running" ? summary?.progressMessage?.trim() : null;
		const completed = summary?.latestHookActivity?.finalMessage || summary?.completedResponses.at(-1)?.text;
		const delegation = delegationView(summary, indicator);
		const savedLaunch = mobileLaunchChoiceSchema.safeParse(projectMobileSavedLaunch(card));
		return {
			...display,
			preview: (progress || completed)?.slice(0, 500) || null,
			sessionInstanceId,
			launchId:
				launched && sessionInstanceId
					? opaqueLaunchId(grant, project, card.id, card.createdAt, sessionInstanceId)
					: null,
			canStart: columnId === "review" && !hasTaskSessionEvidence(summary) && summary?.pid == null,
			canStop: launched,
			canInput: canSendMobileTaskInput(summary),
			...(savedLaunch.success ? { launch: savedLaunch.data } : {}),
			...(delegation ? { delegation } : {}),
		};
	}

	function page(index: number) {
		// Each read replaces one page; never join results from different board revisions.
		const page = Math.min(index, Math.max(0, Math.ceil(total / MOBILE_TASK_PAGE_SIZE) - 1));
		let skip = page * MOBILE_TASK_PAGE_SIZE;
		const rows: MobileDiscoveryRow[] = [];
		for (const { id, cards } of columns) {
			for (const card of cards.slice(skip, skip + MOBILE_TASK_PAGE_SIZE - rows.length))
				rows.push(row(card, id).display);
			skip = Math.max(0, skip - cards.length);
			if (rows.length === MOBILE_TASK_PAGE_SIZE) break;
		}
		return { page, total, rows };
	}
	return { total, page, detail, all: () => columns.flatMap(({ id, cards }) => cards.map((card) => detail(card, id))) };
}

/**
 * Runtime-owned domain for the relay-only mobile workflow. Pairing/crypto remains
 * transport-owned; every request here is admitted through a live in-memory grant.
 */
export class MobileRuntimeDomain {
	private readonly grants = new Map<string, GrantState>();
	private readonly output = new Map<string, OutputState>();
	private readonly outputByTask = new Map<string, string>();
	/** One recent read per grant; repeated polls coalesce without retaining a transcript archive. */
	private readonly conversationReads = new Map<string, CachedConversationRead>();
	private closed = false;

	constructor(private readonly deps: MobileRuntimeDomainDependencies) {}

	createGrant(): MobileGrant {
		this.assertOpen();
		const grant = { id: randomUUID() };
		this.grants.set(grant.id, { active: true, operations: new Map() });
		return grant;
	}

	revokeGrant(grant: MobileGrant): void {
		const state = this.grants.get(grant.id);
		if (!state) return;
		state.active = false;
		this.grants.delete(grant.id);
		this.conversationReads.delete(grant.id);
		for (const key of this.output.keys()) {
			if (!key.startsWith(`${grant.id}:`)) continue;
			this.discardOutput(key);
		}
		for (const key of this.outputByTask.keys()) {
			if (key.startsWith(`${grant.id}:`)) this.outputByTask.delete(key);
		}
	}

	async dispatch(grant: MobileGrant, request: MobileRequest): Promise<MobileResponse> {
		try {
			switch (request.kind) {
				case "projects":
					return await this.projects(grant);
				case "activity":
					return await this.activity(grant);
				case "snapshot":
				case "taskPage":
					return await this.snapshot(grant, request);
				case "models":
					return await this.models(grant, request);
				case "liveSettings":
					return await this.liveSettings(grant, request);
				case "changeLiveSettings":
					return await this.changeLiveSettings(grant, request);
				case "trashList":
					return await this.trashList(grant, request);
				case "conversation":
					return await this.conversation(grant, request);
				case "create":
					return await this.create(grant, request);
				case "start":
					return await this.start(grant, request);
				case "trash":
					return await this.trash(grant, request);
				case "restore":
					return await this.restore(grant, request);
				case "stop":
					return await this.stop(grant, request);
				case "input":
					return await this.input(grant, request);
				case "operation":
					return await this.operation(grant, request);
				case "output":
					return await this.outputPoll(grant, request);
			}
		} catch (error) {
			return { kind: "error", code: this.errorCode(error) };
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const key of this.output.keys()) this.discardOutput(key);
		this.output.clear();
		this.outputByTask.clear();
		this.conversationReads.clear();
		// Restart deliberately invalidates all grants and their no-replay operation receipts.
		this.grants.clear();
	}

	private async projects(grant: MobileGrant): Promise<MobileResponse> {
		this.assertGrant(grant);
		const entries = await this.deps.listProjects();
		const projects: MobileProject[] = [];
		for (const entry of entries) {
			const project = await this.deps.loadProject(entry.projectId);
			if (!project || project.repoPath !== entry.repoPath) continue;
			try {
				const state = await this.deps.loadState(project.projectId);
				if (state.availability?.status !== "available" || state.repoPath !== project.repoPath) continue;
				projects.push({
					projectId: project.projectId,
					projectToken: opaqueProjectToken(grant, project),
					name: (project.displayName || basename(project.repoPath) || "Project").slice(0, 120),
				});
			} catch {
				// An unavailable project is never listed and cannot be addressed by a stale token.
			}
		}
		this.assertGrant(grant);
		return { kind: "projects", projects, theme: this.deps.getTheme?.() };
	}

	private async activity(grant: MobileGrant): Promise<MobileResponse> {
		this.assertGrant(grant);
		const projects = await this.deps.listProjects();
		this.assertGrant(grant);
		let partial = projects.length > MOBILE_ACTIVITY_MAX_PROJECTS;
		let remainingCards = MOBILE_ACTIVITY_MAX_SCANNED_CARDS;
		const states: Array<{
			projectId: string;
			projectToken: string;
			projectName: string;
			state: Pick<RuntimeProjectStateResponse, "repoPath" | "board" | "sessions" | "metadataRevision">;
		}> = [];
		for (const entry of projects.slice(0, MOBILE_ACTIVITY_MAX_PROJECTS)) {
			this.assertGrant(grant);
			try {
				const project = await this.deps.loadProject(entry.projectId);
				this.assertGrant(grant);
				if (!project || project.repoPath !== entry.repoPath) {
					partial = true;
					continue;
				}
				const state = await (this.deps.loadActivityState ?? this.deps.loadState)(project.projectId);
				this.assertGrant(grant);
				if (state.availability?.status !== "available" || state.repoPath !== project.repoPath) {
					partial = true;
					continue;
				}
				states.push({
					projectId: project.projectId,
					projectToken: opaqueProjectToken(grant, project),
					projectName: (project.displayName || basename(project.repoPath) || "Project").slice(0, 120),
					state,
				});
				for (const column of state.board.columns) {
					if (column.id !== "trash") remainingCards -= column.cards.length;
				}
				// Only proven overflow makes later reads irrelevant. The projection marks the omission partial.
				if (remainingCards < 0) break;
			} catch {
				this.assertGrant(grant);
				partial = true;
			}
		}
		this.assertGrant(grant);
		return projectMobileActivity(states, partial, this.deps.peekTaskUncommittedChanges, this.deps.getTheme?.());
	}

	private async snapshot(
		grant: MobileGrant,
		request: Extract<MobileRequest, { kind: "snapshot" | "taskPage" }>,
	): Promise<MobileResponse> {
		return await this.withProject(grant, request, async (project, scope) => {
			const state = await this.readAvailable(project);
			this.assertGrant(grant);
			const tasks = taskProjection(grant, project, state, this.deps.peekTaskUncommittedChanges);
			const header = {
				theme: this.deps.getTheme?.(),
				projectId: project.projectId,
				projectToken: request.projectToken,
				projectName: (project.displayName || basename(project.repoPath) || "Project").slice(0, 120),
				revision: state.revision,
			};
			if (request.kind === "taskPage") {
				const current = await this.deps.loadProject(project.projectId);
				this.assertGrant(grant);
				if (!current || opaqueProjectToken(grant, current) !== request.projectToken)
					return { kind: "error", code: "project_changed" };
				const { focus } = request;
				const exact = focus && getCurrentTask(state, focus.taskId, focus.taskCreatedAt);
				if (focus && !exact) return { kind: "error", code: "task_changed" };
				return {
					kind: "taskPage",
					...header,
					...tasks.page(request.page),
					...(exact ? { focusedTask: tasks.detail(exact.card, exact.columnId) } : {}),
				};
			}
			if (tasks.total > MOBILE_MAX_SNAPSHOT_TASKS) return { kind: "error", code: "too_large" };
			const launchAgentId = await this.deps.mobileLaunchCatalog?.getDefaultAgentId(scope).catch(() => undefined);
			this.assertGrant(grant);
			return fitMobileTaskIdentityBudget<Extract<MobileResponse, { kind: "snapshot" }>>({
				kind: "snapshot",
				...header,
				workspace: { baseRef: mobileWorkspaceBaseRef(state) },
				...(launchAgentId ? { launchAgentId } : {}),
				trashEnabled: true,
				tasks: tasks.all(),
			});
		});
	}

	private async models(
		grant: MobileGrant,
		request: Extract<MobileRequest, { kind: "models" }>,
	): Promise<MobileResponse> {
		return await this.withProject(grant, request, async (project, scope) => {
			if (!this.deps.mobileLaunchCatalog) return { kind: "error", code: "not_supported" };
			const catalog = await readMobileLaunchCatalog(this.deps.mobileLaunchCatalog, scope, request.agentId, true);
			this.assertGrant(grant);
			if (!catalog) return { kind: "error", code: "unavailable" };
			return { kind: "models", projectId: project.projectId, projectToken: request.projectToken, ...catalog };
		});
	}

	/** Identity is checked against both the authoritative card and the native process. */
	private async liveTarget(
		grant: MobileGrant,
		project: Project,
		scope: RuntimeTrpcProjectScope,
		request: Extract<MobileRequest, { kind: "liveSettings" | "changeLiveSettings" }>,
	) {
		this.assertGrant(grant);
		const state = await this.readAvailable(project);
		this.assertGrant(grant);
		const currentProject = await this.deps.loadProject(project.projectId);
		this.assertGrant(grant);
		if (!currentProject || currentProject.repoPath !== project.repoPath) throw new Error("project_changed");
		const task = getCurrentTask(state, request.taskId, request.taskCreatedAt);
		if (!task) throw new Error("task_changed");
		if (!this.matchesLaunch(grant, project, task.card, task.summary, request.sessionInstanceId, request.launchId))
			throw new Error("stale_session");
		const manager = await this.deps.getTerminalManager(scope);
		this.assertGrant(grant);
		const expectedResumeSessionId = task.summary?.resumeSessionId;
		const expectedAgentId = task.summary?.agentId;
		const assertCurrent = () => {
			this.assertGrant(grant);
			const summary = manager.store.getSummary(request.taskId);
			const process = manager.getTaskSessionProcessIdentity(request.taskId);
			if (
				!summary ||
				summary.taskCreatedAt !== request.taskCreatedAt ||
				!this.matchesLaunch(grant, project, task.card, summary, request.sessionInstanceId, request.launchId) ||
				!summary.resumeSessionId ||
				summary.resumeSessionId !== expectedResumeSessionId ||
				!summary.agentId ||
				summary.agentId !== expectedAgentId ||
				process?.sessionInstanceId !== request.sessionInstanceId ||
				process.agentId !== summary.agentId
			)
				throw new Error("stale_session");
			// Native live changes are idle-only. A working turn or interaction wait is busy,
			// never a claim that the saved launch settings are the effective values.
			if (summary.state !== "awaiting_review" || summary.reviewReason !== "hook" || !canSendMobileTaskInput(summary))
				throw new Error("live_busy");
		};
		if (!task.summary?.agentId || (task.summary.agentId === "pi" && !task.summary.resumeSessionId))
			throw new Error("stale_session");
		return {
			agentId: task.summary.agentId,
			target: {
				projectId: project.projectId,
				projectPath: scope.projectPath,
				taskId: request.taskId,
				sessionInstanceId: request.sessionInstanceId,
				// Non-Pi providers are unsupported; this target is never dispatched for them.
				resumeSessionId: task.summary.resumeSessionId ?? "",
				agentId: task.summary.agentId,
			},
			assertCurrent,
		};
	}

	private async liveSettings(
		grant: MobileGrant,
		request: Extract<MobileRequest, { kind: "liveSettings" }>,
	): Promise<MobileResponse> {
		return await this.withProject(grant, request, async (project, scope) => {
			const response = (
				status: "ready" | "busy" | "unsupported" | "unknown",
				current?: LiveSettingsValue,
				catalog?: MobileLaunchCatalog,
			): MobileResponse => ({
				kind: "liveSettings",
				projectId: request.projectId,
				projectToken: request.projectToken,
				taskId: request.taskId,
				taskCreatedAt: request.taskCreatedAt,
				sessionInstanceId: request.sessionInstanceId,
				launchId: request.launchId,
				status,
				...(status === "ready" && current && catalog ? { current, catalog } : {}),
			});
			const active = await this.liveTarget(grant, project, scope, request);
			if (active.agentId !== "pi" || !this.deps.liveSettings) return response("unsupported");
			try {
				active.assertCurrent();
			} catch (error) {
				if (error instanceof Error && error.message === "live_busy") return response("busy");
				throw error;
			}
			let read: Awaited<ReturnType<LiveSettingsControl>>;
			try {
				read = await this.deps.liveSettings(active.target, undefined, active.assertCurrent);
			} catch {
				this.assertGrant(grant);
				return response("unknown");
			}
			this.assertGrant(grant);
			try {
				active.assertCurrent();
			} catch (error) {
				if (error instanceof Error && error.message === "live_busy") return response("busy");
				throw error;
			}
			if (read.status !== "ready") return response(read.status === "rejected" ? "unknown" : read.status);
			if (!read.current || !this.deps.mobileLaunchCatalog) return response("unknown");
			let catalog: MobileLaunchCatalog | null;
			try {
				catalog = await readFreshLiveCatalog(this.deps.mobileLaunchCatalog, scope);
			} catch {
				this.assertGrant(grant);
				return response("unknown");
			}
			this.assertGrant(grant);
			// Discovery is asynchronous: never publish settings for a replaced card or provider session.
			await this.liveTarget(grant, project, scope, request);
			try {
				active.assertCurrent();
			} catch (error) {
				if (error instanceof Error && error.message === "live_busy") return response("busy");
				throw error;
			}
			if (
				!catalog ||
				!mobileLaunchCatalogSchema.safeParse(catalog).success ||
				!authorizedLiveValue(read.current, catalog, active.agentId)
			)
				return response("unknown");
			return response("ready", read.current, catalog);
		});
	}

	private async changeLiveSettings(
		grant: MobileGrant,
		request: Extract<MobileRequest, { kind: "changeLiveSettings" }>,
	): Promise<MobileResponse> {
		return await this.mutate(grant, request, async (project, scope, attempt) => {
			const fail = (outcomeCode: MobileOperation["outcomeCode"]): MobileOperation => ({
				operationId: request.operationId,
				status: "failed",
				outcomeCode,
			});
			let active: Awaited<ReturnType<typeof this.liveTarget>>;
			try {
				active = await this.liveTarget(grant, project, scope, request);
			} catch (error) {
				this.assertGrant(grant);
				if (error instanceof Error && error.message === "project_changed") throw error;
				return fail("invalid_transition");
			}
			if (active.agentId !== "pi" || !this.deps.liveSettings || !this.deps.mobileLaunchCatalog)
				return fail("invalid_transition");
			let catalog: MobileLaunchCatalog | null;
			try {
				catalog = await readFreshLiveCatalog(this.deps.mobileLaunchCatalog, scope);
			} catch {
				this.assertGrant(grant);
				return unknownOperation(request.operationId);
			}
			this.assertGrant(grant);
			if (!catalog || !mobileLaunchCatalogSchema.safeParse(catalog).success)
				return unknownOperation(request.operationId);
			if (
				!authorizedLiveValue(request.expected, catalog, active.agentId) ||
				!authorizedLiveValue(request.choice, catalog, active.agentId)
			)
				return fail("invalid_transition");
			// Recheck project, card, process and provider UUID after discovery, before any native effect.
			const initial = active;
			active = await this.liveTarget(grant, project, scope, request);
			try {
				initial.assertCurrent();
				active.assertCurrent();
			} catch (error) {
				return fail(error instanceof Error && error.message === "live_busy" ? "busy" : "invalid_transition");
			}
			const assertDispatch = () => {
				initial.assertCurrent();
				active.assertCurrent();
			};
			// The phone's expected value is not authority. Confirm it against this exact
			// live provider before the write; the native bridge must still compare-and-set
			// immediately before its own dispatch to close the read/write race.
			const observed = await this.deps.liveSettings(active.target, undefined, assertDispatch);
			if (observed.status === "busy") return fail("busy");
			if (observed.status === "rejected" || observed.status === "unsupported") return fail("invalid_transition");
			if (
				observed.status !== "ready" ||
				!observed.current ||
				!authorizedLiveValue(observed.current, catalog, active.agentId)
			)
				return unknownOperation(request.operationId);
			if (!sameLiveSettings(observed.current, request.expected)) return fail("invalid_transition");
			// Recheck after the preflight await; never retarget a changed provider UUID.
			active = await this.liveTarget(grant, project, scope, request);
			try {
				assertDispatch();
			} catch (error) {
				return fail(error instanceof Error && error.message === "live_busy" ? "busy" : "invalid_transition");
			}
			attempt(); // No durable provider receipt: a lost or partial acknowledgement is never replayed.
			const result = await this.deps.liveSettings(
				active.target,
				{ expected: request.expected, choice: request.choice },
				assertDispatch,
			);
			// The response may arrive after a native replacement, resume switch, or grant loss.
			// Never report completion for a different conversation owner.
			try {
				initial.assertCurrent();
				active.assertCurrent();
			} catch {
				return unknownOperation(request.operationId);
			}
			if (
				result.status === "ready" &&
				result.current &&
				authorizedLiveValue(result.current, catalog, active.agentId) &&
				sameLiveSettings(result.current, request.choice)
			)
				return { operationId: request.operationId, status: "completed", outcomeCode: "completed" };
			if (result.status === "rejected") return fail("invalid_transition");
			if (result.status === "busy") return fail("busy");
			return unknownOperation(request.operationId);
		});
	}

	private async trashList(
		grant: MobileGrant,
		request: Extract<MobileRequest, { kind: "trashList" }>,
	): Promise<MobileResponse> {
		return await this.withProject(grant, request, async (project) => {
			const state = await this.readAvailable(project);
			this.assertGrant(grant);
			return fitMobileTaskIdentityBudget<Extract<MobileResponse, { kind: "trashList" }>>({
				kind: "trashList",
				projectId: project.projectId,
				projectToken: request.projectToken,
				revision: state.revision,
				tasks: (state.board.columns.find((column) => column.id === "trash")?.cards ?? []).map((card) => ({
					taskId: card.id,
					taskCreatedAt: card.createdAt,
					title: card.title?.trim().slice(0, 200) || "Untitled task",
					...projectMobileTaskIdentity(card, state.repoPath),
				})),
			});
		});
	}

	private async conversation(
		grant: MobileGrant,
		request: Extract<MobileRequest, { kind: "conversation" }>,
	): Promise<MobileResponse> {
		return await this.withProject(grant, request, async (project) => {
			const state = await this.readAvailable(project);
			this.assertGrant(grant);
			const task = getCurrentTask(state, request.taskId, request.taskCreatedAt);
			if (!task) return { kind: "error", code: "task_changed" };
			const generation = conversationGeneration({
				grantId: grant.id,
				projectId: project.projectId,
				projectPath: project.repoPath,
				taskId: task.card.id,
				taskCreatedAt: task.card.createdAt,
				agentId: task.summary?.agentId ?? null,
				providerSessionId: task.summary?.resumeSessionId ?? null,
				sessionInstanceId: task.summary?.sessionInstanceId ?? null,
				pid: task.summary?.pid ?? null,
			});
			let read: ConversationReadResult | null = null;
			if (task.summary?.resumeSessionId && this.deps.conversationReads) {
				const cached = this.conversationReads.get(grant.id);
				if (
					cached?.generation === generation &&
					(cached.pending || (!request.refresh && cached.until > Date.now()))
				) {
					read = await cached.read;
				} else {
					const next: CachedConversationRead = {
						generation,
						read: Promise.resolve(null),
						until: Date.now() + CONVERSATION_CACHE_MS,
						pending: true,
					};
					const pending = this.deps.conversationReads
						.readRecent({ projectId: project.projectId, taskId: task.card.id, maxMessages: 24 })
						.catch(() => null)
						.then((result) => {
							next.pending = false;
							return result;
						});
					next.read = pending;
					this.conversationReads.set(grant.id, next);
					read = await pending;
				}
			}
			this.assertGrant(grant);
			// A read can outlive replacement or removal. Recheck both card incarnation and
			// provider/launch identity before publishing ANY history or fallback text.
			const latest = await this.readAvailable(project);
			this.assertGrant(grant);
			const latestProject = await this.deps.loadProject(project.projectId);
			this.assertGrant(grant);
			if (!latestProject || latestProject.repoPath !== project.repoPath)
				return { kind: "error", code: "project_changed" };
			const current = getCurrentTask(latest, request.taskId, request.taskCreatedAt);
			if (!current) return { kind: "error", code: "task_changed" };
			if (
				generation !==
				conversationGeneration({
					grantId: grant.id,
					projectId: project.projectId,
					projectPath: project.repoPath,
					taskId: current.card.id,
					taskCreatedAt: current.card.createdAt,
					agentId: current.summary?.agentId ?? null,
					providerSessionId: current.summary?.resumeSessionId ?? null,
					sessionInstanceId: current.summary?.sessionInstanceId ?? null,
					pid: current.summary?.pid ?? null,
				})
			)
				return { kind: "error", code: "stale_session" };
			return projectMobileConversation({
				projectId: project.projectId,
				projectToken: request.projectToken,
				taskId: request.taskId,
				taskCreatedAt: request.taskCreatedAt,
				generation,
				liveness:
					current.summary?.sessionInstanceId && current.summary.pid != null
						? "current_launch_persisted"
						: "historical",
				prompt: current.card.prompt,
				savedReply: current.summary?.completedResponses.at(-1)?.text ?? null,
				read,
			});
		});
	}

	private async create(
		grant: MobileGrant,
		request: Extract<MobileRequest, { kind: "create" }>,
	): Promise<MobileResponse> {
		return await this.mutate(grant, request, async (project, scope, attempt) => {
			const state = await this.readAvailable(project);
			this.assertGrant(grant);
			if (state.revision !== request.expectedRevision)
				return { operationId: request.operationId, status: "failed", outcomeCode: "revision_conflict" };
			const baseRef = mobileWorkspaceBaseRef(state);
			if (
				request.workspace &&
				(request.workspace.baseRef !== baseRef || (request.workspace.useWorktree && baseRef === null))
			)
				return { operationId: request.operationId, status: "failed", outcomeCode: "invalid_transition" };
			// Explicit launch preferences must be resolved against the current trusted catalog
			// before the board command is attempted. A stale/fabricated option cannot reach an agent.
			let launchOptions = {};
			if (request.launch) {
				const customChoice = Boolean(
					request.launch.model ||
						request.launch.thinking ||
						("provider" in request.launch && request.launch.provider),
				);
				const source = this.deps.mobileLaunchCatalog;
				// Agent-only selection inherits native defaults. Custom choices must match
				// the latest desktop-cached catalog; Create never triggers discovery.
				let catalog = null;
				if (customChoice && source) {
					try {
						catalog = await readMobileLaunchCatalog(source, scope, request.launch.agentId, false);
					} catch {
						this.assertGrant(grant);
						return { operationId: request.operationId, status: "failed", outcomeCode: "invalid_transition" };
					}
					this.assertGrant(grant);
				}
				try {
					launchOptions = resolveMobileLaunchChoice(request.launch, catalog);
				} catch {
					return { operationId: request.operationId, status: "failed", outcomeCode: "invalid_transition" };
				}
			}
			// The durable receipt fingerprints the schema-parsed command, including field order.
			// Use that same shape for reconciliation after an interrupted acknowledgement.
			const command = runtimeProjectBoardCommandSchema.parse({
				kind: "create_task",
				...launchOptions,
				columnId: "review",
				taskId: request.taskId,
				title: request.title,
				prompt: request.prompt,
				// The selected base is the same authoritative ref the phone observed;
				// legacy requests still deliberately save in the shared checkout.
				baseRef: baseRef ?? "",
				useWorktree: request.workspace?.useWorktree ?? false,
				createdAt: request.taskCreatedAt,
			});
			const commandId = boardOperationId(grant, request.operationId);
			attempt(async () => {
				const receipt = await this.deps.findBoardReceipt(scope, commandId, command);
				return receipt
					? {
							operationId: request.operationId,
							status: receipt.acceptedChange ? "completed" : "failed",
							outcomeCode: receipt.acceptedChange ? "completed" : "invalid_transition",
						}
					: null;
			});
			const result = await this.deps.boardCommands.execute(scope, {
				commandId,
				expectedRevision: request.expectedRevision,
				command,
			});
			return {
				operationId: request.operationId,
				status: result.acceptedChange || result.replayed ? "completed" : "failed",
				outcomeCode: result.acceptedChange || result.replayed ? "completed" : "invalid_transition",
			};
		});
	}

	private async start(
		grant: MobileGrant,
		request: Extract<MobileRequest, { kind: "start" }>,
	): Promise<MobileResponse> {
		return await this.mutate(grant, request, async (project, scope, attempt) => {
			const state = await this.readAvailable(project);
			this.assertGrant(grant);
			const task = getCurrentTask(state, request.taskId, request.taskCreatedAt);
			if (!task) return { operationId: request.operationId, status: "failed", outcomeCode: "stale_task" };
			if (state.revision !== request.expectedRevision)
				return { operationId: request.operationId, status: "failed", outcomeCode: "revision_conflict" };
			if (task.columnId !== "review" || hasTaskSessionEvidence(task.summary) || task.summary?.pid != null)
				return { operationId: request.operationId, status: "failed", outcomeCode: "invalid_transition" };
			const operationId = lifecycleOperationId(grant, request.operationId);
			attempt(async () => {
				const receipt = await this.deps.lifecycle.getOperation?.(scope, operationId);
				return receipt ? mobileOperation(request.operationId, receipt) : null;
			});
			return mobileOperation(
				request.operationId,
				await this.deps.lifecycle.execute(scope, {
					kind: "start",
					operationId,
					taskId: task.card.id,
					taskCreatedAt: task.card.createdAt,
					expectedRevision: state.revision,
					requireExactRevision: true,
				}),
			);
		});
	}

	private async trash(
		grant: MobileGrant,
		request: Extract<MobileRequest, { kind: "trash" }>,
	): Promise<MobileResponse> {
		return await this.mutate(grant, request, async (project, scope, attempt) => {
			const state = await this.readAvailable(project);
			this.assertGrant(grant);
			const task = getCurrentTask(state, request.taskId, request.taskCreatedAt);
			if (!task) return { operationId: request.operationId, status: "failed", outcomeCode: "stale_task" };
			if (state.revision !== request.expectedRevision)
				return { operationId: request.operationId, status: "failed", outcomeCode: "revision_conflict" };
			if (task.columnId !== request.sourceColumnId)
				return { operationId: request.operationId, status: "failed", outcomeCode: "invalid_transition" };
			const live = task.summary?.pid != null;
			if (live) {
				if (
					request.sessionInstanceId === null ||
					request.launchId === null ||
					!this.matchesLaunch(grant, project, task.card, task.summary, request.sessionInstanceId, request.launchId)
				)
					return { operationId: request.operationId, status: "failed", outcomeCode: "invalid_transition" };
			} else if (
				request.launchId !== null ||
				request.sessionInstanceId !== (task.summary?.sessionInstanceId ?? null)
			) {
				// Stopped tasks may retain a provider session identity, but have no live launch ID.
				return { operationId: request.operationId, status: "failed", outcomeCode: "invalid_transition" };
			}
			const manager = await this.deps.getTerminalManager(scope);
			this.assertGrant(grant);
			const liveSession = manager.getTaskSessionProcessIdentity(task.card.id)?.sessionInstanceId ?? null;
			if (liveSession !== (live ? request.sessionInstanceId : null))
				return { operationId: request.operationId, status: "failed", outcomeCode: "invalid_transition" };
			const operationId = lifecycleOperationId(grant, request.operationId);
			attempt(async () => {
				const receipt = await this.deps.lifecycle.getOperation?.(scope, operationId);
				return receipt ? mobileOperation(request.operationId, receipt) : null;
			});
			return mobileOperation(
				request.operationId,
				await this.deps.lifecycle.execute(scope, {
					kind: "trash",
					operationId,
					taskId: task.card.id,
					taskCreatedAt: task.card.createdAt,
					expectedRevision: state.revision,
					sourceColumnId: request.sourceColumnId,
				}),
			);
		});
	}

	private async restore(
		grant: MobileGrant,
		request: Extract<MobileRequest, { kind: "restore" }>,
	): Promise<MobileResponse> {
		return await this.mutate(grant, request, async (project, scope, attempt) => {
			const state = await this.readAvailable(project);
			this.assertGrant(grant);
			const card = state.board.columns
				.find((column) => column.id === "trash")
				?.cards.find((card) => card.id === request.taskId && card.createdAt === request.taskCreatedAt);
			if (!card) return { operationId: request.operationId, status: "failed", outcomeCode: "stale_task" };
			if (state.revision !== request.expectedRevision)
				return { operationId: request.operationId, status: "failed", outcomeCode: "revision_conflict" };
			const operationId = lifecycleOperationId(grant, request.operationId);
			attempt(async () => {
				const receipt = await this.deps.lifecycle.getOperation?.(scope, operationId);
				return receipt ? mobileOperation(request.operationId, receipt) : null;
			});
			return mobileOperation(
				request.operationId,
				await this.deps.lifecycle.execute(scope, {
					kind: "restore",
					operationId,
					taskId: card.id,
					taskCreatedAt: card.createdAt,
					expectedRevision: state.revision,
				}),
			);
		});
	}

	private async stop(grant: MobileGrant, request: Extract<MobileRequest, { kind: "stop" }>): Promise<MobileResponse> {
		return await this.mutate(grant, request, async (project, scope, attempt) => {
			const state = await this.readAvailable(project);
			this.assertGrant(grant);
			const task = getCurrentTask(state, request.taskId, request.taskCreatedAt);
			if (!task) return { operationId: request.operationId, status: "failed", outcomeCode: "stale_task" };
			if (!this.matchesLaunch(grant, project, task.card, task.summary, request.sessionInstanceId, request.launchId))
				return { operationId: request.operationId, status: "failed", outcomeCode: "invalid_transition" };
			const manager = await this.deps.getTerminalManager(scope);
			this.assertGrant(grant);
			if (manager.getTaskSessionProcessIdentity(task.card.id)?.sessionInstanceId !== request.sessionInstanceId)
				return { operationId: request.operationId, status: "failed", outcomeCode: "invalid_transition" };
			const operationId = lifecycleOperationId(grant, request.operationId);
			attempt(async () => {
				const receipt = await this.deps.lifecycle.getOperation?.(scope, operationId);
				return receipt ? mobileOperation(request.operationId, receipt) : null;
			});
			const result = await this.deps.lifecycle.execute(scope, {
				kind: "stop",
				operationId,
				taskId: task.card.id,
				taskCreatedAt: task.card.createdAt,
				expectedRevision: state.revision,
				sessionInstanceId: request.sessionInstanceId,
			});
			this.discardOutput(
				`${grant.id}:${project.projectId}:${task.card.id}:${task.card.createdAt}:${request.sessionInstanceId}`,
			);
			return mobileOperation(request.operationId, result);
		});
	}

	private async input(
		grant: MobileGrant,
		request: Extract<MobileRequest, { kind: "input" }>,
	): Promise<MobileResponse> {
		return await this.mutate(grant, request, async (project, scope, attempt) => {
			const state = await this.readAvailable(project);
			this.assertGrant(grant);
			const task = getCurrentTask(state, request.taskId, request.taskCreatedAt);
			if (!task) return { operationId: request.operationId, status: "failed", outcomeCode: "stale_task" };
			if (!this.matchesLaunch(grant, project, task.card, task.summary, request.sessionInstanceId, request.launchId))
				return { operationId: request.operationId, status: "failed", outcomeCode: "invalid_transition" };
			// "write" uses raw terminal text in older runtimes. Require the
			// multiline marker before any LF can reach the guarded paste path.
			if (request.text.includes("\n") && (request.intent !== "submit" || request.multiline !== true))
				return { operationId: request.operationId, status: "failed", outcomeCode: "invalid_transition" };
			const manager = await this.deps.getTerminalManager(scope);
			this.assertGrant(grant);
			if (manager.getTaskSessionProcessIdentity(task.card.id)?.sessionInstanceId !== request.sessionInstanceId)
				return { operationId: request.operationId, status: "failed", outcomeCode: "invalid_transition" };
			// The snapshot can lag provider hooks. Use the live session store before
			// admission and again at the synchronous native-write boundary below.
			const canReplyToCurrentLaunch = () => {
				const current = manager.store.getSummary(task.card.id);
				return (
					canSendMobileTaskInput(current) &&
					current?.taskCreatedAt === task.card.createdAt &&
					current.sessionInstanceId === request.sessionInstanceId &&
					manager.getTaskSessionProcessIdentity(task.card.id)?.sessionInstanceId === request.sessionInstanceId
				);
			};
			if (!canReplyToCurrentLaunch())
				return { operationId: request.operationId, status: "failed", outcomeCode: "invalid_transition" };
			attempt(); // Input has no durable receipt; a thrown writer may already have delivered bytes.
			const result = await this.deps.sendInput(
				scope,
				{
					taskId: task.card.id,
					text: request.text,
					appendNewline: request.intent === "submit",
					intent: request.intent,
					sessionInstanceId: request.sessionInstanceId,
				},
				() => {
					this.assertGrant(grant);
					if (!canReplyToCurrentLaunch()) throw new Error("The agent is no longer ready for this reply.");
				},
			);
			return result.ok
				? { operationId: request.operationId, status: "completed", outcomeCode: "completed" }
				: unknownOperation(request.operationId);
		});
	}

	private async operation(
		grant: MobileGrant,
		request: Extract<MobileRequest, { kind: "operation" }>,
	): Promise<MobileResponse> {
		await this.resolveProject(grant, request);
		const stored = this.assertGrant(grant).operations.get(operationKey(request.projectId, request.operationId));
		return {
			kind: "operation",
			projectId: request.projectId,
			projectToken: request.projectToken,
			operation: stored?.operation ?? { operationId: request.operationId, status: "unknown", outcomeCode: null },
		};
	}

	private async outputPoll(
		grant: MobileGrant,
		request: Extract<MobileRequest, { kind: "output" }>,
	): Promise<MobileResponse> {
		return await this.withProject(grant, request, async (project, scope) => {
			const state = await this.readAvailable(project);
			const task = getCurrentTask(state, request.taskId, request.taskCreatedAt);
			const taskKey = `${grant.id}:${project.projectId}:${request.taskId}:${request.taskCreatedAt}`;
			const previousKey = this.outputByTask.get(taskKey);
			if (
				!task ||
				!this.matchesLaunch(grant, project, task.card, task.summary, request.sessionInstanceId, request.launchId)
			) {
				// A stale poll cannot dispose a newer launch's subscription.
				if (previousKey && (!task || !previousKey.endsWith(`:${task.summary?.sessionInstanceId}`)))
					this.discardOutput(previousKey);
				return this.unavailableOutput(request);
			}
			const key = `${taskKey}:${request.sessionInstanceId}`;
			if (previousKey && previousKey !== key) this.discardOutput(previousKey);
			let output = this.output.get(key);
			if (!output) {
				const manager = await this.deps.getTerminalManager(scope);
				this.assertGrant(grant);
				if (manager.getTaskSessionProcessIdentity(task.card.id)?.sessionInstanceId !== request.sessionInstanceId)
					return this.unavailableOutput(request);
				output = {
					dispose: null,
					idleTimer: null,
					projectId: project.projectId,
					taskId: task.card.id,
					taskCreatedAt: task.card.createdAt,
					sessionInstanceId: request.sessionInstanceId,
					launchId: request.launchId,
					sequence: 0,
					chunks: [],
					bytes: 0,
				};
				// Output is one selected task per grant, not a background transcript collector.
				for (const entry of this.output.keys()) {
					if (entry.startsWith(`${grant.id}:`)) this.discardOutput(entry);
				}
				const retained = output;
				retained.dispose = manager.attach(task.card.id, {
					onOutput: (chunk) => {
						const text = safeOutput(chunk.toString("utf8"));
						if (!text) return;
						retained.sequence++;
						const tail = outputTail(text, 4096);
						retained.chunks.push(tail);
						retained.bytes += Buffer.byteLength(tail, "utf8");
						while (retained.chunks.length > OUTPUT_MAX_CHUNKS || retained.bytes > OUTPUT_MAX_BYTES) {
							const removed = retained.chunks.shift();
							if (!removed) break;
							retained.bytes -= Buffer.byteLength(removed, "utf8");
						}
					},
				});
				try {
					this.assertGrant(grant);
				} catch (error) {
					retained.dispose?.();
					throw error;
				}
				this.output.set(key, output);
				this.outputByTask.set(taskKey, key);
			}
			// TerminalOutputCursor is not a transcript. A caller only receives a bounded
			// replacement tail; any cursor mismatch is an explicit resync, never replay.
			if (output.idleTimer) clearTimeout(output.idleTimer);
			output.idleTimer = setTimeout(() => this.discardOutput(key), OUTPUT_IDLE_MS).unref();
			const expectedCursor = cursorFor(output);
			const reset = request.cursor !== expectedCursor;
			return {
				kind: "output",
				projectId: request.projectId,
				projectToken: request.projectToken,
				taskId: request.taskId,
				taskCreatedAt: request.taskCreatedAt,
				sessionInstanceId: request.sessionInstanceId,
				launchId: request.launchId,
				status: reset ? "reset" : "ok",
				cursor: expectedCursor,
				chunks: reset ? output.chunks : [],
				hasMore: false,
			};
		});
	}

	private discardOutput(key: string): void {
		const current = this.output.get(key);
		if (!current) return;
		if (current.idleTimer) clearTimeout(current.idleTimer);
		current.dispose?.();
		this.output.delete(key);
		const taskKey = key.slice(0, -current.sessionInstanceId.length - 1);
		if (this.outputByTask.get(taskKey) === key) this.outputByTask.delete(taskKey);
	}

	private unavailableOutput(request: Extract<MobileRequest, { kind: "output" }>): MobileResponse {
		return {
			kind: "output",
			projectId: request.projectId,
			projectToken: request.projectToken,
			taskId: request.taskId,
			taskCreatedAt: request.taskCreatedAt,
			sessionInstanceId: request.sessionInstanceId,
			launchId: request.launchId,
			status: "unavailable",
			cursor: null,
			chunks: [],
			hasMore: false,
		};
	}

	private async mutate(
		grant: MobileGrant,
		request: Extract<MobileRequest, { operationId: string; projectId: string; projectToken: string }>,
		work: (
			project: Project,
			scope: RuntimeTrpcProjectScope,
			attempt: (reconcile?: () => Promise<MobileOperation | null>) => void,
		) => Promise<MobileOperation>,
	): Promise<MobileResponse> {
		const key = operationKey(request.projectId, request.operationId);
		const fingerprint = digest([request]);
		const prior = this.assertGrant(grant).operations.get(key);
		if (prior) {
			if (prior.fingerprint !== fingerprint) return { kind: "error", code: "operation_conflict" };
			return {
				kind: "mutation",
				projectId: request.projectId,
				projectToken: request.projectToken,
				operation: prior.operation,
			};
		}
		// Insert the pending receipt before the first await. A concurrent duplicate observes
		// it as pending instead of starting another board/lifecycle/input operation.
		const stored: StoredOperation = {
			fingerprint,
			projectId: request.projectId,
			operation: { operationId: request.operationId, status: "pending", outcomeCode: null },
		};
		this.assertGrant(grant).operations.set(key, stored);
		let attempted = false;
		let reconcile: (() => Promise<MobileOperation | null>) | undefined;
		try {
			stored.operation = await this.withProject(grant, request, (project, scope) =>
				work(project, scope, (receipt) => {
					this.assertGrant(grant);
					attempted = true;
					reconcile = receipt;
				}),
			);
		} catch {
			// Absence of a receipt is not proof that an attempted effect did not commit.
			stored.operation = unknownOperation(request.operationId);
			if (attempted && reconcile) {
				try {
					stored.operation = (await reconcile()) ?? stored.operation;
				} catch {
					// An unavailable receipt reader leaves the effect indeterminate.
				}
			}
		}
		if (
			(request.kind === "stop" || request.kind === "trash") &&
			request.sessionInstanceId &&
			(stored.operation.status === "completed" || stored.operation.status === "completed_with_warning")
		) {
			this.discardOutput(
				`${grant.id}:${request.projectId}:${request.taskId}:${request.taskCreatedAt}:${request.sessionInstanceId}`,
			);
		}
		this.assertGrant(grant);
		return {
			kind: "mutation",
			projectId: request.projectId,
			projectToken: request.projectToken,
			operation: stored.operation,
		};
	}

	private async withProject<T>(
		grant: MobileGrant,
		request: { projectId: string; projectToken: string },
		work: (project: Project, scope: RuntimeTrpcProjectScope) => Promise<T>,
	): Promise<T> {
		const project = await this.resolveProject(grant, request);
		const scope = { projectId: project.projectId, projectPath: project.repoPath };
		const result = await this.deps.runProjectOperation(scope, async () => {
			this.assertGrant(grant);
			const current = await this.deps.loadProject(project.projectId);
			this.assertGrant(grant);
			if (!current || current.repoPath !== project.repoPath) throw new Error("project_changed");
			return await work(current, scope);
		});
		this.assertGrant(grant);
		return result;
	}

	private async resolveProject(grant: MobileGrant, request: { projectId: string; projectToken: string }) {
		this.assertGrant(grant);
		const project = await this.deps.loadProject(request.projectId);
		this.assertGrant(grant);
		if (!project) throw new Error("project_unavailable");
		if (opaqueProjectToken(grant, project) !== request.projectToken) throw new Error("project_changed");
		const state = await this.deps.loadState(project.projectId);
		this.assertGrant(grant);
		if (state.availability?.status !== "available" || state.repoPath !== project.repoPath)
			throw new Error("project_unavailable");
		return project;
	}

	private async readAvailable(project: Project): Promise<RuntimeProjectStateResponse> {
		const state = await this.deps.loadState(project.projectId);
		if (state.availability?.status !== "available" || state.repoPath !== project.repoPath)
			throw new Error("project_unavailable");
		return state;
	}

	private matchesLaunch(
		grant: MobileGrant,
		project: Project,
		card: { id: string; createdAt: number },
		summary: { sessionInstanceId?: string | null; pid?: number | null } | undefined,
		sessionInstanceId: string,
		launchId: string,
	): boolean {
		return (
			summary?.pid != null &&
			summary.sessionInstanceId === sessionInstanceId &&
			opaqueLaunchId(grant, project, card.id, card.createdAt, sessionInstanceId) === launchId
		);
	}

	private assertOpen(): void {
		if (this.closed || this.deps.isClosing()) throw new Error("not_paired");
	}

	private assertGrant(grant: MobileGrant): GrantState {
		this.assertOpen();
		grant.assertAdmission?.();
		const state = this.grants.get(grant.id);
		if (!state?.active) throw new Error("not_paired");
		return state;
	}

	private errorCode(error: unknown): Extract<MobileResponse, { kind: "error" }>["code"] {
		const message = error instanceof Error ? error.message : "";
		if (message.includes("project_changed")) return "project_changed";
		if (message.includes("project_unavailable")) return "project_unavailable";
		if (message.includes("not_paired")) return "not_paired";
		return "unavailable";
	}
}
