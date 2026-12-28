import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveTaskConversationLaunch } from "../../../src/conversation/task-conversation-profile.js";
import type { NativeTaskSessionProfileEnvironment } from "../../../src/terminal/index.js";
import { createTestTaskSessionSummary } from "../../utilities/task-session-factory.js";

const launchPath = resolve("synthetic-checkout");

describe.each(["claude", "codex"] as const)("%s launch profile identity", (agentId) => {
	const override = agentId === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
	const identity = { agentId, pid: 42, sessionInstanceId: "launch-1" };
	const summary = createTestTaskSessionSummary({ ...identity, sessionLaunchPath: launchPath });
	function launch(profileEnvironment: NativeTaskSessionProfileEnvironment) {
		return resolveTaskConversationLaunch(summary, {
			...identity,
			binary: agentId,
			launchOperationId: null,
			profileEnvironment,
		});
	}

	it.each([resolve("profile "), " relative profile ", " "])(
		"preserves literal path %j through root selection",
		(path) => {
			const profileRoot = resolve(launchPath, path);
			const historyRoots = (root: string) =>
				agentId === "claude" ? [join(root, "projects")] : [join(root, "sessions"), join(root, "archived_sessions")];
			expect(launch({ [override]: path, HOME: "" })).toMatchObject({
				profileRoot,
				trustedHistoryRoots: historyRoots(profileRoot),
			});
			const defaultRoot = join(profileRoot, `.${agentId}`);
			expect(launch({ HOME: path })).toMatchObject({
				profileRoot: defaultRoot,
				trustedHistoryRoots: historyRoots(defaultRoot),
			});
		},
	);

	it("rejects explicitly empty values instead of falling back to the checkout or another home", () => {
		expect(launch({ [override]: "", HOME: "another-home" })).toBeNull();
		expect(launch({ HOME: "" })).toBeNull();
	});
});
