import { isAbsolute } from "node:path";
import type { RuntimeBoardCard, RuntimeBoardData, RuntimeProjectMetadata } from "../core";
import { areFileSystemPathsEqual } from "../core/path-comparison.js";
import {
	buildProjectMetadataSnapshot,
	collectTrackedTasks,
	createProjectEntry,
	type LoadedTaskWorktreeMetadata,
	type ProjectMetadataEntry,
} from "./project-metadata-loaders";
import type { BoardTrackedTaskWorktree } from "./project-metadata-paths";
import { ProjectMetadataPoller, type ProjectMetadataPollerDiagnosticSnapshot } from "./project-metadata-poller";
import {
	type CreateProjectMetadataRefresherDependencies,
	ProjectMetadataRefresher,
	type ProjectMetadataRefresherDiagnosticSnapshot,
} from "./project-metadata-refresher";
import {
	type ProjectMetadataRemoteFetchDiagnosticSnapshot,
	ProjectMetadataRemoteFetchPolicy,
	type ProjectMetadataRemoteFetchResult,
} from "./project-metadata-remote-fetch";
import type { TaskMetadataCommitOptions } from "./project-metadata-task-cache";
import {
	connectProjectMetadataClient,
	disconnectProjectMetadataClient,
	getActiveProjectMetadataClientCount,
	isProjectMetadataVisible,
	type ProjectMetadataVisibilityChange,
	setProjectMetadataClientVisibility,
} from "./project-metadata-visibility";

export interface CreateProjectMetadataControllerDependencies {
	projectId: string;
	projectPath: string;
	limitMetadataProbe: <T>(probe: () => Promise<T>) => Promise<T>;
	limitTaskProbe: <T>(probe: () => Promise<T>) => Promise<T>;
	limitRemoteFetch: <T>(fetch: () => Promise<T>) => Promise<T>;
	onMetadataUpdated: (projectId: string, metadata: RuntimeProjectMetadata) => void;
	onTaskMetadataObserved?: CreateProjectMetadataRefresherDependencies["onTaskMetadataObserved"];
	onRemoteFetchCompleted?: (projectId: string, result: ProjectMetadataRemoteFetchResult) => void;
	getProjectDefaultBaseRef?: CreateProjectMetadataRefresherDependencies["getProjectDefaultBaseRef"];
}

export interface ProjectMetadataControllerDiagnosticSnapshot {
	projectId: string;
	connectedClientCount: number;
	documentVisible: boolean;
	focusedTaskId: string | null;
	trackedTaskCount: number;
	cachedTaskCount: number;
	poller: ProjectMetadataPollerDiagnosticSnapshot;
	refresher: ProjectMetadataRefresherDiagnosticSnapshot;
	remoteFetch: ProjectMetadataRemoteFetchDiagnosticSnapshot;
}

interface TaskMetadataFreshness {
	version: number;
	groupedSample: number;
	baselineBranch: string | null;
}

export class ProjectMetadataController {
	private readonly projectId: string;
	private readonly entry: ProjectMetadataEntry;
	private readonly taskMetadataFreshness = new Map<string, TaskMetadataFreshness>();
	private nextTaskMetadataFreshness = 1;
	private readonly refresher: ProjectMetadataRefresher;
	private readonly poller: ProjectMetadataPoller;
	private readonly remoteFetchPolicy: ProjectMetadataRemoteFetchPolicy;
	/**
	 * True once a full refresh has completed at least once, so the retained
	 * entry (home git + task worktree metadata) holds real data rather than
	 * the empty defaults a freshly constructed controller starts with.
	 */
	private hasCompletedInitialRefresh = false;
	/**
	 * Refresh requests that arrived while no client was connected (idle grace).
	 * They run no Git; the resume after reconnect honors them.
	 */
	private readonly idleRefreshRequests = { home: false, taskIds: new Set<string>() };

