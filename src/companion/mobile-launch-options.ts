import { z } from "zod";
import {
	CLAUDE_EFFORT_LEVELS,
	CLAUDE_MODEL_CHOICES,
	type RuntimeBoardCard,
	runtimeClaudeOptionsSchema,
	runtimeCodexOptionsSchema,
	runtimePiOptionsSchema,
} from "../core/api/board.js";
import type { RuntimePiModelsResponse } from "../core/api/pi-models.js";
import { PI_THINKING_LEVELS } from "../core/api/pi-models.js";
import type { RuntimeProjectBoardCommand } from "../core/api/project-board-command.js";
import type { RuntimeCodexModelsResponse } from "../core/codex-model-contracts.js";
import type { RuntimeTrpcProjectScope } from "../trpc/app-router-context.js";

const token = z.string().min(1).max(256);
/** Only advertised, bounded selections may be sent to the launch adapter. Omitted fields inherit native defaults. */
export const mobileLaunchChoiceSchema = z.discriminatedUnion("agentId", [
	z.strictObject({ agentId: z.literal("claude"), model: token.optional(), thinking: token.optional() }),
	z.strictObject({ agentId: z.literal("codex"), model: token.optional(), thinking: token.optional() }),
	z.strictObject({
		agentId: z.literal("pi"),
		model: token.optional(),
		provider: token.optional(),
		thinking: token.optional(),
	}),
]);
export type MobileLaunchChoice = z.infer<typeof mobileLaunchChoiceSchema>;

export const mobileLaunchCatalogSchema = z.strictObject({
	agentId: z.enum(["claude", "codex", "pi"]),
	models: z
		.array(
			z.strictObject({
				id: token,
				provider: token.optional(),
				label: z.string().max(256),
				isDefault: z.literal(true).optional(),
				/** Thinking inherited when this model is explicitly selected. */
				defaultThinking: token.optional(),
				levels: z.array(token).max(7),
			}),
		)
		.max(128),
	/** Thinking inherited when neither choice is pinned. */
	defaultThinking: token.optional(),
	/** Levels of the known default model; empty if that model cannot be established. */
	levels: z.array(token).max(7),
});
export type MobileLaunchCatalog = z.infer<typeof mobileLaunchCatalogSchema>;
export type MobileLaunchAgentId = MobileLaunchChoice["agentId"];

/** Codex passive reads must NOT call runtimeApi.codexModels: a cache miss launches app-server. */
export interface MobileLaunchCatalogSource {
	/** Project-scoped configured default; no provider launch or catalog discovery. */
	getDefaultAgentId(scope: RuntimeTrpcProjectScope): Promise<MobileLaunchAgentId>;
	codexModels(scope: RuntimeTrpcProjectScope, explicit: boolean): Promise<RuntimeCodexModelsResponse | null>;
	piModels(scope: RuntimeTrpcProjectScope, explicit: boolean): Promise<RuntimePiModelsResponse | null>;
}

function bounded<T>(items: readonly T[], defaultItem?: T): T[] {
	const visible = items.slice(0, 128);
	if (defaultItem && !visible.includes(defaultItem)) visible[127] = defaultItem;
	return visible;
}

function validLevels(levels: readonly string[], agentId: "codex" | "pi"): string[] {
	const schema =
		agentId === "codex"
			? runtimeCodexOptionsSchema.shape.reasoningEffort
			: runtimePiOptionsSchema.shape.thinkingLevel;
	return levels.filter((level) => schema.safeParse(level).success).slice(0, 7);
}

function thinkingPreview(levels: readonly string[], level?: string) {
	return level && levels.includes(level) ? { defaultThinking: level } : {};
}

function savedToken(value: string | undefined): string | undefined {
	return token.safeParse(value).success ? value : undefined;
}

