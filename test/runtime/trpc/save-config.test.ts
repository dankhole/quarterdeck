import { describe, expect, it, vi } from "vitest";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../../../src/trpc/app-router";
import { createDefaultMockConfig } from "../../utilities/runtime-config-factory";

function settingsCaller(requestedProjectId: string | null) {
	const saveConfig = vi.fn(async () => ({
		...createDefaultMockConfig({ projectConfigPath: null }),
		runtimePlatform: "other",
		runtimeCapabilities: { nativeUiAvailable: false, hostIntegrationMode: "unavailable" },
		effectiveCommand: null,
		detectedCommands: [],
		agents: [],
		llmConfigured: false,
		textGenerationAvailable: false,
	}));
	const context = {
		requestedProjectId,
		projectScope: null,
		runtimeApi: { saveConfig },
	} as unknown as RuntimeTrpcContext;
	return { caller: runtimeAppRouter.createCaller(context).runtime, saveConfig };
}

describe("Settings save scope", () => {
	it("rejects a removed project before any global or project save", async () => {
		const { caller, saveConfig } = settingsCaller("removed-project");
		await expect(caller.saveConfig({ workEnabled: true, defaultBaseRef: "main" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(saveConfig).not.toHaveBeenCalled();
	});

	it("permits an intentional global save with no requested project", async () => {
		const { caller, saveConfig } = settingsCaller(null);
		await caller.saveConfig({ workEnabled: false });
		expect(saveConfig).toHaveBeenCalledExactlyOnceWith(null, { workEnabled: false });
	});
});
