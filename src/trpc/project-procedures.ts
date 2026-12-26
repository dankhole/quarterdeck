import { z } from "zod";
import {
	findCardInBoard,
	runtimeAutoMergedFilesRequestSchema,
	runtimeAutoMergedFilesResponseSchema,
	runtimeConflictAbortRequestSchema,
	runtimeConflictAbortResponseSchema,
	runtimeConflictContinueRequestSchema,
	runtimeConflictContinueResponseSchema,
	runtimeConflictFilesRequestSchema,
	runtimeConflictFilesResponseSchema,
	runtimeConflictResolveRequestSchema,
	runtimeFileContentRequestSchema,
	runtimeFileContentResponseSchema,
	runtimeFileDiffRequestSchema,
	runtimeFileDiffResponseSchema,
	runtimeFileSaveRequestSchema,
	runtimeFileSaveResponseSchema,
	runtimeGitCheckoutRequestSchema,
	runtimeGitCheckoutResponseSchema,
	runtimeGitCherryPickRequestSchema,
	runtimeGitCherryPickResponseSchema,
	runtimeGitCommitDiffRequestSchema,
	runtimeGitCommitDiffResponseSchema,
	runtimeGitCommitRequestSchema,
	runtimeGitCommitResponseSchema,
	runtimeGitCreateBranchRequestSchema,
	runtimeGitCreateBranchResponseSchema,
	runtimeGitDeleteBranchRequestSchema,
	runtimeGitDeleteBranchResponseSchema,
	runtimeGitDiscardFileRequestSchema,
	runtimeGitDiscardResponseSchema,
	runtimeGitLogRequestSchema,
	runtimeGitLogResponseSchema,
	runtimeGitMergeRequestSchema,
	runtimeGitMergeResponseSchema,
	runtimeGitRebaseRequestSchema,
	runtimeGitRebaseResponseSchema,
	runtimeGitRefsResponseSchema,
	runtimeGitRenameBranchRequestSchema,
	runtimeGitRenameBranchResponseSchema,
	runtimeGitResetToRefRequestSchema,
	runtimeGitResetToRefResponseSchema,
	runtimeGitRevertRequestSchema,
	runtimeGitRevertResponseSchema,
	runtimeGitSyncActionSchema,
	runtimeGitSyncResponseSchema,
	runtimeListFilesRequestSchema,
	runtimeListFilesResponseSchema,
	runtimeProjectBoardCommandBatchEnvelopeSchema,
	runtimeProjectBoardCommandExecutionResultSchema,
	runtimeProjectStateRequestSchema,
	runtimeProjectStateResponseSchema,
	runtimeStashActionRequestSchema,
	runtimeStashDropResponseSchema,
	runtimeStashListResponseSchema,
	runtimeStashPopApplyResponseSchema,
	runtimeStashPushRequestSchema,
	runtimeStashPushResponseSchema,
	runtimeStashShowResponseSchema,
	runtimeTaskRepositoryInfoResponseSchema,
	runtimeTaskWorktreeInfoRequestSchema,
	runtimeWorkdirChangesRequestSchema,
	runtimeWorkdirChangesResponseSchema,
	runtimeWorkdirEntryCreateRequestSchema,
	runtimeWorkdirEntryDeleteRequestSchema,
	runtimeWorkdirEntryMutationResponseSchema,
	runtimeWorkdirEntryRenameRequestSchema,
	runtimeWorkdirFileSearchRequestSchema,
	runtimeWorkdirFileSearchResponseSchema,
	runtimeWorkdirTextSearchRequestSchema,
	runtimeWorkdirTextSearchResponseSchema,
	runtimeWorktreeDeleteRequestSchema,
	runtimeWorktreeDeleteResponseSchema,
	runtimeWorktreeEnsureRequestSchema,
	runtimeWorktreeEnsureResponseSchema,
} from "../core";
import { toBrowserProjectSessionResponse, toBrowserProjectStateResponse } from "../server/runtime-state-messages";
import { loadSavedProjectPreview } from "../state";
import { buildCommitMessageTaskContext, generateBranchName, generateCommitMessage } from "../title";
import { projectGitProcedure, projectProcedure, savedProjectProcedure, t } from "./app-router-init";
import { codeNavigationRouter } from "./code-navigation-router";

const optionalTaskWorktreeInfoRequestSchema = runtimeTaskWorktreeInfoRequestSchema.nullable().optional();
const gitSyncActionInputSchema = z.object({
	action: runtimeGitSyncActionSchema,
	taskScope: runtimeTaskWorktreeInfoRequestSchema.nullable().optional(),
	/** When set, targets a specific branch instead of the currently checked-out one. */
	branch: z.string().nullable().optional(),
});

