import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installWindowsSnapshotReader } from "../../../src/core/windows-native-process-snapshot.js";
import { WINDOWS_WARM_SNAPSHOT_MS } from "../../../src/core/windows-process-timing.js";
import { createRuntimeOwnedProcessShutdown } from "../../../src/server/owned-process-shutdown.js";

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), spawn: vi.fn() }));
vi.mock("node:child_process", () => mocks);

const helper = "C:\\synthetic\\runtime\\installation-admission.exe";
const platform = Object.getOwnPropertyDescriptor(process, "platform");
function row(pid: number, parentPid: number, value: bigint) {
	return {
		pid,
		parentPid,
		creationIdentity: "639018480000000000",
		birthTime: { clock: "windows" as const, value },
		preciseIdentity: true,
		zombie: false,
	};
}

const owner = row(99, 0, 639018480000000000n);
const root = row(101, owner.pid, 639018480000000001n);
const leaf = row(process.pid === 103 ? 107 : 103, root.pid, 639018480000000002n);

function fixture() {
	const signal = vi.fn();
	const snapshot = vi.fn(async () => [owner, root, leaf]);
	const stop = createRuntimeOwnedProcessShutdown({
		runtimePid: owner.pid,
		getRootPids: () => [root.pid],
		snapshot,
		signal,
	});
	return { stop, signal, snapshot };
}

beforeEach(() => {
	Object.defineProperty(process, "platform", { value: "win32" });
	installWindowsSnapshotReader(helper);
	vi.useFakeTimers();
});
afterEach(() => {
	if (platform) Object.defineProperty(process, "platform", platform);
	vi.useRealTimers();
	vi.resetAllMocks();
});

describe("admitted Windows process shutdown", () => {
	it.each([false, true])(
		"joins exact termination until close, then requires fresh evidence (failed=%s)",
		async (failed) => {
			const { stop, signal, snapshot } = fixture();
			const child = new EventEmitter();
			mocks.spawn.mockReturnValue(child);
			const pending = stop(() => {});
			await vi.advanceTimersByTimeAsync(0);
			expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(
				helper,
				["--quarterdeck-terminate-process", String(leaf.pid), String(leaf.birthTime.value)],
				expect.objectContaining({ timeout: WINDOWS_WARM_SNAPSHOT_MS, shell: false, stdio: "ignore" }),
			);
			if (failed) child.emit("error", new Error("synthetic failure"));
			child.emit("exit", failed ? 73 : 0);
			await vi.advanceTimersByTimeAsync(750);
			expect(stop(() => {})).toBe(pending);
			expect(snapshot).toHaveBeenCalledTimes(2);
			child.emit("close", failed ? 73 : 0);
			await vi.advanceTimersByTimeAsync(50);
			expect(snapshot.mock.calls.length).toBeGreaterThan(2);
			// A successful helper result alone cannot permit parent teardown, nor
			// may an error trigger a raw PID fallback or unlimited new helpers.
			expect(mocks.spawn).toHaveBeenCalledTimes(1);
			snapshot.mockResolvedValue([owner]);
			await vi.runAllTimersAsync();
			expect(await pending).toEqual({ status: "stopped" });
			expect(signal).not.toHaveBeenCalled();
			expect(mocks.spawn).toHaveBeenCalledTimes(1);
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	it("never launches another helper past the shared deadline or completes with a termination in flight", async () => {
		const { stop, signal, snapshot } = fixture();
		snapshot.mockResolvedValue([owner, root, leaf, { ...leaf, pid: 105 }]);
		const child = new EventEmitter();
		mocks.spawn.mockReturnValue(child);
		const pending = stop(() => {}, 120);
		await vi.advanceTimersByTimeAsync(130);
		expect(stop(() => {})).toBe(pending);
		expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(
			helper,
			expect.any(Array),
			expect.objectContaining({ timeout: 120 }),
		);
		child.emit("close", null, "SIGKILL");
		expect(await pending).toEqual({ status: "unconfirmed" });
		await vi.runAllTimersAsync();
		expect(mocks.spawn).toHaveBeenCalledTimes(1);
		expect(signal).not.toHaveBeenCalled();
	});

	it("refuses a replacement even within the same CIM microsecond", async () => {
		const { stop, signal, snapshot } = fixture();
		snapshot
			.mockResolvedValueOnce([owner, root])
			.mockResolvedValue([owner, row(root.pid, owner.pid, root.birthTime.value + 1n)]);
		expect(await stop(() => {})).toEqual({ status: "stopped" });
		expect(mocks.spawn).not.toHaveBeenCalled();
		expect(signal).not.toHaveBeenCalled();
	});

	it.each([
		[73, false, "query_failed"],
		[78, false, "invalid_snapshot"],
		[79, false, "observer_missing"],
		[null, true, "timeout"],
	] as const)("classifies native status %s without parsing stderr", async (code, killed, failure) => {
		mocks.execFile.mockImplementation((_path, _args, _options, callback) => {
			void Promise.resolve().then(() => callback({ code, killed }, "", "private synthetic error"));
			return { pid: 111 };
		});
		const onUnconfirmed = vi.fn();
		const stop = createRuntimeOwnedProcessShutdown({
			getRootPids: () => [],
			signal: vi.fn(),
			onUnconfirmed,
		});
		expect(await stop(() => {})).toEqual({ status: "unconfirmed" });
		expect(onUnconfirmed.mock.calls[0]?.[0]).toMatchObject({
			snapshot: { phase: "initial", reader: "native", failure },
		});
		expect(JSON.stringify(onUnconfirmed.mock.calls)).not.toContain("private synthetic error");
		expect(mocks.spawn).not.toHaveBeenCalled();
	});
});
