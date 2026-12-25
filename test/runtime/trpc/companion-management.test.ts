import { describe, expect, it, vi } from "vitest";
import { runtimeAppRouter } from "../../../src/trpc/app-router.js";
import type { RuntimeTrpcContext } from "../../../src/trpc/app-router-context.js";

function caller() {
	const enable = vi.fn(async (input: unknown) => input);
	const context = {
		companion: { enable },
		requestedProjectId: null,
		projectScope: null,
	} as unknown as RuntimeTrpcContext;
	return { runtime: runtimeAppRouter.createCaller(context).runtime, enable };
}

describe("companion management admission", () => {
	it("accepts a desktop-wide relay enable with no selected project or private-proxy placeholders", async () => {
		const { runtime, enable } = caller();
		const input = { transport: "relay" as const, generation: "observed" };
		expect(await runtime.companionEnable(input)).toEqual(input);
		expect(enable).toHaveBeenCalledExactlyOnceWith(input);
	});

	it("rejects project-bound or listener configuration fields on relay enable", async () => {
		const { runtime, enable } = caller();
		await expect(
			runtime.companionEnable({ transport: "relay", generation: "observed", projectId: "atlas" } as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			runtime.companionEnable({
				transport: "relay",
				generation: "observed",
				origin: "https://relay.invalid",
				port: 0,
			} as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			runtime.companionEnable({ transport: "unknown", generation: "observed" } as never),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(enable).not.toHaveBeenCalled();
	});

	it("keeps private-proxy access bound to a saved project and valid HTTPS listener port", async () => {
		const { runtime, enable } = caller();
		const input = {
			generation: "observed",
			origin: "https://companion.example.test",
			port: 43921,
			projectId: "atlas",
		};
		expect(await runtime.companionEnable(input)).toEqual(input);
		expect(enable).toHaveBeenCalledExactlyOnceWith(input);
		await expect(runtime.companionEnable({ ...input, projectId: "" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(runtime.companionEnable({ ...input, port: 0 })).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});
