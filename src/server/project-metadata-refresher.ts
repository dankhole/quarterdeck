import type { RuntimeProjectMetadata } from "../core";
import { areFileSystemPathsEqual } from "../core/path-comparison.js";
import type { TaskMetadataObservation } from "../core/runtime-board-projection";
import { resolveBaseRefForBranch } from "../workdir";
import {
	areProjectMetadataEqual,
	type CachedHomeGitMetadata,
	type CachedTaskWorktreeMetadata,
	type LoadedTaskWorktreeMetadata,
	loadHomeGitMetadata,
	loadTaskWorktreeMetadataBatch,
	type ResolvedTaskWorktreeMetadataInput,
	resolveTaskWorktreeMetadataInput,
	type TrackedTaskWorktree,
} from "./project-metadata-loaders";
import type { BoardTrackedTaskWorktree } from "./project-metadata-paths";
import type { TaskMetadataCommitOptions } from "./project-metadata-task-cache";

interface QueuedRefreshState {
	promise: Promise<void> | null;
	rerun: boolean;
	invalidate: boolean;
}

interface QueuedFullRefreshState {
	promise: Promise<RuntimeProjectMetadata> | null;
	rerun: boolean;
}

export interface CreateProjectMetadataRefresherDependencies {
	projectId: string;
	limitMetadataProbe: <T>(probe: () => Promise<T>) => Promise<T>;
	limitTaskProbe: <T>(probe: () => Promise<T>) => Promise<T>;
	onMetadataUpdated: (projectId: string, metadata: RuntimeProjectMetadata) => void;
	onTaskMetadataObserved?: (projectId: string, projectPath: string, observations: TaskMetadataObservation[]) => void;
	getProjectDefaultBaseRef?: (projectId: string, projectPath: string) => string | Promise<string>;
	getSnapshot: () => RuntimeProjectMetadata;
	getProjectPath: () => string;
	getTrackedTasks: () => TrackedTaskWorktree[];
	getTrackedTask: (taskId: string) => BoardTrackedTaskWorktree | null;
	getFocusedTaskId: () => string | null;
	getHomeGit: () => CachedHomeGitMetadata;
	getTaskMetadata: (taskId: string) => CachedTaskWorktreeMetadata | null;
	getTaskFreshness: (taskId: string) => number;
	commitHomeGit: (next: CachedHomeGitMetadata) => void;
	commitTaskMetadata: (
		result: LoadedTaskWorktreeMetadata,
		options: TaskMetadataCommitOptions,
	) => { baselineBranch: string | null; isCurrent: () => boolean } | null;
}

export interface ProjectMetadataRefresherDiagnosticSnapshot {
	fullRefreshInFlight: boolean;
	fullRefreshRerunQueued: boolean;
	backgroundRefreshInFlight: boolean;
	homeRefreshInFlight: boolean;
	homeRefreshRerunQueued: boolean;
	homeRefreshInvalidationQueued: boolean;
	taskRefreshes: Array<{
		taskId: string;
		inFlight: boolean;
		rerunQueued: boolean;
		invalidationQueued: boolean;
	}>;
}

export class ProjectMetadataRefresher {
	private disposed = false;
	private readonly fullRefreshState: QueuedFullRefreshState = {
		promise: null,
		rerun: false,
	};
	private nextGroupedSample = 1;
	private backgroundRefreshPromise: Promise<RuntimeProjectMetadata> | null = null;
	private readonly homeRefreshState: QueuedRefreshState = {
		promise: null,
		rerun: false,
		invalidate: false,
	};
	private readonly taskRefreshStates = new Map<string, QueuedRefreshState>();

	constructor(private readonly deps: CreateProjectMetadataRefresherDependencies) {}

	get snapshot(): RuntimeProjectMetadata {
		return this.deps.getSnapshot();
	}

	dispose(): void {
		this.disposed = true;
		this.fullRefreshState.rerun = false;
		this.homeRefreshState.rerun = false;
		for (const state of this.taskRefreshStates.values()) state.rerun = false;
	}

