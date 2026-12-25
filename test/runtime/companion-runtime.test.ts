import { afterEach, describe, expect, it, vi } from "vitest";
import { RelayGateway } from "../../src/companion/relay-gateway";
import { createCompanionRuntime } from "../../src/companion/runtime";

function fixture(subscribeMobileChanges?: (notify: () => void) => () => void) {
	const deps = {
		loadProject: vi.fn(async () => null),
		listProjects: vi.fn(async () => []),
		runProjectOperation: async <T>(_scope: unknown, work: () => Promise<T>) => work(),
		loadState: vi.fn(),
		boardCommands: { execute: vi.fn() },
		lifecycle: { execute: vi.fn() },
		getTerminalManager: vi.fn(),
		sendInput: vi.fn(),
		isClosing: vi.fn(() => false),
		subscribeMobileChanges,
	} as unknown as Parameters<typeof createCompanionRuntime>[0];
	return createCompanionRuntime(deps);
}

afterEach(() => vi.unstubAllEnvs());

describe("relay-only companion runtime", () => {
	it("wires runtime-owned change hints to the relay and detaches on shutdown", async () => {
		let notify: (() => void) | undefined;
		const unsubscribe = vi.fn();
		const subscribe = vi.fn((callback: () => void) => {
			notify = callback;
			return unsubscribe;
		});
		const relayNotify = vi.spyOn(RelayGateway.prototype, "notifyMobileChange");
		try {
			const runtime = fixture(subscribe);
			expect(subscribe).toHaveBeenCalledOnce();
			notify?.();
			expect(relayNotify).toHaveBeenCalledOnce();
			await runtime.shutdown();
			expect(unsubscribe).toHaveBeenCalledOnce();
		} finally {
			relayNotify.mockRestore();
		}
	});

	it("rejects unavailable relay configuration and does not enable a listener or bind a project", async () => {
		const runtime = fixture();
		try {
			const initial = runtime.management.status();
			expect(initial).toMatchObject({ enabled: false, relayAvailable: false });
			expect(initial).not.toHaveProperty("port");
			expect(initial).not.toHaveProperty("projectId");
			await expect(
				runtime.management.enable({ generation: initial.generation, transport: "relay" }),
			).rejects.toThrow("Relay origins are not configured");
			expect(runtime.management.status().enabled).toBe(false);
		} finally {
			await runtime.shutdown();
		}
	});

	it("serializes competing enable requests and fences stale generations", async () => {
		vi.stubEnv("QUARTERDECK_PHONE_ORIGIN", "https://phone.example");
		vi.stubEnv("QUARTERDECK_RELAY_ORIGIN", "https://relay.example");
		const runtime = fixture();
		try {
			const initial = runtime.management.status();
			await expect(
				runtime.management.enable({ generation: initial.generation, transport: "serve" } as never),
			).rejects.toThrow("Unsupported companion transport");
			await expect(
				runtime.management.enable({
					generation: initial.generation,
					transport: "relay",
					projectId: "saved",
				} as never),
			).rejects.toThrow("Unsupported companion transport");
			expect(runtime.management.status().generation).toBe(initial.generation);
			const input = { generation: initial.generation, transport: "relay" as const };
			const results = await Promise.allSettled([runtime.management.enable(input), runtime.management.enable(input)]);
			expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
			const active = runtime.management.status();
			expect(active).toMatchObject({
				enabled: true,
				transport: "relay",
				origin: "https://phone.example",
				relayAvailable: true,
			});
			expect(active).not.toHaveProperty("port");
			expect(active).not.toHaveProperty("projectId");
			await expect(runtime.management.revoke(input)).rejects.toThrow();
			await expect(runtime.management.disable(input)).rejects.toThrow();
			await expect(runtime.management.disable({ generation: active.generation })).resolves.toMatchObject({
				enabled: false,
			});
		} finally {
			await runtime.shutdown();
		}
	});

	it.each([
		"https://phone.example/",
		"http://relay.example",
		"https://relay.example/not-an-origin",
		"https://user@relay.example",
	])("rejects invalid operator relay origin %s", async (origin) => {
		vi.stubEnv("QUARTERDECK_PHONE_ORIGIN", "https://phone.example");
		vi.stubEnv("QUARTERDECK_RELAY_ORIGIN", origin);
		const runtime = fixture();
		try {
			expect(runtime.management.status().relayAvailable).toBe(false);
			await expect(
				runtime.management.enable({ generation: runtime.management.status().generation, transport: "relay" }),
			).rejects.toThrow();
		} finally {
			await runtime.shutdown();
		}
	});
});
