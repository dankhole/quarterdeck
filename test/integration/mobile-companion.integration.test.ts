import { once } from "node:events";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { initGitRepository } from "../utilities/git-env";
import { getAvailablePort, startQuarterdeckServer } from "../utilities/integration-server";
import { useProcessTestBudget } from "../utilities/process-test-budget";
import { createTempDir } from "../utilities/temp-dir";
import { requestJson } from "../utilities/trpc-request";

useProcessTestBudget();

it("persists the switch across isolated restarts; stale Settings drafts cannot change it", async () => {
	const root = createTempDir("quarterdeck-companion-relay-");
	const cwd = join(root.path, "Synthetic-board");
	const homeDir = join(root.path, "home");
	let server: Awaited<ReturnType<typeof startQuarterdeckServer>> | undefined;
	let attempts = 0;
	const offlineRelay = createServer((socket) => {
		attempts++;
		socket.destroy();
	});
	try {
		offlineRelay.listen(0, "127.0.0.1");
		await once(offlineRelay, "listening");
		const address = offlineRelay.address();
		if (!address || typeof address === "string") throw Error("Missing fixture port");
		vi.stubEnv("QUARTERDECK_PHONE_ORIGIN", "https://phone.invalid");
		vi.stubEnv("QUARTERDECK_RELAY_ORIGIN", `https://127.0.0.1:${address.port}`);
		mkdirSync(cwd);
		initGitRepository(cwd);
		const launch = async () => await startQuarterdeckServer({ cwd, homeDir, port: await getAvailablePort() });
		server = await launch();
		const desktop = () => {
			if (!server) throw Error("Runtime not started");
			return { baseUrl: new URL(server.runtimeUrl).origin, headers: server.browserHeaders };
		};
		const status = () =>
			requestJson<{ generation: string; preferenceGeneration: string; enabled: boolean }>({
				...desktop(),
				procedure: "runtime.companionStatus",
				type: "query",
			});
		const mutate = (name: string, payload: Record<string, unknown>) =>
			requestJson({ ...desktop(), procedure: `runtime.${name}`, type: "mutation", payload });
		const initial = await status();
		expect(initial).toMatchObject({
			status: 200,
			payload: { enabled: false, relayAvailable: false, readiness: "off" },
		});
		expect(attempts).toBe(0);
		const generation = initial.payload.preferenceGeneration;
		for (const legacy of [
			{ origin: "https://phone.invalid", port: 43921, projectId: "saved" },
			{ transport: "serve" },
			{ transport: "relay", projectId: "saved" },
		]) {
			expect((await mutate("companionEnable", { generation, ...legacy })).status).toBe(400);
		}
		expect(await mutate("companionEnable", { generation, transport: "relay" })).toMatchObject({
			status: 200,
			payload: { enabled: true, paired: false },
		});
		await vi.waitFor(() => expect(attempts).toBeGreaterThan(0));
		expect((await mutate("saveConfig", { groupBranchesByFolder: true, remoteCompanionEnabled: false })).status).toBe(
			200,
		);
		await server.stop();
		const previous = attempts;
		server = await launch();
		// No status query or settings view is needed for the first readiness attempt.
		await vi.waitFor(() => expect(attempts).toBeGreaterThan(previous));
		const after = await status();
		expect(after).toMatchObject({ status: 200, payload: { enabled: true, paired: false, relayAvailable: false } });
		expect(after.payload).not.toHaveProperty("projectId");
		expect(after.payload).not.toHaveProperty("port");
		expect((await mutate("companionDisable", { generation })).status).not.toBe(200);
		expect(await mutate("companionDisable", { generation: after.payload.preferenceGeneration })).toMatchObject({
			status: 200,
			payload: { enabled: false },
		});
		expect((await mutate("saveConfig", { groupBranchesByFolder: false, remoteCompanionEnabled: true })).status).toBe(
			200,
		);
		const config = JSON.parse(readFileSync(join(homeDir, ".quarterdeck", "config.json"), "utf8"));
		expect(config.remoteCompanionEnabled).toBe(false);
		expect(Object.keys(config).filter((key) => /companion|relay|phone|pair|grant/i.test(key))).toEqual([
			"remoteCompanionEnabled",
		]);
	} finally {
		await server?.stop();
		await new Promise<void>((resolve) => offlineRelay.close(() => resolve()));
		root.cleanup();
		vi.unstubAllEnvs();
	}
});
