import { z } from "zod";

const nonNegativeInteger = z.number().int().nonnegative();
const positiveInteger = z.number().int().positive();

const piContextSchema = z.strictObject({
	tokens: nonNegativeInteger,
	window: positiveInteger,
});
const piSessionTokensSchema = z.strictObject({ input: nonNegativeInteger, output: nonNegativeInteger });

export const piUsageObservationSchema = z.strictObject({
	sequence: positiveInteger,
	context: piContextSchema.nullable(),
	tokens: piSessionTokensSchema.nullable(),
});
export type PiUsageObservation = z.infer<typeof piUsageObservationSchema>;

const piTaskUsageSchema = z.object({
	agent: z.literal("pi"),
	context: piContextSchema.nullable(),
	tokens: piSessionTokensSchema.nullable(),
	observedAt: nonNegativeInteger.nullable(),
});
export type PiTaskUsage = z.infer<typeof piTaskUsageSchema>;

const codexAccountQuotaSchema = z.object({
	state: z.enum(["available", "stale", "unavailable"]),
	observedAt: nonNegativeInteger.nullable(),
	windows: z.array(
		z.object({
			usedPercent: z.number().min(0).max(100),
			durationMinutes: positiveInteger.optional(),
			resetsAt: positiveInteger.optional(),
		}),
	),
});
export type CodexAccountQuota = z.infer<typeof codexAccountQuotaSchema>;

export const runtimeTaskUsageRequestSchema = z.strictObject({
	taskId: z.string().trim().min(1),
	sessionInstanceId: z.string().trim().min(1),
	includeCodexQuota: z.boolean().optional(),
});

export type RuntimeTaskUsageRequest = z.infer<typeof runtimeTaskUsageRequestSchema>;

export const runtimeTaskUsageResponseSchema = z.discriminatedUnion("agent", [
	piTaskUsageSchema,
	z.object({ agent: z.literal("codex"), quota: codexAccountQuotaSchema.nullable() }),
	z.object({ agent: z.literal("claude") }),
	z.object({ agent: z.null() }),
]);
export type RuntimeTaskUsageResponse = z.infer<typeof runtimeTaskUsageResponseSchema>;
