import { parseGitCheckoutRequest } from "../core";
import { invalidateGitRepositoryInfoCache } from "../state/project-state-utils";
import {
	cherryPickCommit,
	createBranchFromRef,
	deleteBranch,
	renameBranch,
	resetToRef,
	resolveTaskWorkingDirectory,
	revertCommit,
	runGitCheckoutAction,
	runGitMergeAction,
	runGitRebaseAction,
	runGitSyncAction,
} from "../workdir";
import type { RuntimeTrpcContext, RuntimeTrpcProjectScope } from "./app-router-context";
import {
	createGitBranchErrorResponse,
	EMPTY_GIT_SUMMARY,
	errorMessage,
	hasActiveSharedCheckoutTask,
	isProjectCheckoutCwd,
	normalizeOptionalTaskScopeInput,
	observeProjectOperation,
	type ProjectApiContext,
	resolveWorkingDir,
} from "./project-api-shared";
import { createGitMetadataRefreshEffects, createProjectStateUpdatedEffects } from "./runtime-mutation-effects";

type GitOps = Pick<
	RuntimeTrpcContext["projectApi"],
	| "runGitSyncAction"
	| "checkoutGitBranch"
	| "mergeBranch"
	| "rebaseBranch"
	| "resetToRef"
	| "cherryPickCommit"
	| "revertCommit"
	| "createBranch"
	| "deleteBranch"
	| "renameBranch"
>;

function invalidateProjectGitRepositoryInfo(projectScope: Pick<RuntimeTrpcProjectScope, "projectPath">): void {
	// Keep this wrapper as the local reminder that branch-list context has a
	// separate cache. If git mutation handling grows beyond this module, move
	// this invalidation behind that shared mutation path instead of copying it.
	invalidateGitRepositoryInfoCache(projectScope.projectPath);
}

function createTaskGitMetadataRefreshEffects(projectScope: RuntimeTrpcProjectScope, taskId: string, cwd: string) {
	return createGitMetadataRefreshEffects(
		projectScope,
		{ taskId },
		{ includeHome: isProjectCheckoutCwd(projectScope.projectPath, cwd) },
	);
}

function sharedCheckoutBlockedMessage(operation: "merge" | "rebase" | "reset" | "revert"): string {
	return `Cannot ${operation} while a task in the shared checkout is in progress, in review, or has an active or pending session. Stop its sessions and workspace terminals, then isolate the task or move it out of In Progress and Review.`;
}

async function resolveBranchMutation(
	ctx: ProjectApiContext,
	projectScope: RuntimeTrpcProjectScope,
	input: { taskId?: string; baseRef?: string },
	operation: "merge" | "rebase" | "reset",
) {
	const taskScope = input.taskId ? { taskId: input.taskId, baseRef: input.baseRef ?? "" } : null;
	const cwd = await resolveWorkingDir(projectScope.projectPath, taskScope);
	const shared = isProjectCheckoutCwd(projectScope.projectPath, cwd);
	if (shared && (await hasActiveSharedCheckoutTask(projectScope, ctx.deps.terminals, "destructive"))) {
		throw new Error(sharedCheckoutBlockedMessage(operation));
	}
	return {
		cwd,
		effects: taskScope
			? createGitMetadataRefreshEffects(projectScope, taskScope, { includeHome: shared })
			: createProjectStateUpdatedEffects(projectScope),
	};
}

