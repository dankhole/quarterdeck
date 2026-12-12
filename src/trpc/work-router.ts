import { TRPCError } from "@trpc/server";
import { z } from "zod";
import * as schema from "../core/api/work.js";
import { WorkError } from "../work/work-errors.js";
import { t } from "./app-router-init.js";

const workProcedure = t.procedure.use(async ({ next }) => {
	const result = await next();
	if (!result.ok && result.error.cause instanceof WorkError) {
		const { code, message } = result.error.cause;
		throw new TRPCError({ code, message });
	}
	if (!result.ok && result.error.code === "INTERNAL_SERVER_ERROR") {
		// Do not return file paths, credential-helper data, or invalid stored input details.
		throw new TRPCError({
			code: "INTERNAL_SERVER_ERROR",
			message: "Quarterdeck could not complete the Work operation.",
		});
	}
	return result;
});

export const workRouter = t.router({
	getState: workProcedure.output(schema.workStateResponseSchema).query(({ ctx }) => ctx.workApi.getState()),
	setVisibility: workProcedure
		.input(schema.workSetVisibilityRequestSchema)
		.output(schema.workOkResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.setVisibility(input.visible, input.clientId ?? ctx.runtimeClientId)),
	setActiveProfile: workProcedure
		.input(schema.workSetActiveProfileRequestSchema)
		.output(schema.workStateResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.setActiveProfile(input.profileId)),
	createProfile: workProcedure
		.input(schema.workCreateProfileRequestSchema)
		.output(schema.workProfileResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.createProfile(input)),
	getProfile: workProcedure
		.input(schema.workProfileIdRequestSchema)
		.output(schema.workProfileResponseSchema)
		.query(({ ctx, input }) => ctx.workApi.getProfile(input.profileId)),
	saveProfile: workProcedure
		.input(schema.workSaveProfileRequestSchema)
		.output(schema.workProfileResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.saveProfile(input)),
	deleteProfile: workProcedure
		.input(schema.workDeleteProfileRequestSchema)
		.output(schema.workStateResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.deleteProfile(input)),
	setProfilePaused: workProcedure
		.input(schema.workSetProfilePausedRequestSchema)
		.output(schema.workProfileResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.setProfilePaused(input.profileId, input.paused)),
	exportProfileTemplate: workProcedure
		.input(schema.workProfileIdRequestSchema)
		.output(schema.workExportTemplateResponseSchema)
		.query(({ ctx, input }) => ctx.workApi.exportProfileTemplate(input.profileId)),
	setCredential: workProcedure
		.input(schema.workSetCredentialRequestSchema)
		.output(schema.workProfileResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.setCredential(input)),
	clearCredential: workProcedure
		.input(schema.workClearCredentialRequestSchema)
		.output(schema.workProfileResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.clearCredential(input)),
	startDeviceLogin: workProcedure
		.input(schema.workDeviceLoginStartRequestSchema)
		.output(schema.workDeviceLoginStartResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.startDeviceLogin(input)),
	startBrowserLogin: workProcedure
		.input(schema.workBrowserLoginStartRequestSchema)
		.output(schema.workBrowserLoginStartResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.startBrowserLogin(input)),
	pollDeviceLogin: workProcedure
		.input(schema.workDeviceLoginPollRequestSchema)
		.output(schema.workDeviceLoginPollResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.pollDeviceLogin(input)),
	cancelDeviceLogin: workProcedure
		.input(schema.workDeviceLoginCancelRequestSchema)
		.output(
			z.discriminatedUnion("status", [
				z.object({ status: z.literal("cancelled"), account: z.null() }),
				z.object({ status: z.literal("completed"), account: z.string().max(320) }),
			]),
		)
		.mutation(({ ctx, input }) => ctx.workApi.cancelDeviceLogin(input)),
	testConnection: workProcedure
		.input(schema.workTestConnectionRequestSchema)
		.output(schema.workTestConnectionResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.testConnection(input)),
	listItems: workProcedure
		.input(schema.workListItemsRequestSchema)
		.output(schema.workListItemsResponseSchema)
		.query(({ ctx, input }) => ctx.workApi.listItems(input, ctx.runtimeClientId)),
	getItem: workProcedure
		.input(schema.workItemIdRequestSchema)
		.output(schema.workItemDetailResponseSchema)
		.query(({ ctx, input }) => ctx.workApi.getItem(input.itemId)),
	markSeen: workProcedure
		.input(schema.workMarkSeenRequestSchema)
		.output(schema.workOkResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.markSeen(input.itemId, input.attentionVersion)),
	updateItemState: workProcedure
		.input(schema.workUpdateItemStateRequestSchema)
		.output(schema.workItemDetailResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.updateItemState(input)),
	createWaiting: workProcedure
		.input(schema.workCreateWaitingRequestSchema)
		.output(schema.workItemDetailResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.createWaiting(input)),
	refresh: workProcedure
		.input(schema.workRefreshRequestSchema)
		.output(schema.workOkResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.refresh(input)),
	listSuggestions: workProcedure
		.input(schema.workListSuggestionsRequestSchema)
		.output(schema.workListSuggestionsResponseSchema)
		.query(({ ctx, input }) => ctx.workApi.listSuggestions(input)),
	requestSuggestion: workProcedure
		.input(schema.workRequestSuggestionSchema)
		.output(schema.workSuggestionSchema)
		.mutation(({ ctx, input }) => ctx.workApi.requestSuggestion(input)),
	cancelSuggestion: workProcedure
		.input(schema.workSuggestionIdRequestSchema)
		.output(schema.workSuggestionSchema)
		.mutation(({ ctx, input }) => ctx.workApi.cancelSuggestion(input.suggestionId)),
	proposeAction: workProcedure
		.input(schema.workProposeActionRequestSchema)
		.output(schema.workActionSchema)
		.mutation(({ ctx, input }) => ctx.workApi.actions.propose(input)),
	updateAction: workProcedure
		.input(schema.workUpdateActionRequestSchema)
		.output(schema.workActionSchema)
		.mutation(({ ctx, input }) => ctx.workApi.actions.update(input)),
	approveAction: workProcedure
		.input(schema.workApproveActionRequestSchema)
		.output(schema.workActionSchema)
		.mutation(({ ctx, input }) => ctx.workApi.actions.approve(input)),
	discardAction: workProcedure
		.input(schema.workActionIdRequestSchema)
		.output(schema.workActionSchema)
		.mutation(({ ctx, input }) => ctx.workApi.actions.discard(input.actionId)),
	resolveUnknownAction: workProcedure
		.input(schema.workResolveUnknownActionRequestSchema)
		.output(schema.workActionSchema)
		.mutation(({ ctx, input }) => ctx.workApi.actions.resolveUnknown(input)),
	listJiraTransitions: workProcedure
		.input(schema.workJiraTransitionsRequestSchema)
		.output(schema.workJiraTransitionsResponseSchema)
		.query(({ ctx, input }) => ctx.workApi.listJiraTransitions(input)),
	linkTask: workProcedure
		.input(schema.workLinkTaskRequestSchema)
		.output(schema.workItemDetailResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.linkTask(input)),
	unlinkTask: workProcedure
		.input(schema.workUnlinkTaskRequestSchema)
		.output(schema.workItemDetailResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.unlinkTask(input)),
	buildTaskDraft: workProcedure
		.input(schema.workBuildTaskDraftRequestSchema)
		.output(schema.workTaskDraftSchema)
		.mutation(({ ctx, input }) => ctx.workApi.buildTaskDraft(input)),
	taskLinks: workProcedure
		.input(schema.workTaskLinksRequestSchema)
		.output(schema.workTaskLinksResponseSchema)
		.query(({ ctx, input }) => ctx.workApi.taskLinks(input.projectId)),
	feedback: workProcedure
		.input(schema.workFeedbackRequestSchema)
		.output(schema.workFeedbackResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.feedback(input)),
	addNoiseRule: workProcedure
		.input(schema.workAddNoiseRuleRequestSchema)
		.output(schema.workProfileResponseSchema)
		.mutation(({ ctx, input }) => ctx.workApi.addNoiseRule(input)),
	actionHistory: workProcedure
		.input(schema.workActionHistoryRequestSchema)
		.output(schema.workActionHistoryResponseSchema)
		.query(({ ctx, input }) => ctx.workApi.actionHistory(input)),
	deleteAllData: workProcedure
		.input(schema.workDeleteAllDataRequestSchema)
		.output(schema.workOkResponseSchema)
		.mutation(({ ctx }) => ctx.workApi.deleteAllData()),
});
