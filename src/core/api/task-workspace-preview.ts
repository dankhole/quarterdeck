import { z } from "zod";

export const taskWorkspacePreviewRequestSchema = z
	.object({
		taskId: z.string().min(1),
		sessionInstanceId: z.string().min(1),
	})
	.strict();
export type TaskWorkspacePreviewRequest = z.infer<typeof taskWorkspacePreviewRequestSchema>;

export const taskWorkspacePreviewStatusSchema = z.discriminatedUnion("status", [
	z.object({ status: z.literal("unconfigured") }),
	z.object({ status: z.literal("waiting"), url: z.string() }),
	z.object({ status: z.literal("ready"), url: z.string() }),
	z.object({ status: z.literal("unavailable"), url: z.string().optional(), error: z.string() }),
]);
export type TaskWorkspacePreviewStatus = z.infer<typeof taskWorkspacePreviewStatusSchema>;

export const taskWorkspacePreviewOpenResponseSchema = z.discriminatedUnion("ok", [
	z.object({ ok: z.literal(true) }),
	z.object({ ok: z.literal(false), error: z.string() }),
]);
export type TaskWorkspacePreviewOpenResponse = z.infer<typeof taskWorkspacePreviewOpenResponseSchema>;