export const projectRouter = t.router({
	codeNavigation: codeNavigationRouter,
	runGitSyncAction: projectGitProcedure
		.input(gitSyncActionInputSchema)
		.output(runtimeGitSyncResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.runGitSyncAction(ctx.projectScope, input);
		}),
	checkoutGitBranch: projectGitProcedure
		.input(runtimeGitCheckoutRequestSchema)
		.output(runtimeGitCheckoutResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.checkoutGitBranch(ctx.projectScope, input);
		}),
	mergeBranch: projectGitProcedure
		.input(runtimeGitMergeRequestSchema)
		.output(runtimeGitMergeResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.mergeBranch(ctx.projectScope, input);
		}),
	getConflictFiles: projectGitProcedure
		.input(runtimeConflictFilesRequestSchema)
		.output(runtimeConflictFilesResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.getConflictFiles(ctx.projectScope, input);
		}),
	getAutoMergedFiles: projectGitProcedure
		.input(runtimeAutoMergedFilesRequestSchema)
		.output(runtimeAutoMergedFilesResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.getAutoMergedFiles(ctx.projectScope, input);
		}),
	resolveConflictFile: projectGitProcedure
		.input(runtimeConflictResolveRequestSchema)
		.output(z.object({ ok: z.boolean(), error: z.string().optional() }))
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.resolveConflictFile(ctx.projectScope, input);
		}),
	continueConflictResolution: projectGitProcedure
		.input(runtimeConflictContinueRequestSchema)
		.output(runtimeConflictContinueResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.continueConflictResolution(ctx.projectScope, input);
		}),
	abortConflictResolution: projectGitProcedure
		.input(runtimeConflictAbortRequestSchema)
		.output(runtimeConflictAbortResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.abortConflictResolution(ctx.projectScope, input);
		}),
	createBranch: projectGitProcedure
		.input(runtimeGitCreateBranchRequestSchema)
		.output(runtimeGitCreateBranchResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.createBranch(ctx.projectScope, input);
		}),
	deleteBranch: projectGitProcedure
		.input(runtimeGitDeleteBranchRequestSchema)
		.output(runtimeGitDeleteBranchResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.deleteBranch(ctx.projectScope, input);
		}),
	renameBranch: projectGitProcedure
		.input(runtimeGitRenameBranchRequestSchema)
		.output(runtimeGitRenameBranchResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.renameBranch(ctx.projectScope, input);
		}),
	rebaseBranch: projectGitProcedure
		.input(runtimeGitRebaseRequestSchema)
		.output(runtimeGitRebaseResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.rebaseBranch(ctx.projectScope, input);
		}),
	resetToRef: projectGitProcedure
		.input(runtimeGitResetToRefRequestSchema)
		.output(runtimeGitResetToRefResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.resetToRef(ctx.projectScope, input);
		}),
	revertCommit: projectGitProcedure
		.input(runtimeGitRevertRequestSchema)
		.output(runtimeGitRevertResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.revertCommit(ctx.projectScope, input);
		}),
	cherryPickCommit: projectGitProcedure
		.input(runtimeGitCherryPickRequestSchema)
		.output(runtimeGitCherryPickResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.cherryPickCommit(ctx.projectScope, input);
		}),
	discardGitChanges: projectGitProcedure
		.input(optionalTaskWorktreeInfoRequestSchema)
		.output(runtimeGitDiscardResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.discardGitChanges(ctx.projectScope, input ?? null);
		}),
	commitSelectedFiles: projectGitProcedure
		.input(runtimeGitCommitRequestSchema)
		.output(runtimeGitCommitResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.commitSelectedFiles(ctx.projectScope, input);
		}),
	discardFile: projectGitProcedure
		.input(runtimeGitDiscardFileRequestSchema)
		.output(runtimeGitDiscardResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.discardFile(ctx.projectScope, input);
		}),
	getChanges: projectGitProcedure
		.input(runtimeWorkdirChangesRequestSchema)
		.output(runtimeWorkdirChangesResponseSchema)
		.query(async ({ ctx, input }) => {
			return await ctx.projectApi.loadChanges(ctx.projectScope, input);
		}),
	getFileDiff: projectGitProcedure
		.input(runtimeFileDiffRequestSchema)
		.output(runtimeFileDiffResponseSchema)
		.query(async ({ ctx, input }) => {
			return await ctx.projectApi.loadFileDiff(ctx.projectScope, input);
		}),
	ensureWorktree: projectGitProcedure
		.input(runtimeWorktreeEnsureRequestSchema)
		.output(runtimeWorktreeEnsureResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.ensureWorktree(ctx.projectScope, input);
		}),
	deleteWorktree: projectProcedure
		.input(runtimeWorktreeDeleteRequestSchema)
		.output(runtimeWorktreeDeleteResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.deleteWorktree(ctx.projectScope, input);
		}),
	getTaskContext: projectProcedure
		.input(runtimeTaskWorktreeInfoRequestSchema)
		.output(runtimeTaskRepositoryInfoResponseSchema)
		.query(async ({ ctx, input }) => {
			return await ctx.projectApi.loadTaskContext(ctx.projectScope, input);
		}),
	searchFiles: projectProcedure
		.input(runtimeWorkdirFileSearchRequestSchema)
		.output(runtimeWorkdirFileSearchResponseSchema)
		.query(async ({ ctx, input }) => {
			return await ctx.projectApi.searchFiles(ctx.projectScope, input);
		}),
	searchText: projectProcedure
		.input(runtimeWorkdirTextSearchRequestSchema)
		.output(runtimeWorkdirTextSearchResponseSchema)
		.query(async ({ ctx, input }) => {
			return await ctx.projectApi.searchText(ctx.projectScope, input);
		}),
	listFiles: projectProcedure
		.input(runtimeListFilesRequestSchema)
		.output(runtimeListFilesResponseSchema)
		.query(async ({ ctx, input }) => {
			return await ctx.projectApi.listFiles(ctx.projectScope, input);
		}),
	getFileContent: projectProcedure
		.input(runtimeFileContentRequestSchema)
		.output(runtimeFileContentResponseSchema)
		.query(async ({ ctx, input }) => {
			return await ctx.projectApi.getFileContent(ctx.projectScope, input);
		}),
	saveFileContent: projectProcedure
		.input(runtimeFileSaveRequestSchema)
		.output(runtimeFileSaveResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.saveFileContent(ctx.projectScope, input);
		}),
	createWorkdirEntry: projectProcedure
		.input(runtimeWorkdirEntryCreateRequestSchema)
		.output(runtimeWorkdirEntryMutationResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.createWorkdirEntry(ctx.projectScope, input);
		}),
	renameWorkdirEntry: projectProcedure
		.input(runtimeWorkdirEntryRenameRequestSchema)
		.output(runtimeWorkdirEntryMutationResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.renameWorkdirEntry(ctx.projectScope, input);
		}),
	deleteWorkdirEntry: projectProcedure
		.input(runtimeWorkdirEntryDeleteRequestSchema)
		.output(runtimeWorkdirEntryMutationResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.deleteWorkdirEntry(ctx.projectScope, input);
		}),
	getPreview: savedProjectProcedure.output(runtimeProjectStateResponseSchema).query(async ({ ctx }) => {
		const { projectId, projectPath } = ctx.projectScope;
		const response = await loadSavedProjectPreview(projectId, projectPath);
		return toBrowserProjectStateResponse(ctx.projectStateForClient(projectId, response));
	}),
	getState: savedProjectProcedure
		.input(runtimeProjectStateRequestSchema.optional())
		.output(runtimeProjectStateResponseSchema)
		.query(async ({ ctx, input }) => {
			const response = await ctx.projectApi.loadState(ctx.projectScope, input);
			return toBrowserProjectStateResponse(ctx.projectStateForClient(ctx.projectScope.projectId, response));
		}),
	applyBoardCommands: projectProcedure
		.input(runtimeProjectBoardCommandBatchEnvelopeSchema)
		.output(runtimeProjectBoardCommandExecutionResultSchema)
		.mutation(async ({ ctx, input }) =>
			toBrowserProjectSessionResponse(
				await ctx.projectApi.applyBoardCommands(ctx.projectScope, input),
				ctx,
				ctx.projectScope.projectId,
			),
		),
	setFocusedTask: projectProcedure.input(z.object({ taskId: z.string().nullable() })).mutation(({ ctx, input }) => {
		ctx.projectApi.setFocusedTask(ctx.projectScope, input.taskId);
	}),
	setDocumentVisible: projectProcedure
		.input(z.object({ isDocumentVisible: z.boolean() }))
		.mutation(({ ctx, input }) => {
			ctx.projectApi.setDocumentVisible(ctx.projectScope, ctx.runtimeClientId, input.isDocumentVisible);
		}),
	getWorkdirChanges: projectGitProcedure.output(runtimeWorkdirChangesResponseSchema).query(async ({ ctx }) => {
		return await ctx.projectApi.loadWorkdirChanges(ctx.projectScope);
	}),
	getGitLog: projectGitProcedure
		.input(runtimeGitLogRequestSchema)
		.output(runtimeGitLogResponseSchema)
		.query(async ({ ctx, input }) => {
			return await ctx.projectApi.loadGitLog(ctx.projectScope, input);
		}),
	getGitRefs: projectGitProcedure
		.input(optionalTaskWorktreeInfoRequestSchema)
		.output(runtimeGitRefsResponseSchema)
		.query(async ({ ctx, input }) => {
			return await ctx.projectApi.loadGitRefs(ctx.projectScope, input ?? null);
		}),
	getCommitDiff: projectGitProcedure
		.input(runtimeGitCommitDiffRequestSchema)
		.output(runtimeGitCommitDiffResponseSchema)
		.query(async ({ ctx, input }) => {
			return await ctx.projectApi.loadCommitDiff(ctx.projectScope, input);
		}),
	regenerateTaskTitle: projectProcedure
		.input(z.object({ taskId: z.string() }))
		.output(
			z.object({
				ok: z.boolean(),
				title: z.string().nullable(),
				error: z.string().optional(),
				unchanged: z.literal(true).optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => await ctx.projectApi.regenerateTaskTitle(ctx.projectScope, input.taskId)),
	updateTaskTitle: projectProcedure
		.input(z.object({ taskId: z.string(), title: z.string().min(1).max(200) }))
		.output(z.object({ ok: z.boolean() }))
		.mutation(async ({ ctx, input }) => {
			return { ok: await ctx.projectApi.updateTaskTitle(ctx.projectScope, input.taskId, input.title) };
		}),
	// No server-side rate limiting: this is user-triggered (not batch) and the client
	// guards against duplicate in-flight calls via isGeneratingBranchName state.
	generateBranchName: projectGitProcedure
		.input(z.object({ prompt: z.string().min(1) }))
		.output(z.object({ ok: z.boolean(), branchName: z.string().nullable() }))
		.mutation(async ({ input }) => {
			const branchName = await generateBranchName(input.prompt);
			return { ok: branchName !== null, branchName };
		}),
	// User-triggered — client guards against duplicate in-flight calls via isGenerating state.
	generateCommitMessage: projectGitProcedure
		.input(
			z.object({
				taskScope: runtimeTaskWorktreeInfoRequestSchema.nullable(),
				paths: z.array(z.string()).optional(),
			}),
		)
		.output(z.object({ ok: z.boolean(), message: z.string().nullable() }))
		.mutation(async ({ ctx, input }) => {
			const taskScope = input.taskScope ?? null;
			let generationContext = await ctx.projectApi.getCommitMessageContext(ctx.projectScope, taskScope, input.paths);
			if (generationContext.files.length === 0 && !generationContext.diffText.trim()) {
				return { ok: false, message: null };
			}
			if (taskScope) {
				const state = await ctx.projectApi.loadState(ctx.projectScope);
				const card = findCardInBoard(state.board, taskScope.taskId);
				const session = state.sessions[taskScope.taskId];
				generationContext = {
					...generationContext,
					taskTitle: card?.title ?? null,
					taskContext: buildCommitMessageTaskContext({
						prompt: card?.prompt,
						completedResponses: session?.completedResponses ?? [],
						finalMessage: session?.latestHookActivity?.finalMessage,
					}),
				};
			}
			const message = await generateCommitMessage(generationContext);
			return { ok: message !== null, message };
		}),
	stashPush: projectGitProcedure
		.input(runtimeStashPushRequestSchema)
		.output(runtimeStashPushResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.stashPush(ctx.projectScope, input);
		}),
	stashList: projectGitProcedure
		.input(z.object({ taskScope: runtimeTaskWorktreeInfoRequestSchema.nullable() }))
		.output(runtimeStashListResponseSchema)
		.query(async ({ ctx, input }) => {
			return await ctx.projectApi.stashList(ctx.projectScope, input);
		}),
	stashPop: projectGitProcedure
		.input(runtimeStashActionRequestSchema)
		.output(runtimeStashPopApplyResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.stashPop(ctx.projectScope, input);
		}),
	stashApply: projectGitProcedure
		.input(runtimeStashActionRequestSchema)
		.output(runtimeStashPopApplyResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.stashApply(ctx.projectScope, input);
		}),
	stashDrop: projectGitProcedure
		.input(runtimeStashActionRequestSchema)
		.output(runtimeStashDropResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectApi.stashDrop(ctx.projectScope, input);
		}),
	stashShow: projectGitProcedure
		.input(runtimeStashActionRequestSchema)
		.output(runtimeStashShowResponseSchema)
		.query(async ({ ctx, input }) => {
			return await ctx.projectApi.stashShow(ctx.projectScope, input);
		}),
});
