import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { createCompanionRuntime } from "../../src/companion/runtime";

// Deliberately allow late open/close after terminate, to exercise generation fencing.
class Socket extends EventEmitter {
	terminate = vi.fn();
	readyState = 0;
}
function fixture(enabled = false, save = vi.fn(async (_enabled: boolean) => {})) {
	const sockets: Socket[] = [];
	const dial = vi.fn(() => {
		const socket = new Socket();
		sockets.push(socket);
		return socket as unknown as WebSocket;
	});
	const unsubscribe = vi.fn();
	const subscribe = vi.fn(() => unsubscribe);
	const runtime = createCompanionRuntime({
		preference: { enabled, save },
		relayDial: dial,
		loadProject: vi.fn(),
		listProjects: vi.fn(),
		runProjectOperation: vi.fn(),
		loadState: vi.fn(),
		boardCommands: { execute: vi.fn() },
		lifecycle: { execute: vi.fn() },
		getTerminalManager: vi.fn(),
		sendInput: vi.fn(),
		isClosing: () => false,
		subscribeMobileChanges: subscribe,
	});
	const m = runtime.management;
	const preference = () => ({ generation: m.status().preferenceGeneration });
	const enable = () => m.enable({ ...preference(), transport: "relay" });
	const disable = () => m.disable(preference());
	const succeed = async (socket: Socket) => {
		socket.emit("open");
		socket.emit("close", 1000);
		await vi.advanceTimersByTimeAsync(0);
	};
	return { ...runtime, m, preference, enable, disable, succeed, sockets, dial, save, subscribe, unsubscribe };
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubEnv("QUARTERDECK_PHONE_ORIGIN", "https://phone.example");
	vi.stubEnv("QUARTERDECK_RELAY_ORIGIN", "https://relay.example");
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe("runtime-owned relay preference", () => {
	it("is silent while off, even when polled, and detaches hints on shutdown", async () => {
		const f = fixture();
		expect(f.subscribe).toHaveBeenCalledOnce();
		for (let i = 0; i < 10; i++)
			expect(f.m.status()).toMatchObject({ enabled: false, readiness: "off", relayAvailable: false, paired: false });
		await expect(f.m.pair(f.m.status())).rejects.toThrow("not ready");
		await vi.advanceTimersByTimeAsync(300000);
		expect(f.dial).not.toHaveBeenCalled();
		await f.shutdown();
		expect(f.unsubscribe).toHaveBeenCalledOnce();
	});
	it("starts from a saved opt-in without Settings, retries with backoff, and rechecks without rooms", async () => {
		const f = fixture(true);
		expect(f.dial).toHaveBeenCalledExactlyOnceWith(
			"wss://relay.example/v1/ready",
			expect.objectContaining({ origin: "https://phone.example", followRedirects: false }),
		);
		expect(f.m.status().readiness).toBe("connecting");
		await expect(f.m.pair(f.m.status())).rejects.toThrow("not ready");
		await vi.advanceTimersByTimeAsync(5000);
		expect(f.sockets[0].terminate).toHaveBeenCalledOnce();
		f.sockets[0].emit("close", 1006);
		await vi.advanceTimersByTimeAsync(999);
		expect(f.m.status().readiness).toBe("unavailable");
		expect(f.dial).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		f.sockets[1].emit("close", 1006);
		await vi.advanceTimersByTimeAsync(1999);
		expect(f.dial).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		await f.succeed(f.sockets[2]);
		expect(f.m.status()).toMatchObject({ readiness: "ready", paired: false, relayAvailable: true });
		await vi.advanceTimersByTimeAsync(30000);
		expect(f.dial).toHaveBeenCalledTimes(4);
		await f.disable();
		await f.succeed(f.sockets[3]);
		await vi.advanceTimersByTimeAsync(100000);
		expect(f.dial).toHaveBeenCalledTimes(4);
		expect(f.m.status().readiness).toBe("off");
		await f.shutdown();
	});
	it("records refused room admission separately from relay reachability and clears it on explicit retry", async () => {
		const f = fixture(true);
		await f.succeed(f.sockets[0]);
		const refused = f.m.pair(f.m.status());
		f.sockets[1].emit("error", Error("room capacity"));
		await expect(refused).rejects.toThrow();
		expect(f.m.status()).toMatchObject({
			relayAvailable: true,
			pairingRoomUnavailable: true,
			invitationPending: false,
		});
		const retry = f.m.pair(f.m.status());
		f.sockets[2].emit("open");
		await retry;
		expect(f.m.status()).toMatchObject({ pairingRoomUnavailable: false, invitationPending: true });
		await f.shutdown();
	});

	it("cancels a pending Pair immediately using the pre-Pair preference, ignoring a late open", async () => {
		const f = fixture();
		await f.enable();
		await f.succeed(f.sockets[0]);
		const before = f.preference();
		const pair = f.m.pair(f.m.status());
		expect(f.sockets).toHaveLength(2);
		const off = f.m.disable(before);
		expect(f.m.status().readiness).toBe("off");
		expect(f.sockets[1].terminate).toHaveBeenCalledOnce();
		f.sockets[1].emit("open");
		await expect(pair).rejects.toThrow();
		await off;
		expect(f.save.mock.calls).toEqual([[true], [false]]);
		await f.shutdown();
	});
	it("rejects stale opt-in, fences an unfinished preference write, and fails closed on disk error", async () => {
		const f = fixture();
		let finish!: () => void;
		f.save.mockReturnValueOnce(
			new Promise<void>((resolve) => {
				finish = resolve;
			}),
		);
		const stale = f.preference();
		const enable = f.enable();
		const disable = f.disable();
		await expect(f.m.enable({ ...stale, transport: "relay" })).rejects.toThrow("preference changed");
		finish();
		await Promise.all([enable, disable]);
		expect(f.dial).not.toHaveBeenCalled();
		await f.enable();
		f.save.mockRejectedValueOnce(Error("disk full"));
		await expect(f.disable()).rejects.toThrow("Could not save");
		await f.succeed(f.sockets[0]);
		expect(f.m.status()).toMatchObject({ enabled: false, preferenceSaveFailed: true, relayAvailable: false });
		await f.disable();
		expect(f.m.status().preferenceSaveFailed).toBe(false);
		await f.shutdown();
	});
	it.each([
		"",
		"https://phone.example/",
		"http://relay.example",
		"https://relay.example/path",
		"https://user@relay.example",
	])("remembers intent but never dials invalid config %s", async (origin) => {
		vi.stubEnv("QUARTERDECK_RELAY_ORIGIN", origin);
		const f = fixture();
		await expect(f.enable()).resolves.toMatchObject({
			enabled: true,
			readiness: "unavailable",
			origin: null,
			paired: false,
		});
		expect(f.save).toHaveBeenCalledWith(true);
		await expect(f.m.pair(f.m.status())).rejects.toThrow("not ready");
		expect(f.dial).not.toHaveBeenCalled();
		await f.shutdown();
	});
});
