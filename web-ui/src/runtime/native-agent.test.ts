// @vitest-environment node

import { describe, expect, it } from "vitest";
import { getTaskAgentNavbarHint } from "@/runtime/native-agent";
import { createSelectedAgentRuntimeConfigResponse, createTestAgentDef } from "@/test-utils/runtime-config-factory";

const ready = createSelectedAgentRuntimeConfigResponse("codex");
const missing = createTestAgentDef("codex", { installed: false, configured: true, status: "missing" });
const fallback = { ownership: "owned", source: "fallback", failureReason: "capture_timeout" } as const;

describe("runtime environment hint", () => {
	it("stays quiet while loading, navigating or ready", () => {
		expect(getTaskAgentNavbarHint(null)).toBeUndefined();
		expect(getTaskAgentNavbarHint(ready)).toBeUndefined();
		expect(
			getTaskAgentNavbarHint({ ...ready, agents: [missing] }, { shouldUseNavigationPath: true }),
		).toBeUndefined();
	});
	it("names the unavailable selection without implying the settings disappeared", () => {
		expect(getTaskAgentNavbarHint({ ...ready, agents: [missing] })).toBe("Codex unavailable");
		expect(getTaskAgentNavbarHint({ ...ready, agents: [missing, createTestAgentDef("claude")] })).toBe(
			"Codex unavailable",
		);
		expect(getTaskAgentNavbarHint({ ...ready, agents: [{ ...missing, status: "upgrade_required" }] })).toBe(
			"Codex version unsupported",
		);
		expect(getTaskAgentNavbarHint({ ...ready, agents: [] })).toBe("No agents available");
	});
	it("checks the remembered new-task choice before the setup fallback", () => {
		const config = { ...ready, agents: [missing, createTestAgentDef("pi", { configured: false })] };
		expect(getTaskAgentNavbarHint(config, { rememberedAgentId: "pi" })).toBeUndefined();
		const piUnavailable = {
			...ready,
			agents: [
				...ready.agents,
				createTestAgentDef("pi", { configured: false, status: "missing", installed: false }),
			],
		};
		expect(getTaskAgentNavbarHint(piUnavailable, { rememberedAgentId: "pi" })).toBe("Pi unavailable");
	});
	it("reports the shell failure even when fallback discovers agents, but not for an attached CLI", () => {
		expect(getTaskAgentNavbarHint(ready, { environment: fallback })).toBe("Shell import timed out");
		expect(getTaskAgentNavbarHint(ready, { environment: { ...fallback, failureReason: "capture_failed" } })).toBe(
			"Shell import failed",
		);
		expect(getTaskAgentNavbarHint(ready, { environment: { ...fallback, ownership: "attached" } })).toBeUndefined();
	});
});
