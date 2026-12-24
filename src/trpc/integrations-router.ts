import {
	runtimeIntegrationCredentialClearRequestSchema,
	runtimeIntegrationCredentialSetRequestSchema,
	runtimeIntegrationTestConnectionRequestSchema,
	runtimeIntegrationTestConnectionResponseSchema,
	runtimeJiraLinkPreviewRequestSchema,
	runtimeJiraLinkPreviewResponseSchema,
	runtimeProjectIntegrationSettingsResponseSchema,
	runtimeProjectIntegrationSettingsSaveRequestSchema,
	runtimePullRequestLinkPreviewRequestSchema,
	runtimePullRequestLinkPreviewResponseSchema,
	runtimeTaskIntegrationRefreshRequestSchema,
	runtimeTaskIntegrationStatusRequestSchema,
	runtimeTaskIntegrationStatusResponseSchema,
} from "../core/api/integrations.js";
import type { RuntimeTrpcContext } from "./app-router-context.js";
import { savedProjectProcedure, t } from "./app-router-init.js";

// Check saved-project admission without holding it across a host request or
// credential prompt. Durable settings saves re-enter admission for the local
// write; credential mutations use the saved-host guard and credential queue.
const detachedIntegrationProcedure = t.procedure
	.use(({ ctx, next }) => {
		const runProjectOperation: RuntimeTrpcContext["runProjectOperation"] = async (scope, operation, options) => {
			await ctx.runProjectOperation(scope, async () => {}, options);
			return await operation();
		};
		return next({ ctx: { runProjectOperation } });
	})
	.unstable_concat(savedProjectProcedure);

export const integrationsRouter = t.router({
	getSettings: detachedIntegrationProcedure
		.output(runtimeProjectIntegrationSettingsResponseSchema)
		.query(({ ctx }) => ctx.integrationsApi.getSettings(ctx.projectScope)),
	getTaskStatuses: detachedIntegrationProcedure
		.input(runtimeTaskIntegrationStatusRequestSchema)
		.output(runtimeTaskIntegrationStatusResponseSchema)
		.query(({ ctx, input }) => ctx.integrationsApi.getTaskStatuses(ctx.projectScope, input)),
	saveSettings: detachedIntegrationProcedure
		.input(runtimeProjectIntegrationSettingsSaveRequestSchema)
		.output(runtimeProjectIntegrationSettingsResponseSchema)
		.mutation(({ ctx, input }) => ctx.integrationsApi.saveSettings(ctx.projectScope, input)),
	setCredential: detachedIntegrationProcedure
		.input(runtimeIntegrationCredentialSetRequestSchema)
		.output(runtimeProjectIntegrationSettingsResponseSchema)
		.mutation(({ ctx, input }) => ctx.integrationsApi.setCredential(ctx.projectScope, input)),
	clearCredential: detachedIntegrationProcedure
		.input(runtimeIntegrationCredentialClearRequestSchema)
		.output(runtimeProjectIntegrationSettingsResponseSchema)
		.mutation(({ ctx, input }) => ctx.integrationsApi.clearCredential(ctx.projectScope, input)),
	testConnection: detachedIntegrationProcedure
		.input(runtimeIntegrationTestConnectionRequestSchema)
		.output(runtimeIntegrationTestConnectionResponseSchema)
		.mutation(({ ctx, input }) => ctx.integrationsApi.testConnection(ctx.projectScope, input)),
	previewPullRequestLink: detachedIntegrationProcedure
		.input(runtimePullRequestLinkPreviewRequestSchema)
		.output(runtimePullRequestLinkPreviewResponseSchema)
		.mutation(({ ctx, input }) => ctx.integrationsApi.previewPullRequestLink(ctx.projectScope, input)),
	previewJiraLink: detachedIntegrationProcedure
		.input(runtimeJiraLinkPreviewRequestSchema)
		.output(runtimeJiraLinkPreviewResponseSchema)
		.mutation(({ ctx, input }) => ctx.integrationsApi.previewJiraLink(ctx.projectScope, input)),
	refreshTask: detachedIntegrationProcedure
		.input(runtimeTaskIntegrationRefreshRequestSchema)
		.output(runtimeTaskIntegrationStatusResponseSchema)
		.mutation(({ ctx, input }) => ctx.integrationsApi.refreshTask(ctx.projectScope, input)),
});
