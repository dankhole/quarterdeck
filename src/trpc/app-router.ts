// Defines the typed TRPC boundary between the browser and the local runtime.
// Keep request and response contracts plus project-scoped procedures here,
// and delegate domain behavior to runtime-api.ts and lower-level services.
import { type inferRouterInputs, type inferRouterOutputs, TRPCError } from "@trpc/server";
import { z } from "zod";
import {
	runtimeClearTrashRequestSchema,
	runtimeClearTrashResultSchema,
	runtimeConfigResponseSchema,
	runtimeConfigSaveRequestSchema,
	runtimeHookIngestRequestSchema,
	runtimeHookIngestResponseSchema,
	runtimeOpenFileRequestSchema,
	runtimeOpenFileResponseSchema,
	runtimeOpenProjectRequestSchema,
	runtimeOpenProjectResponseSchema,
	runtimePiModelsResponseSchema,
	runtimeProjectAddRequestSchema,
	runtimeProjectAddResponseSchema,
	runtimeProjectCheckAvailabilityRequestSchema,
	runtimeProjectDirectoryPickerResponseSchema,
	runtimeProjectLocateRequestSchema,
	runtimeProjectManagementResponseSchema,
	runtimeProjectRemoveRequestSchema,
	runtimeProjectRemoveResponseSchema,
	runtimeProjectRenameFolderRequestSchema,
	runtimeProjectRenameRequestSchema,
	runtimeProjectReorderRequestSchema,
	runtimeProjectReorderResponseSchema,
	runtimeProjectsResponseSchema,
	runtimeShellSessionStartRequestSchema,
	runtimeShellSessionStartResponseSchema,
	runtimeTaskConversationRequestSchema,
	runtimeTaskConversationResponseSchema,
	runtimeTaskLifecycleCommandSchema,
	runtimeTaskLifecycleGetRequestSchema,
	runtimeTaskLifecycleResultSchema,
	runtimeTaskSessionInputRequestSchema,
	runtimeTaskSessionInputResponseSchema,
	runtimeTaskSessionStopRequestSchema,
	runtimeTaskSessionStopResponseSchema,
} from "../core";
import { lspServerConfigSchema } from "../core/api/code-navigation";
import {
	projectOrganizationRequestSchema,
	projectOrganizationResponseSchema,
} from "../core/api/project-organization.js";
import { runtimeTaskUsageRequestSchema, runtimeTaskUsageResponseSchema } from "../core/api/task-usage";
import {
	taskWorkspacePreviewOpenResponseSchema,
	taskWorkspacePreviewRequestSchema,
	taskWorkspacePreviewStatusSchema,
} from "../core/api/task-workspace-preview";
import { runtimeUiPreferencesPatchSchema, runtimeUiPreferencesSchema } from "../core/api/ui-preferences.js";
import { APP_THEME_IDS } from "../core/app-themes.js";
import { runtimeCodexModelsResponseSchema } from "../core/codex-model-contracts";
import { checkLanguageServerCommand } from "../language-navigation/command";
import { toBrowserProjectSessionResponse, toBrowserSessionResponse } from "../server/runtime-state-messages";
import {
	optionalProjectProcedure,
	projectProcedure,
	savedProjectProcedure,
	scopedProjectProcedure,
	t,
} from "./app-router-init";
import { integrationsRouter } from "./integrations-router.js";
import { projectRouter } from "./project-procedures";
import { taskImagesRouter } from "./task-images-router";
import { workRouter } from "./work-router.js";

// Re-export context types for consumers.
export type { RuntimeTrpcContext, RuntimeTrpcProjectScope } from "./app-router-context";

