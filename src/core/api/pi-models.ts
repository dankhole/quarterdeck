import { z } from "zod";

/** Metadata only: never send native model objects, credentials, headers, or endpoint URLs to clients. */
export const runtimePiModelSchema = z.object({
	provider: z
		.string()
		.min(1)
		.max(128)
		.regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
	id: z
		.string()
		.min(1)
		.max(256)
		.regex(/^[a-zA-Z0-9@~][a-zA-Z0-9._:/@~+-]*$/),
});
export type RuntimePiModel = z.infer<typeof runtimePiModelSchema>;

/** Native Pi `--thinking` levels; Pi clamps unsupported levels for the selected model. */
export const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const runtimePiThinkingLevelSchema = z.enum(PI_THINKING_LEVELS);
export type RuntimePiThinkingLevel = z.infer<typeof runtimePiThinkingLevelSchema>;

export const runtimePiCatalogModelSchema = runtimePiModelSchema.extend({
	// Missing or unrecognized metadata must not make an otherwise usable catalog unavailable.
	thinkingLevels: z.array(runtimePiThinkingLevelSchema).max(PI_THINKING_LEVELS.length).optional().catch(undefined),
	// Effective Pi thinking when this model is picked explicitly, without a scope suffix.
	defaultThinkingLevel: runtimePiThinkingLevelSchema.optional().catch(undefined),
});
export type RuntimePiCatalogModel = z.infer<typeof runtimePiCatalogModelSchema>;

export const runtimePiModelsResponseSchema = z.object({
	models: z.array(runtimePiCatalogModelSchema),
	// Fresh discovery only: effective Pi defaults with neither model nor thinking explicitly picked.
	defaultModel: runtimePiModelSchema.optional().catch(undefined),
	defaultThinkingLevel: runtimePiThinkingLevelSchema.optional().catch(undefined),
	unavailableReason: z.string().optional(),
	usingCachedModels: z.literal(true).optional(),
});
export type RuntimePiModelsResponse = z.infer<typeof runtimePiModelsResponseSchema>;