	async waitForIdle(): Promise<void> {
		await Promise.allSettled([
			this.fullRefreshState.promise,
			this.backgroundRefreshPromise,
			this.homeRefreshState.promise,
			...Array.from(this.taskRefreshStates.values(), (state) => state.promise),
		]);
	}

	getDiagnosticSnapshot(): ProjectMetadataRefresherDiagnosticSnapshot {
		return {
			fullRefreshInFlight: this.fullRefreshState.promise !== null,
			fullRefreshRerunQueued: this.fullRefreshState.rerun,
			backgroundRefreshInFlight: this.backgroundRefreshPromise !== null,
			homeRefreshInFlight: this.homeRefreshState.promise !== null,
			homeRefreshRerunQueued: this.homeRefreshState.rerun,
			homeRefreshInvalidationQueued: this.homeRefreshState.invalidate,
			taskRefreshes: Array.from(this.taskRefreshStates.entries()).map(([taskId, state]) => ({
				taskId,
				inFlight: state.promise !== null,
				rerunQueued: state.rerun,
				invalidationQueued: state.invalidate,
			})),
		};
	}

	/**
	 * Delivers the current cached snapshot through the metadata message path
	 * immediately, unconditionally (no change comparison). Used when a client
	 * resumes a project whose controller was retained idle: the browser gets
	 * last-known data right away instead of waiting on a fresh probe.
	 */
	broadcastCurrentSnapshot(): void {
		if (this.disposed) return;
		this.deps.onMetadataUpdated(this.deps.projectId, this.snapshot);
	}

	async refreshProject(): Promise<RuntimeProjectMetadata> {
		if (this.disposed) return this.snapshot;
		if (this.fullRefreshState.promise) {
			this.fullRefreshState.rerun = true;
			return await this.fullRefreshState.promise;
		}

		this.fullRefreshState.promise = (async () => {
			let latestSnapshot = this.snapshot;
			do {
				this.fullRefreshState.rerun = false;
				latestSnapshot = await this.performGroupedRefresh(this.deps.getTrackedTasks(), "full");
			} while (!this.disposed && this.fullRefreshState.rerun);
			return latestSnapshot;
		})().finally(() => {
			this.fullRefreshState.promise = null;
		});

		return await this.fullRefreshState.promise;
	}

	async refreshHome(options?: { invalidate?: boolean }): Promise<void> {
		await this.runQueuedRefresh(
			this.homeRefreshState,
			async (invalidate) => {
				const previousSnapshot = this.snapshot;
				const currentHomeGit = this.deps.getHomeGit();
				const nextHomeGit = await this.deps.limitMetadataProbe(async () => {
					return await loadHomeGitMetadata(
						this.deps.getProjectPath(),
						invalidate ? { ...currentHomeGit, stateToken: null } : currentHomeGit,
					);
				});
				this.deps.commitHomeGit(nextHomeGit);
				this.broadcastIfChanged(previousSnapshot);
			},
			options?.invalidate ?? false,
		);
	}

	async refreshFocusedTask(options?: { invalidate?: boolean }): Promise<void> {
		const focusedTaskId = this.deps.getFocusedTaskId();
		if (!focusedTaskId) {
			return;
		}
		await this.refreshTask(focusedTaskId, options);
	}

	async refreshBackgroundTasks(): Promise<void> {
		if (this.disposed) return;
		if (this.backgroundRefreshPromise) {
			await this.backgroundRefreshPromise;
			return;
		}
		const focusedTaskId = this.deps.getFocusedTaskId();
		const tasks = this.deps.getTrackedTasks().filter((task) => task.taskId !== focusedTaskId);
		if (tasks.length === 0) {
			return;
		}

		this.backgroundRefreshPromise = this.performGroupedRefresh(tasks, "background").finally(() => {
			this.backgroundRefreshPromise = null;
		});
		await this.backgroundRefreshPromise;
	}