	constructor(deps: CreateProjectMetadataControllerDependencies) {
		this.projectId = deps.projectId;
		this.entry = createProjectEntry(deps.projectPath);
		this.refresher = new ProjectMetadataRefresher({
			projectId: deps.projectId,
			limitMetadataProbe: deps.limitMetadataProbe,
			limitTaskProbe: deps.limitTaskProbe,
			onMetadataUpdated: deps.onMetadataUpdated,
			onTaskMetadataObserved: deps.onTaskMetadataObserved,
			getProjectDefaultBaseRef: deps.getProjectDefaultBaseRef,
			getSnapshot: () => buildProjectMetadataSnapshot(this.entry),
			getProjectPath: () => this.entry.projectPath,
			getTrackedTasks: () => [...this.entry.trackedTasks.values()],
			getTrackedTask: (taskId) => this.getTrackedTask(taskId),
			getFocusedTaskId: () => this.entry.focusedTaskId,
			getHomeGit: () => this.entry.homeGit,
			getTaskMetadata: (taskId) => this.entry.taskMetadataByTaskId.get(taskId) ?? null,
			getTaskFreshness: (taskId) => this.taskMetadataFreshness.get(taskId)?.version ?? 0,
			commitHomeGit: (next) => {
				this.entry.homeGit = next;
			},
			commitTaskMetadata: (result, options) => this.commitTaskMetadata(result, options),
		});
		this.poller = new ProjectMetadataPoller({
			getPollState: () => ({
				pollIntervals: this.entry.pollIntervals,
				isDocumentVisible: this.isDocumentVisible(),
				hasFocusedTask: this.entry.focusedTaskId !== null,
			}),
			refreshHome: () => this.refresher.refreshHome(),
			refreshFocusedTask: () => this.refresher.refreshFocusedTask(),
			refreshBackgroundTasks: () => this.refresher.refreshBackgroundTasks(),
		});
		this.remoteFetchPolicy = new ProjectMetadataRemoteFetchPolicy({
			getProjectPath: () => this.entry.projectPath,
			limitRemoteFetch: deps.limitRemoteFetch,
			onFetchSucceeded: async () => {
				await this.refresher.refreshHome({ invalidate: true });
				void this.refresher.refreshFocusedTask();
			},
			onFetchCompleted: (result) => deps.onRemoteFetchCompleted?.(deps.projectId, result),
		});
	}

	getDiagnosticSnapshot(): ProjectMetadataControllerDiagnosticSnapshot {
		return {
			projectId: this.projectId,
			connectedClientCount: getActiveProjectMetadataClientCount(this.entry.documentVisibilityByClientId),
			documentVisible: this.isDocumentVisible(),
			focusedTaskId: this.entry.focusedTaskId,
			trackedTaskCount: this.entry.trackedTasks.size,
			cachedTaskCount: this.entry.taskMetadataByTaskId.size,
			poller: this.poller.getDiagnosticSnapshot(),
			refresher: this.refresher.getDiagnosticSnapshot(),
			remoteFetch: this.remoteFetchPolicy.getDiagnosticSnapshot(),
		};
	}

	/** Last-known desktop sample, not a live assertion. A preference or session path is not an assignment. */
	peekTaskUncommittedChanges(card: RuntimeBoardCard): true | undefined {
		const assignedPath = card.workingDirectory;
		if (!assignedPath || !isAbsolute(assignedPath) || assignedPath.includes("\0")) return undefined;
		if (this.getTrackedTask(card.id)?.taskCreatedAt !== card.createdAt) return undefined;
		const sample = this.entry.taskMetadataByTaskId.get(card.id)?.data;
		return sample?.exists && areFileSystemPathsEqual(sample.path, assignedPath) && (sample.changedFiles ?? 0) > 0
			? true
			: undefined;
	}