export function createGitOps(ctx: ProjectApiContext): GitOps {
	const operations: GitOps = {
		runGitSyncAction: async (projectScope, input) => {
			try {
				const taskScope = normalizeOptionalTaskScopeInput(input.taskScope ?? null);
				const cwd = await resolveWorkingDir(projectScope.projectPath, taskScope);
				const response = await runGitSyncAction({ cwd, action: input.action, branch: input.branch ?? null });
				if (response.ok) {
					invalidateProjectGitRepositoryInfo(projectScope);
					if (taskScope) {
						ctx.applyEffects(createTaskGitMetadataRefreshEffects(projectScope, taskScope.taskId, cwd));
					}
				}
				return response;
			} catch (error) {
				return {
					ok: false,
					action: input.action,
					summary: { ...EMPTY_GIT_SUMMARY },
					output: "",
					error: errorMessage(error),
				};
			}
		},

		checkoutGitBranch: async (projectScope, input) => {
			try {
				const body = parseGitCheckoutRequest(input);
				const cwd = input.taskId
					? await resolveTaskWorkingDirectory({
							projectPath: projectScope.projectPath,
							taskId: input.taskId,
							baseRef: input.baseRef ?? "",
						})
					: projectScope.projectPath;

				if (
					isProjectCheckoutCwd(projectScope.projectPath, cwd) &&
					(await hasActiveSharedCheckoutTask(projectScope, ctx.deps.terminals, "switch"))
				) {
					return createGitBranchErrorResponse(
						new Error(
							"Cannot switch branches while a task is active in the shared checkout. Wait for it to finish, stop it, or isolate it first.",
						),
					);
				}
				const response = await runGitCheckoutAction({ cwd, branch: body.branch });
				if (response.ok) {
					invalidateProjectGitRepositoryInfo(projectScope);
					ctx.applyEffects(
						input.taskId
							? createTaskGitMetadataRefreshEffects(projectScope, input.taskId, cwd)
							: createProjectStateUpdatedEffects(projectScope),
					);
				}
				return response;
			} catch (error) {
				return createGitBranchErrorResponse(error);
			}
		},

		mergeBranch: async (projectScope, input) => {
			try {
				const branchToMerge = input.branch.trim();
				if (!branchToMerge) {
					return createGitBranchErrorResponse(new Error("Branch name cannot be empty."));
				}

				const { cwd, effects } = await resolveBranchMutation(ctx, projectScope, input, "merge");
				const response = await runGitMergeAction({ cwd, branch: branchToMerge });
				if (response.ok || response.conflictState) ctx.applyEffects(effects);
				return response;
			} catch (error) {
				return createGitBranchErrorResponse(error);
			}
		},

		rebaseBranch: async (projectScope, input) => {
			try {
				const ontoRef = input.onto.trim();
				if (!ontoRef) {
					return {
						ok: false as const,
						onto: ontoRef,
						summary: { ...EMPTY_GIT_SUMMARY },
						output: "",
						error: "Target ref cannot be empty.",
					};
				}

				const { cwd, effects } = await resolveBranchMutation(ctx, projectScope, input, "rebase");
				const response = await runGitRebaseAction({ cwd, onto: ontoRef });
				if (response.ok || response.conflictState) ctx.applyEffects(effects);
				return response;
			} catch (error) {
				return {
					ok: false as const,
					onto: input.onto,
					summary: { ...EMPTY_GIT_SUMMARY },
					output: "",
					error: errorMessage(error),
				};
			}
		},

		resetToRef: async (projectScope, input) => {
			try {
				const targetRef = input.ref.trim();
				if (!targetRef) {
					return {
						ok: false as const,
						ref: targetRef,
						summary: { ...EMPTY_GIT_SUMMARY },
						output: "",
						error: "Target ref cannot be empty.",
					};
				}

				const { cwd, effects } = await resolveBranchMutation(ctx, projectScope, input, "reset");
				const response = await resetToRef({ cwd, ref: targetRef });
				if (response.ok) ctx.applyEffects(effects);
				return response;
			} catch (error) {
				return {
					ok: false as const,
					ref: input.ref,
					summary: { ...EMPTY_GIT_SUMMARY },
					output: "",
					error: errorMessage(error),
				};
			}
		},

		revertCommit: async (projectScope, input) => {
			try {
				const taskScope = normalizeOptionalTaskScopeInput(input.taskScope ?? null);
				const cwd = await resolveWorkingDir(projectScope.projectPath, taskScope);
				if (
					isProjectCheckoutCwd(projectScope.projectPath, cwd) &&
					(await hasActiveSharedCheckoutTask(projectScope, ctx.deps.terminals, "destructive"))
				) {
					return {
						ok: false,
						commitHash: input.commitHash,
						output: "",
						error: sharedCheckoutBlockedMessage("revert"),
					};
				}
				const result = await revertCommit({ cwd, ...input });
				if (result.ok || result.conflictState) {
					invalidateProjectGitRepositoryInfo(projectScope);
					ctx.applyEffects(
						createGitMetadataRefreshEffects(projectScope, taskScope, {
							includeHome: isProjectCheckoutCwd(projectScope.projectPath, cwd),
						}),
					);
				}
				return result;
			} catch (error) {
				return { ok: false, commitHash: input.commitHash, output: "", error: errorMessage(error) };
			}
		},

		cherryPickCommit: async (projectScope, input) => {
			try {
				const cwd = await resolveWorkingDir(
					projectScope.projectPath,
					normalizeOptionalTaskScopeInput(input.taskScope ?? null),
				);
				const result = await cherryPickCommit({
					cwd,
					commitHash: input.commitHash,
					targetBranch: input.targetBranch,
				});
				if (result.ok) ctx.applyEffects(createProjectStateUpdatedEffects(projectScope));
				return result;
			} catch (error) {
				return {
					ok: false as const,
					commitHash: input.commitHash,
					targetBranch: input.targetBranch,
					output: "",
					error: errorMessage(error),
				};
			}
		},

		createBranch: async (projectScope, input) => {
			try {
				const result = await createBranchFromRef({
					cwd: projectScope.projectPath,
					branchName: input.branchName,
					startRef: input.startRef,
				});
				if (result.ok) {
					invalidateProjectGitRepositoryInfo(projectScope);
					ctx.applyEffects(createProjectStateUpdatedEffects(projectScope));
				}
				return result;
			} catch (error) {
				return { ok: false as const, branchName: input.branchName, error: errorMessage(error) };
			}
		},

		deleteBranch: async (projectScope, input) => {
			try {
				const result = await deleteBranch({
					cwd: projectScope.projectPath,
					branchName: input.branchName,
				});
				if (result.ok) {
					invalidateProjectGitRepositoryInfo(projectScope);
					ctx.applyEffects(createProjectStateUpdatedEffects(projectScope));
				}
				return result;
			} catch (error) {
				return { ok: false as const, branchName: input.branchName, error: errorMessage(error) };
			}
		},

		renameBranch: async (projectScope, input) => {
			try {
				const result = await renameBranch({
					cwd: projectScope.projectPath,
					oldName: input.oldName,
					newName: input.newName,
				});
				if (result.ok) {
					invalidateProjectGitRepositoryInfo(projectScope);
					ctx.applyEffects(createProjectStateUpdatedEffects(projectScope));
				}
				return result;
			} catch (error) {
				return { ok: false as const, oldName: input.oldName, newName: input.newName, error: errorMessage(error) };
			}
		},
	};

	return {
		runGitSyncAction: async (scope, input) =>
			await observeProjectOperation(
				ctx,
				scope,
				`sync.${input.action}`,
				{ taskId: input.taskScope?.taskId },
				async () => await operations.runGitSyncAction(scope, input),
			),
		checkoutGitBranch: async (scope, input) =>
			await observeProjectOperation(
				ctx,
				scope,
				"checkout",
				{ taskId: input.taskId },
				async () => await operations.checkoutGitBranch(scope, input),
			),
		mergeBranch: async (scope, input) =>
			await observeProjectOperation(
				ctx,
				scope,
				"merge",
				{ taskId: input.taskId },
				async () => await operations.mergeBranch(scope, input),
			),
		rebaseBranch: async (scope, input) =>
			await observeProjectOperation(
				ctx,
				scope,
				"rebase",
				{ taskId: input.taskId },
				async () => await operations.rebaseBranch(scope, input),
			),
		resetToRef: async (scope, input) =>
			await observeProjectOperation(
				ctx,
				scope,
				"reset",
				{ taskId: input.taskId },
				async () => await operations.resetToRef(scope, input),
			),
		revertCommit: async (scope, input) =>
			await observeProjectOperation(
				ctx,
				scope,
				"revert",
				{ taskId: input.taskScope?.taskId },
				async () => await operations.revertCommit(scope, input),
			),
		cherryPickCommit: async (scope, input) =>
			await observeProjectOperation(
				ctx,
				scope,
				"cherry_pick",
				{ taskId: input.taskScope?.taskId },
				async () => await operations.cherryPickCommit(scope, input),
			),
		createBranch: async (scope, input) =>
			await observeProjectOperation(
				ctx,
				scope,
				"branch_create",
				{},
				async () => await operations.createBranch(scope, input),
			),
		deleteBranch: async (scope, input) =>
			await observeProjectOperation(
				ctx,
				scope,
				"branch_delete",
				{},
				async () => await operations.deleteBranch(scope, input),
			),
		renameBranch: async (scope, input) =>
			await observeProjectOperation(
				ctx,
				scope,
				"branch_rename",
				{},
				async () => await operations.renameBranch(scope, input),
			),
	};
}