	async refreshTask(taskId: string, options?: { invalidate?: boolean }): Promise<void> {
		if (!this.deps.getTrackedTask(taskId)) {
			return;
		}
		const refreshState = this.getTaskRefreshState(taskId);
		await this.runQueuedRefresh(
			refreshState,
			async (invalidate) => {
				await this.performTaskRefresh(taskId, invalidate);
			},
			options?.invalidate ?? false,
		);
	}

	private async performTaskRefresh(taskId: string, invalidate: boolean): Promise<void> {
		const task = this.deps.getTrackedTask(taskId);
		if (!task) {
			return;
		}

		const previousSnapshot = this.snapshot;
		const previousCached = this.deps.getTaskMetadata(taskId);
		const refreshInput = invalidate && previousCached ? { ...previousCached, stateToken: null } : previousCached;
		const expectedVersion = this.deps.getTaskFreshness(taskId);

		const [result] = await this.deps.limitTaskProbe(async () => {
			const input = await resolveTaskWorktreeMetadataInput(this.deps.getProjectPath(), task, refreshInput);
			return loadTaskWorktreeMetadataBatch([input]);
		});
		if (!result) return;
		await this.reportObservations([this.commitAndObserveTask(result, { expectedVersion, groupedSample: null })]);
		this.broadcastIfChanged(previousSnapshot);
	}

	private async performGroupedRefresh(
		trackedTasks: TrackedTaskWorktree[],
		scope: "full" | "background",
	): Promise<RuntimeProjectMetadata> {
		const previousSnapshot = this.snapshot;
		const projectPath = this.deps.getProjectPath();
		const previousTaskMetadata = new Map(
			trackedTasks.map((task) => [task.taskId, this.deps.getTaskMetadata(task.taskId)] as const),
		);
		const taskFreshnessByTaskId = new Map(
			trackedTasks.map((task) => [task.taskId, this.deps.getTaskFreshness(task.taskId)] as const),
		);
		if (scope === "full") {
			const nextHomeGit = await this.deps.limitMetadataProbe(async () => {
				return await loadHomeGitMetadata(projectPath, this.deps.getHomeGit());
			});
			this.deps.commitHomeGit(nextHomeGit);
		}

		const resolvedInputs = await Promise.all(
			trackedTasks.map((task) =>
				resolveTaskWorktreeMetadataInput(projectPath, task, previousTaskMetadata.get(task.taskId) ?? null),
			),
		);
		const groups = await this.loadGroupedTaskMetadata(resolvedInputs);
		await this.reportObservations(
			groups.flatMap(({ groupedSample, entries }) =>
				entries.map((result) =>
					this.commitAndObserveTask(result, {
						expectedVersion: taskFreshnessByTaskId.get(result.taskId) ?? 0,
						groupedSample,
					}),
				),
			),
		);
		return this.broadcastIfChanged(previousSnapshot);
	}

	private async loadGroupedTaskMetadata(
		resolvedInputs: ResolvedTaskWorktreeMetadataInput[],
	): Promise<Array<{ groupedSample: number; entries: LoadedTaskWorktreeMetadata[] }>> {
		const groups = new Map<string, ResolvedTaskWorktreeMetadataInput[]>();
		for (const input of resolvedInputs) {
			const currentGroup = groups.get(input.pathInfo.normalizedPath);
			if (currentGroup) {
				currentGroup.push(input);
			} else {
				groups.set(input.pathInfo.normalizedPath, [input]);
			}
		}
		return Promise.all(
			Array.from(groups.values()).map((group) =>
				this.deps.limitTaskProbe(async () => {
					// Order at probe admission: home Git can delay the start, and a slow
					// sibling can hold a completed sample past another group's commit.
					const groupedSample = this.nextGroupedSample++;
					return { groupedSample, entries: await loadTaskWorktreeMetadataBatch(group) };
				}),
			),
		);
	}