	async connect(input: {
		projectPath: string;
		board: RuntimeBoardData;
		clientId?: string | null;
		isDocumentVisible?: boolean;
	}): Promise<RuntimeProjectMetadata> {
		const wasIdle = !this.hasConnectedClients();
		// Defense in depth: the monitor only reuses this controller instance
		// when its tracked path/revision scope still matches the caller's, but
		// verify the retained entry still describes this exact path before
		// trusting it as a cache — a mismatch falls through to a full refresh.
		const resumesMatchingPath = areFileSystemPathsEqual(this.entry.projectPath, input.projectPath);
		this.updateTrackedState(input.projectPath, input.board);
		const visibilityChange = connectProjectMetadataClient(
			this.entry.documentVisibilityByClientId,
			input.clientId,
			input.isDocumentVisible,
		);
		this.poller.start();
		this.syncVisibilityPolicies(visibilityChange, { requestVisibleFetch: true });

		if (wasIdle && this.hasCompletedInitialRefresh && resumesMatchingPath) {
			// Resuming from the idle grace period: serve the retained cache
			// immediately through the existing metadata message path instead of
			// blocking this reconnect on fresh git probes, then refresh in the
			// background.
			this.refresher.broadcastCurrentSnapshot();
			void this.refreshAfterIdleResume();
			return this.refresher.snapshot;
		}

		this.idleRefreshRequests.home = false;
		this.idleRefreshRequests.taskIds.clear();
		const result = await this.refresher.refreshProject();
		this.hasCompletedInitialRefresh = true;
		return result;
	}

	async updateProjectState(input: { projectPath: string; board: RuntimeBoardData }): Promise<RuntimeProjectMetadata> {
		this.updateTrackedState(input.projectPath, input.board);
		if (!this.hasConnectedClients()) {
			return buildProjectMetadataSnapshot(this.entry);
		}
		return await this.refresher.refreshProject();
	}

	setFocusedTask(taskId: string | null): void {
		const nextFocusedTaskId = taskId && this.entry.trackedTasks.has(taskId) ? taskId : null;
		if (this.entry.focusedTaskId === nextFocusedTaskId) {
			return;
		}
		this.entry.focusedTaskId = nextFocusedTaskId;
		// While idle, record focus only; the resume refresh covers it.
		if (!this.hasConnectedClients()) return;
		this.poller.start();
		if (nextFocusedTaskId) {
			void this.refresher.refreshFocusedTask();
		}
	}

	setDocumentVisible(clientId: string | null | undefined, isDocumentVisible: boolean): void {
		const visibilityChange = setProjectMetadataClientVisibility(
			this.entry.documentVisibilityByClientId,
			clientId,
			isDocumentVisible,
		);
		if (!this.hasConnectedClients() || !visibilityChange.didEffectiveVisibilityChange) {
			return;
		}
		this.poller.start();
		this.syncVisibilityPolicies(visibilityChange, { refreshOnVisible: true, requestVisibleFetch: true });
	}

	requestTaskRefresh(taskId: string): void {
		if (!this.hasConnectedClients()) {
			this.idleRefreshRequests.taskIds.add(taskId);
			return;
		}
		void this.refresher.refreshTask(taskId, { invalidate: true });
	}

	requestHomeRefresh(): void {
		if (!this.hasConnectedClients()) {
			this.idleRefreshRequests.home = true;
			return;
		}
		void this.refresher.refreshHome();
	}

	disconnect(clientId?: string | null): boolean {
		const visibilityChange = disconnectProjectMetadataClient(this.entry.documentVisibilityByClientId, clientId);
		if (!this.hasConnectedClients()) {
			this.stopPolicies();
			return true;
		}
		if (visibilityChange.didEffectiveVisibilityChange) {
			this.poller.start();
			this.syncVisibilityPolicies(visibilityChange, { requestVisibleFetch: true });
		}
		return false;
	}

	dispose(): void {
		this.stopPolicies();
		this.remoteFetchPolicy.dispose();
		this.refresher.dispose();
	}

	async waitForIdle(): Promise<void> {
		await Promise.all([this.remoteFetchPolicy.waitForIdle(), this.refresher.waitForIdle()]);
	}

	/** Background refresh after an idle resume; the cached snapshot was already delivered once. */
	private async refreshAfterIdleResume(): Promise<void> {
		const taskIds = Array.from(this.idleRefreshRequests.taskIds);
		this.idleRefreshRequests.taskIds.clear();
		this.idleRefreshRequests.home = false;
		// Invalidated task refreshes first, then one full refresh that also covers home.
		await Promise.all(taskIds.map((taskId) => this.refresher.refreshTask(taskId, { invalidate: true })));
		await this.refresher.refreshProject();
	}

	private stopPolicies(): void {
		this.poller.stop();
		this.remoteFetchPolicy.stop();
	}

