import { describe, expect, it, vi } from "vitest";
import {
	type MobileLaunchCatalogSource,
	mobileLaunchChoiceSchema,
	projectMobileSavedLaunch,
	readMobileLaunchCatalog,
	resolveMobileLaunchChoice,
} from "../../../src/companion/mobile-launch-options";
import type { RuntimeBoardCard } from "../../../src/core/api/board";

const scope = { projectId: "project-a", projectPath: "/workspace/a" };
const source: MobileLaunchCatalogSource = {
	getDefaultAgentId: vi.fn(async () => "claude" as const),
	codexModels: vi.fn(async () => ({
		models: [
			{
				id: "internal-a",
				model: "model-a",
				displayName: "A",
				isDefault: true,
				defaultReasoningEffort: "medium",
				supportedReasoningEfforts: [
					{ reasoningEffort: "low", description: "Quick" },
					{ reasoningEffort: "high", description: "Deep" },
				],
			},
			{
				id: "internal-b",
				model: "model-b",
				displayName: "B",
				isDefault: false,
				defaultReasoningEffort: "medium",
				supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Balanced" }],
			},
		],
	})),
	piModels: vi.fn(async () => ({
		models: [
			{ provider: "one", id: "same", thinkingLevels: ["low", "high"] as Array<"low" | "high"> },
			{ provider: "two", id: "same", thinkingLevels: ["off"] as Array<"off"> },
		],
		defaultModel: { provider: "one", id: "same" },
		defaultThinkingLevel: "low" as const,
	})),
};