// The HTTP admission boundary requires a desktop credential for every runtime.* route.
const companionProcedure = t.procedure.use(({ ctx, next }) => {
	if (!ctx.companion) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Companion unavailable." });
	return next({ ctx: { companion: ctx.companion } });
});
const companionChange = z.strictObject({ generation: z.string().min(1).max(128) });
// Relay grants desktop-wide access. Reject old listener and project-bound enable inputs.
const companionEnableSchema = companionChange.extend({ transport: z.literal("relay") });
const runtimeRouter = t.router({
	companionSetTheme: companionProcedure
		.input(z.enum(APP_THEME_IDS))
		.mutation(({ ctx, input }) => ctx.companion.setTheme(input)),
	companionStatus: companionProcedure.query(({ ctx }) => ctx.companion.status()),
	companionEnable: companionProcedure
		.input(companionEnableSchema)
		.mutation(({ ctx, input }) => ctx.companion.enable(input)),
	companionPair: companionProcedure.input(companionChange).mutation(({ ctx, input }) => ctx.companion.pair(input)),
	companionRevoke: companionProcedure.input(companionChange).mutation(({ ctx, input }) => ctx.companion.revoke(input)),
	companionDisable: companionProcedure
		.input(companionChange)
		.mutation(({ ctx, input }) => ctx.companion.disable(input)),
	getUiPreferences: t.procedure
		.output(runtimeUiPreferencesSchema)
		.query(({ ctx }) => ctx.runtimeApi.getUiPreferences()),
	patchUiPreferences: t.procedure
		.input(runtimeUiPreferencesPatchSchema)
		.output(runtimeUiPreferencesSchema)
		.mutation(({ ctx, input }) => ctx.runtimeApi.patchUiPreferences(input)),
	readTaskConversation: projectProcedure
		.input(runtimeTaskConversationRequestSchema)
		.output(runtimeTaskConversationResponseSchema)
		.query(({ ctx, input }) => ctx.runtimeApi.readTaskConversation(ctx.projectScope, input)),
	// Read only existing process state. Do not take a project resource lock or initialize a project
	// for an optional account lookup; the response is fenced against the current launch instead.
	readTaskUsage: scopedProjectProcedure
		.input(runtimeTaskUsageRequestSchema)
		.output(runtimeTaskUsageResponseSchema)
		.query(({ ctx, input }) => ctx.runtimeApi.readTaskUsage(ctx.projectScope, input)),
	checkLspCommand: t.procedure
		.input(
			z.object({
				command: lspServerConfigSchema.shape.command,
				env: lspServerConfigSchema.shape.env,
			}),
		)
		.output(z.object({ available: z.boolean(), message: z.string() }))
		.query(({ input }) => checkLanguageServerCommand(input.command, input.env)),
	piModels: projectProcedure
		.input(z.object({ cachedOnly: z.boolean().optional() }).optional())
		.output(runtimePiModelsResponseSchema)
		.query(({ ctx, input }) => ctx.runtimeApi.piModels(ctx.projectScope, input?.cachedOnly)),
	codexModels: optionalProjectProcedure
		.output(runtimeCodexModelsResponseSchema)
		.query(({ ctx }) => ctx.runtimeApi.codexModels(ctx.projectScope)),
	getConfig: t.procedure.output(runtimeConfigResponseSchema).query(async ({ ctx }) => {
		return await ctx.runtimeApi.loadConfig(ctx.projectScope);
	}),
	saveConfig: optionalProjectProcedure
		.input(runtimeConfigSaveRequestSchema)
		.output(runtimeConfigResponseSchema)
		.mutation(async ({ ctx, input }) => {
			// Only an intentionally unscoped save may target global settings alone.
			if (ctx.requestedProjectId !== null && ctx.projectScope?.projectId !== ctx.requestedProjectId) {
				throw new TRPCError({ code: "NOT_FOUND", message: "The requested project is no longer available." });
			}
			return await ctx.runtimeApi.saveConfig(ctx.projectScope, input);
		}),
	stopTaskSession: savedProjectProcedure
		.input(runtimeTaskSessionStopRequestSchema)
		.output(runtimeTaskSessionStopResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return toBrowserSessionResponse(await ctx.runtimeApi.stopTaskSession(ctx.projectScope, input));
		}),
	clearTrash: projectProcedure
		.input(runtimeClearTrashRequestSchema)
		.output(runtimeClearTrashResultSchema)
		.mutation(async ({ ctx, input }) =>
			toBrowserProjectSessionResponse(
				await ctx.runtimeApi.clearTrash(ctx.projectScope, input),
				ctx,
				ctx.projectScope.projectId,
			),
		),
	executeTaskLifecycle: scopedProjectProcedure
		.input(runtimeTaskLifecycleCommandSchema)
		.output(runtimeTaskLifecycleResultSchema)
		.mutation(async ({ ctx, input }) => {
			const execute = async () =>
				toBrowserProjectSessionResponse(
					await ctx.runtimeApi.executeTaskLifecycle(ctx.projectScope, input),
					ctx,
					ctx.projectScope.projectId,
				);
			return await ctx.runProjectOperation(ctx.projectScope, execute, { allowUnavailable: input.kind === "stop" });
		}),
	getTaskLifecycleOperation: savedProjectProcedure
		.input(runtimeTaskLifecycleGetRequestSchema)
		.output(runtimeTaskLifecycleResultSchema.nullable())
		.query(async ({ ctx, input }) => {
			const operation = await ctx.runtimeApi.getTaskLifecycleOperation(ctx.projectScope, input.operationId);
			return operation ? toBrowserProjectSessionResponse(operation, ctx, ctx.projectScope.projectId) : null;
		}),
	sendTaskSessionInput: projectProcedure
		.input(runtimeTaskSessionInputRequestSchema)
		.output(runtimeTaskSessionInputResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return toBrowserSessionResponse(await ctx.runtimeApi.sendTaskSessionInput(ctx.projectScope, input));
		}),
	startShellSession: projectProcedure
		.input(runtimeShellSessionStartRequestSchema)
		.output(runtimeShellSessionStartResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return toBrowserSessionResponse(await ctx.runtimeApi.startShellSession(ctx.projectScope, input));
		}),
	getTaskWorkspacePreview: projectProcedure
		.input(taskWorkspacePreviewRequestSchema)
		.output(taskWorkspacePreviewStatusSchema)
		.query(({ ctx, input }) => ctx.runtimeApi.getTaskWorkspacePreview(ctx.projectScope, input)),
	openTaskWorkspacePreview: projectProcedure
		.input(taskWorkspacePreviewRequestSchema)
		.output(taskWorkspacePreviewOpenResponseSchema)
		.mutation(({ ctx, input }) => ctx.runtimeApi.openTaskWorkspacePreview(ctx.projectScope, input)),
	openProject: projectProcedure
		.input(runtimeOpenProjectRequestSchema)
		.output(runtimeOpenProjectResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.runtimeApi.openProject(ctx.projectScope, input);
		}),
	setLogLevel: t.procedure
		.input(z.object({ level: z.enum(["debug", "info", "warn", "error"]) }))
		.output(z.object({ ok: z.boolean(), level: z.enum(["debug", "info", "warn", "error"]) }))
		.mutation(({ ctx, input }) => {
			return ctx.runtimeApi.setLogLevel(input.level);
		}),
	openFile: optionalProjectProcedure
		.input(runtimeOpenFileRequestSchema)
		.output(runtimeOpenFileResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.runtimeApi.openFile(ctx.projectScope, input);
		}),
});