	private hasConnectedClients(): boolean {
		return getActiveProjectMetadataClientCount(this.entry.documentVisibilityByClientId) > 0;
	}

	private isDocumentVisible(): boolean {
		return isProjectMetadataVisible(this.entry.documentVisibilityByClientId);
	}

	private syncVisibilityPolicies(
		visibilityChange: ProjectMetadataVisibilityChange,
		options?: { refreshOnVisible?: boolean; requestVisibleFetch?: boolean },
	): void {
		if (visibilityChange.isVisible) {
			this.remoteFetchPolicy.start();
			if (options?.requestVisibleFetch) {
				this.remoteFetchPolicy.requestFetch();
			}
			if (options?.refreshOnVisible) {
				void this.refresher.refreshProject();
			}
		} else {
			this.remoteFetchPolicy.stop();
		}
	}

	private getTrackedTask(taskId: string): BoardTrackedTaskWorktree | null {
		return this.entry.trackedTasks.get(taskId) ?? null;
	}

	private commitTaskMetadata(
		{ taskId, metadata, probeSucceeded }: LoadedTaskWorktreeMetadata,
		{ expectedVersion, groupedSample }: TaskMetadataCommitOptions,
	) {
		const current = this.taskMetadataFreshness.get(taskId);
		if (!metadata || !current || current.version !== expectedVersion) return null;
		if (groupedSample !== null && groupedSample <= current.groupedSample) return null;

		// A grouped sample can supersede another group but not an in-flight targeted probe.
		// Replace the token even for identical data so pending writes can check this exact sample.
		const next = {
			version: groupedSample === null ? this.nextTaskMetadataFreshness++ : current.version,
			groupedSample: groupedSample ?? 0,
			baselineBranch: current.baselineBranch ?? (probeSucceeded ? metadata.lastKnownBranch : null),
		};
		this.taskMetadataFreshness.set(taskId, next);
		this.entry.taskMetadataByTaskId.set(taskId, metadata);
		return {
			baselineBranch: current.baselineBranch,
			isCurrent: () => this.taskMetadataFreshness.get(taskId) === next,
		};
	}

	private bumpTaskMetadataFreshness(task: BoardTrackedTaskWorktree): void {
		this.taskMetadataFreshness.set(task.taskId, {
			version: this.nextTaskMetadataFreshness++,
			groupedSample: 0,
			// Compare with the guarded board, not the most recent display sample. If the
			// board has no branch, the first successful probe establishes a baseline only.
			baselineBranch: task.branch || null,
		});
	}

	private updateTrackedState(projectPath: string, board: RuntimeBoardData): void {
		const previousTrackedTasks = this.entry.trackedTasks;
		this.entry.projectPath = projectPath;
		const tracked = new Map(collectTrackedTasks(board).map((task) => [task.taskId, task] as const));
		this.entry.trackedTasks = tracked;

		for (const taskId of previousTrackedTasks.keys()) {
			if (!tracked.has(taskId)) {
				this.entry.taskMetadataByTaskId.delete(taskId);
				this.taskMetadataFreshness.delete(taskId);
			}
		}
		for (const [taskId, task] of tracked) {
			const previous = previousTrackedTasks.get(taskId);
			if (!previous || previous.taskCreatedAt !== task.taskCreatedAt) {
				// Never reuse or accept an in-flight sample from a previous card with this ID.
				this.entry.taskMetadataByTaskId.delete(taskId);
				this.bumpTaskMetadataFreshness(task);
			} else if (
				previous.branch !== task.branch ||
				previous.baseRefPinned !== task.baseRefPinned ||
				previous.baseRef !== task.baseRef ||
				(previous.workingDirectory === null) !== (task.workingDirectory === null) ||
				(previous.workingDirectory !== null &&
					task.workingDirectory !== null &&
					!areFileSystemPathsEqual(previous.workingDirectory, task.workingDirectory)) ||
				previous.useWorktree !== task.useWorktree
			) {
				this.bumpTaskMetadataFreshness(task);
			}
		}
		if (this.entry.focusedTaskId && !tracked.has(this.entry.focusedTaskId)) {
			this.entry.focusedTaskId = null;
		}
	}
}