export async function readMobileLaunchCatalog(
	source: MobileLaunchCatalogSource,
	scope: RuntimeTrpcProjectScope,
	agentId: MobileLaunchAgentId,
	explicit = false,
): Promise<MobileLaunchCatalog | null> {
	if (agentId === "claude")
		return {
			agentId,
			models: CLAUDE_MODEL_CHOICES.map(({ value, label }) => ({
				id: value,
				label,
				levels: [...CLAUDE_EFFORT_LEVELS],
			})),
			levels: [...CLAUDE_EFFORT_LEVELS],
		};
	if (agentId === "codex") {
		const response = await source.codexModels(scope, explicit);
		if (!response) return null;
		const available = response.models.filter(
			(model) => runtimeCodexOptionsSchema.shape.model.safeParse(model.model).success,
		);
		const defaultModel = available.find((model) => model.isDefault);
		const models = bounded(available, defaultModel).map((model) => {
			const levels = validLevels(
				model.supportedReasoningEfforts.map(({ reasoningEffort }) => reasoningEffort),
				"codex",
			);
			return {
				id: model.model,
				label: model.displayName.slice(0, 256),
				levels,
				...(model === defaultModel && { isDefault: true as const }),
				...thinkingPreview(levels, model.defaultReasoningEffort),
			};
		});
		const levels = models.find((model) => model.isDefault)?.levels ?? [];
		return { agentId, models, levels, ...thinkingPreview(levels, defaultModel?.defaultReasoningEffort) };
	}
	const response = await source.piModels(scope, explicit);
	if (!response) return null;
	const available = response.models.filter((model) => runtimePiOptionsSchema.shape.model.safeParse(model).success);
	// Cached models can remain selectable without claiming their old defaults are current.
	const fresh = !response.usingCachedModels && !response.unavailableReason;
	const defaultModel =
		fresh &&
		response.defaultModel &&
		available.find(
			(model) => model.provider === response.defaultModel?.provider && model.id === response.defaultModel.id,
		);
	const models = bounded(available, defaultModel || undefined).map((model) => {
		const levels = validLevels(model.thinkingLevels ?? PI_THINKING_LEVELS, "pi");
		return {
			id: model.id,
			provider: model.provider,
			label: model.id.slice(0, 256),
			levels,
			...(model === defaultModel && { isDefault: true as const }),
			...(fresh && thinkingPreview(levels, model.defaultThinkingLevel)),
		};
	});
	const levels = models.find((model) => model.isDefault)?.levels ?? [];
	return { agentId, models, levels, ...thinkingPreview(levels, response.defaultThinkingLevel) };
}

export type MobileBoardLaunchOptions = Pick<
	Extract<RuntimeProjectBoardCommand, { kind: "create_task" }>,
	"agentId" | "claudeOptions" | "codexOptions" | "piOptions"
>;
/** Explicit choices are checked against the trusted project-scoped catalog, not merely CLI token syntax. */
export function resolveMobileLaunchChoice(
	choice: MobileLaunchChoice,
	catalog: MobileLaunchCatalog | null,
): MobileBoardLaunchOptions {
	// Selecting only the agent inherits its native defaults; never require a provider lookup for that.
	if (!choice.model && !choice.thinking && !("provider" in choice && choice.provider))
		return { agentId: choice.agentId };
	if (!catalog || catalog.agentId !== choice.agentId) throw new Error("Model choices are unavailable.");
	const chosen = choice.model
		? catalog.models.find(
				(model) => model.id === choice.model && (choice.agentId !== "pi" || model.provider === choice.provider),
			)
		: undefined;
	if (choice.model && !chosen) throw new Error("Unknown model choice.");
	if (choice.agentId === "pi" && Boolean(choice.model) !== Boolean(choice.provider))
		throw new Error("Model provider is required.");
	const levels = chosen?.levels ?? catalog.levels;
	if (choice.thinking && !levels.includes(choice.thinking)) throw new Error("Unsupported thinking level for model.");
	if (choice.agentId === "claude")
		return {
			agentId: "claude",
			claudeOptions: runtimeClaudeOptionsSchema.parse({ model: choice.model, effort: choice.thinking }),
		};
	if (choice.agentId === "codex")
		return {
			agentId: "codex",
			codexOptions: runtimeCodexOptionsSchema.parse({ model: choice.model, reasoningEffort: choice.thinking }),
		};
	return {
		agentId: "pi",
		piOptions: runtimePiOptionsSchema.parse({
			model: choice.model && choice.provider ? { id: choice.model, provider: choice.provider } : undefined,
			thinkingLevel: choice.thinking,
		}),
	};
}

/** A saved launch preference, never evidence of a live provider's current model. */
export function projectMobileSavedLaunch(card: RuntimeBoardCard): MobileLaunchChoice | undefined {
	if (card.agentId === "claude")
		return {
			agentId: "claude",
			...(savedToken(card.claudeOptions?.model) ? { model: card.claudeOptions?.model } : {}),
			...(savedToken(card.claudeOptions?.effort) ? { thinking: card.claudeOptions?.effort } : {}),
		};
	if (card.agentId === "codex")
		return {
			agentId: "codex",
			...(savedToken(card.codexOptions?.model) ? { model: card.codexOptions?.model } : {}),
			...(savedToken(card.codexOptions?.reasoningEffort) ? { thinking: card.codexOptions?.reasoningEffort } : {}),
		};
	if (card.agentId === "pi") {
		const model = card.piOptions?.model;
		return {
			agentId: "pi",
			...(model && savedToken(model.id) && savedToken(model.provider)
				? { model: model.id, provider: model.provider }
				: {}),
			...(savedToken(card.piOptions?.thinkingLevel) ? { thinking: card.piOptions?.thinkingLevel } : {}),
		};
	}
	return undefined;
}
