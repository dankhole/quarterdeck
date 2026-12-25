import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { initGitRepository } from "../utilities/git-env";
import { getAvailablePort, startQuarterdeckServer } from "../utilities/integration-server";
import { useProcessTestBudget } from "../utilities/process-test-budget";
import { createTempDir } from "../utilities/temp-dir";
import { requestJson } from "../utilities/trpc-request";

useProcessTestBudget();

it("admits only desktop-wide relay management, rejecting old private-proxy inputs", async () => {
	const root = createTempDir("quarterdeck-companion-relay-");
	const cwd = join(root.path, "Synthetic-board");
	let server: Awaited<ReturnType<typeof startQuarterdeckServer>> | undefined;
	vi.stubEnv("QUARTERDECK_PHONE_ORIGIN", "https://phone.example");
	vi.stubEnv("QUARTERDECK_RELAY_ORIGIN", "https://relay.example");
	try {
		mkdirSync(cwd);
		initGitRepository(cwd);
		server = await startQuarterdeckServer({ cwd, homeDir: join(root.path, "home"), port: await getAvailablePort() });
		const url = new URL(server.runtimeUrl);
		const desktop = { baseUrl: url.origin, headers: server.browserHeaders };
		const status = () =>
			requestJson<{ generation: string; enabled: boolean; transport?: "relay" }>({
				...desktop,
				procedure: "runtime.companionStatus",
				type: "query",
			});
		const initial = await status();
		expect(initial).toMatchObject({ status: 200, payload: { enabled: false, relayAvailable: true } });
		const manage = (name: "Enable" | "Disable", payload: Record<string, unknown>) =>
			requestJson({
				...desktop,
				procedure: `runtime.companion${name}`,
				type: "mutation",
				payload,
			});
		for (const oldInput of [
			{
				generation: initial.payload.generation,
				origin: "https://companion.example.test",
				port: 43921,
				projectId: "saved",
			},
			{
				generation: initial.payload.generation,
				transport: "serve",
				origin: "https://companion.example.test",
				port: 43921,
				projectId: "saved",
			},
			{ generation: initial.payload.generation, transport: "relay", projectId: "saved" },
		]) {
			expect((await manage("Enable", oldInput)).status).toBe(400);
		}
		const enabled = await manage("Enable", { generation: initial.payload.generation, transport: "relay" });
		expect(enabled).toMatchObject({
			status: 200,
			payload: { enabled: true, transport: "relay", origin: "https://phone.example" },
		});
		const active = await status();
		expect(active.payload).not.toHaveProperty("projectId");
		expect(active.payload).not.toHaveProperty("port");
		expect(active.payload.generation).not.toBe(initial.payload.generation);
		expect((await manage("Disable", { generation: initial.payload.generation })).status).not.toBe(200);
		expect(await manage("Disable", { generation: active.payload.generation })).toMatchObject({
			status: 200,
			payload: { enabled: false },
		});
	} finally {
		await server?.stop();
		root.cleanup();
		vi.unstubAllEnvs();
	}
});