	private async reportObservations(pending: Promise<TaskMetadataObservation | null>[]): Promise<void> {
		const observations = (await Promise.all(pending)).filter(
			(item): item is TaskMetadataObservation => item?.isCurrent() === true,
		);
		if (observations.length)
			this.deps.onTaskMetadataObserved?.(this.deps.projectId, this.deps.getProjectPath(), observations);
	}

	private async commitAndObserveTask(
		result: LoadedTaskWorktreeMetadata,
		options: TaskMetadataCommitOptions,
	): Promise<TaskMetadataObservation | null> {
		const commit = this.deps.commitTaskMetadata(result, options);
		const next = result.metadata;
		if (!commit || !result.probeSucceeded || !next?.data.exists || !this.deps.onTaskMetadataObserved) return null;
		const expected = this.deps.getTrackedTask(result.taskId);
		if (!expected) return null;
		const isCurrent = () => !this.disposed && commit.isCurrent();
		const observation: TaskMetadataObservation = { expected, metadata: next.data, isCurrent };
		const branch = next.lastKnownBranch;
		if (branch && commit.baselineBranch && branch !== commit.baselineBranch && !expected.baseRefPinned) {
			try {
				const resolved = await this.deps.limitMetadataProbe(async () => {
					if (!isCurrent()) return null;
					const projectDefault = await this.deps.getProjectDefaultBaseRef?.(
						this.deps.projectId,
						this.deps.getProjectPath(),
					);
					if (!isCurrent()) return null;
					return resolveBaseRefForBranch(next.data.path, branch, projectDefault ?? "");
				});
				if ((resolved ?? "") !== expected.baseRef) observation.inferredBaseRef = resolved ?? "";
			} catch {
				// Failed config or inference is not an unresolved ref. Keep this task display-only
				// until another successful probe can propose the branch and base together.
				return null;
			}
		}
		// Polling and cached broadcasts are not writes. Submit only candidates
		// that could change the board, in one batch per refresh.
		const isolated = !areFileSystemPathsEqual(next.data.path, this.deps.getProjectPath());
		if (!expected.workingDirectory && !isolated) return null;
		if (
			observation.inferredBaseRef === undefined &&
			(!next.data.branch || next.data.branch === expected.branch) &&
			expected.workingDirectory &&
			areFileSystemPathsEqual(expected.workingDirectory, next.data.path) &&
			expected.useWorktree === isolated
		)
			return null;
		return observation;
	}

	private broadcastIfChanged(previousSnapshot: RuntimeProjectMetadata): RuntimeProjectMetadata {
		const nextSnapshot = this.snapshot;
		if (!this.disposed && !areProjectMetadataEqual(previousSnapshot, nextSnapshot)) {
			this.deps.onMetadataUpdated(this.deps.projectId, nextSnapshot);
		}
		return nextSnapshot;
	}

	private getTaskRefreshState(taskId: string): QueuedRefreshState {
		const current = this.taskRefreshStates.get(taskId);
		if (current) {
			return current;
		}
		const next: QueuedRefreshState = {
			promise: null,
			rerun: false,
			invalidate: false,
		};
		this.taskRefreshStates.set(taskId, next);
		return next;
	}

	private async runQueuedRefresh(
		state: QueuedRefreshState,
		refresh: (invalidate: boolean) => Promise<void>,
		invalidate: boolean,
	): Promise<void> {
		if (this.disposed) return;
		if (state.promise) {
			state.rerun = true;
			state.invalidate = state.invalidate || invalidate;
			await state.promise;
			return;
		}

		state.invalidate = state.invalidate || invalidate;
		state.promise = (async () => {
			do {
				const shouldInvalidate = state.invalidate;
				state.invalidate = false;
				state.rerun = false;
				await refresh(shouldInvalidate);
			} while (!this.disposed && state.rerun);
		})().finally(() => {
			state.promise = null;
		});

		await state.promise;
	}
}