describe("mobile launch choices", () => {
	it("rejects extra fields and provider on non-Pi requests", () => {
		expect(
			mobileLaunchChoiceSchema.safeParse({ agentId: "codex", model: "model-a", command: "anything" }).success,
		).toBe(false);
		expect(mobileLaunchChoiceSchema.safeParse({ agentId: "claude", provider: "one" }).success).toBe(false);
	});
	it("uses bounded static Claude aliases and supported effort levels", async () => {
		const catalog = await readMobileLaunchCatalog(source, scope, "claude");
		expect(catalog?.models.some(({ id }) => id === "sonnet")).toBe(true);
		expect(resolveMobileLaunchChoice({ agentId: "claude", model: "sonnet", thinking: "high" }, catalog)).toEqual({
			agentId: "claude",
			claudeOptions: { model: "sonnet", effort: "high" },
		});
		expect(() => resolveMobileLaunchChoice({ agentId: "claude", model: "fabricated" }, catalog)).toThrow();
		expect(() => resolveMobileLaunchChoice({ agentId: "claude", thinking: "ultra" }, catalog)).toThrow();
	});
	it("uses Codex CLI model identity, not internal id, and model-specific effort", async () => {
		const catalog = await readMobileLaunchCatalog(source, scope, "codex");
		expect(catalog?.levels).toEqual(["low", "high"]);
		expect(catalog?.models[0].isDefault).toBe(true);
		expect(catalog?.defaultThinking).toBeUndefined(); // Not listed for this model.
		expect(catalog?.models[1].defaultThinking).toBe("medium");
		expect(resolveMobileLaunchChoice({ agentId: "codex", model: "model-b", thinking: "medium" }, catalog)).toEqual({
			agentId: "codex",
			codexOptions: { model: "model-b", reasoningEffort: "medium" },
		});
		expect(() =>
			resolveMobileLaunchChoice({ agentId: "codex", model: "model-b", thinking: "high" }, catalog),
		).toThrow();
		expect(() => resolveMobileLaunchChoice({ agentId: "codex", model: "internal-a" }, catalog)).toThrow();
		expect(resolveMobileLaunchChoice({ agentId: "codex" }, null)).toEqual({ agentId: "codex" });
		expect(() => resolveMobileLaunchChoice({ agentId: "codex", model: "model-a" }, null)).toThrow();
	});
	it("keeps Pi provider/model pairs distinct and forbids unsupported combinations", async () => {
		const catalog = await readMobileLaunchCatalog(source, scope, "pi", true);
		expect(source.piModels).toHaveBeenCalledWith(scope, true);
		expect(catalog?.models.filter((model) => model.isDefault).map((model) => model.provider)).toEqual(["one"]);
		expect(catalog?.defaultThinking).toBe("low");
		expect(
			resolveMobileLaunchChoice({ agentId: "pi", model: "same", provider: "two", thinking: "off" }, catalog),
		).toEqual({ agentId: "pi", piOptions: { model: { provider: "two", id: "same" }, thinkingLevel: "off" } });
		expect(() =>
			resolveMobileLaunchChoice({ agentId: "pi", model: "same", provider: "two", thinking: "high" }, catalog),
		).toThrow();
		expect(() => resolveMobileLaunchChoice({ agentId: "pi", model: "same", provider: "fake" }, catalog)).toThrow();
		expect(() => resolveMobileLaunchChoice({ agentId: "pi", provider: "one" }, catalog)).toThrow();
		expect(resolveMobileLaunchChoice({ agentId: "pi", thinking: "high" }, catalog)).toEqual({
			agentId: "pi",
			piOptions: { thinkingLevel: "high" },
		});
	});
	it("keeps cached Pi choices without previewing stale defaults", async () => {
		const cached = {
			...source,
			piModels: async () => ({
				usingCachedModels: true as const,
				models: [{ provider: "one", id: "same", defaultThinkingLevel: "low" as const }],
				defaultModel: { provider: "one", id: "same" },
				defaultThinkingLevel: "high" as const,
			}),
		};
		const catalog = await readMobileLaunchCatalog(cached, scope, "pi", true);
		expect(catalog?.models).toHaveLength(1);
		expect(catalog?.models[0].isDefault).toBeUndefined();
		expect(catalog?.models[0].defaultThinking).toBeUndefined();
		expect(catalog?.defaultThinking).toBeUndefined();
	});
	it("keeps late defaults reachable in bounded catalogs and rejects malformed advertised options", async () => {
		const codex = {
			...source,
			codexModels: async () => ({
				models: [
					...Array.from({ length: 128 }, (_, index) => ({
						id: `id-${index}`,
						model: `model-${index}`,
						displayName: `Model ${index}`,
						isDefault: false,
						defaultReasoningEffort: "low",
						supportedReasoningEfforts: [],
					})),
					{
						id: "default",
						model: "last",
						displayName: "Last",
						isDefault: true,
						defaultReasoningEffort: "low",
						supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Low" }],
					},
				],
			}),
		} satisfies MobileLaunchCatalogSource;
		const catalog = await readMobileLaunchCatalog(codex, scope, "codex");
		expect(catalog?.models).toHaveLength(128);
		expect(catalog?.models.at(-1)?.id).toBe("last");
		expect(resolveMobileLaunchChoice({ agentId: "codex", thinking: "low" }, catalog)).toEqual({
			agentId: "codex",
			codexOptions: { reasoningEffort: "low" },
		});
		expect(() =>
			resolveMobileLaunchChoice({ agentId: "codex", model: "last", thinking: "low" }, catalog),
		).not.toThrow();
		const invalid = {
			...source,
			codexModels: async () => ({
				models: [
					{
						id: "bad",
						model: "bad model",
						displayName: "Bad",
						isDefault: true,
						defaultReasoningEffort: "low",
						supportedReasoningEfforts: [],
					},
				],
			}),
		} satisfies MobileLaunchCatalogSource;
		expect((await readMobileLaunchCatalog(invalid, scope, "codex"))?.models).toEqual([]);
	});
	it("uses desktop Pi fallback for missing metadata but preserves explicit empty levels and labels", async () => {
		const pi = {
			...source,
			piModels: async () => ({
				models: [
					{ provider: "one", id: "missing" },
					{ provider: "one", id: "empty", thinkingLevels: [] },
				],
				defaultModel: { provider: "one", id: "missing" },
			}),
		} satisfies MobileLaunchCatalogSource;
		const catalog = await readMobileLaunchCatalog(pi, scope, "pi");
		expect(catalog?.models[0]).toMatchObject({
			label: "missing",
			levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
		});
		expect(catalog?.models[1]?.levels).toEqual([]);
		expect(catalog?.levels).toEqual(catalog?.models[0]?.levels);
		expect(() =>
			resolveMobileLaunchChoice({ agentId: "pi", provider: "one", model: "empty", thinking: "low" }, catalog),
		).toThrow();
	});
	it("projects only saved launch choices; never asserts a running effective model", () => {
		const card = {
			agentId: "pi",
			piOptions: { model: { provider: "one", id: "same" }, thinkingLevel: "low" },
		} as RuntimeBoardCard;
		expect(projectMobileSavedLaunch(card)).toEqual({
			agentId: "pi",
			provider: "one",
			model: "same",
			thinking: "low",
		});
		expect(projectMobileSavedLaunch({ agentId: "codex" } as RuntimeBoardCard)).toEqual({ agentId: "codex" });
		expect(projectMobileSavedLaunch({} as RuntimeBoardCard)).toBeUndefined();
		expect(
			projectMobileSavedLaunch({
				agentId: "pi",
				piOptions: { model: { provider: "one", id: "x".repeat(300) }, thinkingLevel: "high" },
			} as RuntimeBoardCard),
		).toEqual({ agentId: "pi", thinking: "high" });
		expect(
			projectMobileSavedLaunch({
				agentId: "codex",
				codexOptions: { model: "x".repeat(300), reasoningEffort: "low" },
			} as RuntimeBoardCard),
		).toEqual({ agentId: "codex", thinking: "low" });
	});
});