const projectsRouter = t.router({
	rename: t.procedure
		.input(runtimeProjectRenameRequestSchema)
		.output(runtimeProjectManagementResponseSchema)
		.mutation(async ({ ctx, input }) =>
			toBrowserProjectSessionResponse(await ctx.projectsApi.renameProject(input), ctx, input.projectId),
		),
	locate: t.procedure
		.input(runtimeProjectLocateRequestSchema)
		.output(runtimeProjectManagementResponseSchema)
		.mutation(async ({ ctx, input }) =>
			toBrowserProjectSessionResponse(await ctx.projectsApi.locateProject(input), ctx, input.projectId),
		),
	renameFolder: t.procedure
		.input(runtimeProjectRenameFolderRequestSchema)
		.output(runtimeProjectManagementResponseSchema)
		.mutation(async ({ ctx, input }) =>
			toBrowserProjectSessionResponse(await ctx.projectsApi.renameProjectFolder(input), ctx, input.projectId),
		),
	checkAvailability: t.procedure
		.input(runtimeProjectCheckAvailabilityRequestSchema)
		.output(runtimeProjectManagementResponseSchema)
		.mutation(async ({ ctx, input }) =>
			toBrowserProjectSessionResponse(await ctx.projectsApi.checkProjectAvailability(input), ctx, input.projectId),
		),
	organize: t.procedure
		.input(projectOrganizationRequestSchema)
		.output(projectOrganizationResponseSchema)
		.mutation(async ({ ctx, input }) => ctx.projectsApi.organizeProjects(input)),
	list: t.procedure.output(runtimeProjectsResponseSchema).query(async ({ ctx }) => {
		return await ctx.projectsApi.listProjects(ctx.requestedProjectId);
	}),
	add: t.procedure
		.input(runtimeProjectAddRequestSchema)
		.output(runtimeProjectAddResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectsApi.addProject(ctx.requestedProjectId, input);
		}),
	remove: t.procedure
		.input(runtimeProjectRemoveRequestSchema)
		.output(runtimeProjectRemoveResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectsApi.removeProject(ctx.requestedProjectId, input);
		}),
	pickDirectory: t.procedure.output(runtimeProjectDirectoryPickerResponseSchema).mutation(async ({ ctx }) => {
		return await ctx.projectsApi.pickProjectDirectory(ctx.requestedProjectId);
	}),
	reorder: t.procedure
		.input(runtimeProjectReorderRequestSchema)
		.output(runtimeProjectReorderResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.projectsApi.reorderProjects(ctx.requestedProjectId, input);
		}),
});

const hooksRouter = t.router({
	ingest: t.procedure
		.input(runtimeHookIngestRequestSchema)
		.output(runtimeHookIngestResponseSchema)
		.mutation(async ({ ctx, input }) => {
			return await ctx.hooksApi.ingest(input);
		}),
});

export const runtimeAppRouter = t.router({
	runtime: runtimeRouter,
	project: projectRouter,
	projects: projectsRouter,
	taskImages: taskImagesRouter,
	integrations: integrationsRouter,
	work: workRouter,
	hooks: hooksRouter,
});

export type RuntimeAppRouter = typeof runtimeAppRouter;
export type RuntimeAppRouterInputs = inferRouterInputs<RuntimeAppRouter>;
export type RuntimeAppRouterOutputs = inferRouterOutputs<RuntimeAppRouter>;
