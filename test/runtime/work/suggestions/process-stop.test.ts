import { describe, expect, it, vi } from "vitest";
import type { OwnedProcessSnapshot } from "../../../../src/server/owned-process-snapshot.js";
import { createWorkProcessStop } from "../../../../src/work/suggestions/process-stop.js";

const absentGroup = Object.assign(new Error("No such group"), { code: "ESRCH" });

describe("Work process stop evidence", () => {
	it("requires the process-group exit as well as the direct child's exit", async () => {
		let childExited = false;
		let groupExited = false;
		const killGroup = vi.fn((_pid: number, name: "SIGKILL" | 0) => {
			if (name === 0 && groupExited) throw absentGroup;
		});
		const stop = createWorkProcessStop(1234, () => childExited, { platform: "darwin", killGroup, timeoutMs: 1000 });
		let completed = false;
		const pending = stop().then((stopped) => {
			completed = true;
			return stopped;
		});
		expect(killGroup).toHaveBeenCalledExactlyOnceWith(1234, "SIGKILL");
		childExited = true;
		await vi.waitFor(() => expect(killGroup).toHaveBeenCalledWith(1234, 0));
		expect(completed).toBe(false);
		groupExited = true;
		await expect(pending).resolves.toBe(true);
	});

	it("reports a bounded unconfirmed stop and can verify it later without sending to a recycled group", async () => {
		let groupExited = false;
		const killGroup = vi.fn((_pid: number, name: "SIGKILL" | 0) => {
			if (name === 0 && groupExited) throw absentGroup;
		});
		const stop = createWorkProcessStop(1234, () => true, { platform: "linux", killGroup, timeoutMs: 15 });
		await expect(stop()).resolves.toBe(false);
		groupExited = true;
		await expect(stop()).resolves.toBe(true);
		expect(killGroup.mock.calls.filter(([, name]) => name === "SIGKILL")).toEqual([[1234, "SIGKILL"]]);
	});

	it("waits for Windows taskkill and verifies captured descendants with their creation identities", async () => {
		const row = (pid: number, parentPid: number, birth: bigint): OwnedProcessSnapshot => ({
			pid,
			parentPid,
			creationIdentity: birth.toString(),
			birthTime: { clock: "windows", value: birth },
			preciseIdentity: true,
			zombie: false,
		});
		const root = row(1234, process.pid, 1n);
		const child = row(1235, root.pid, 2n);
		let exited = false;
		let rows = [root, child];
		const snapshot = vi.fn(async () => rows);
		let killFinished: ((error?: Error) => void) | undefined;
		const taskkill = vi.fn((_pid, _name, callback?: (error?: Error) => void) => {
			killFinished = callback;
		});
		const stop = createWorkProcessStop(root.pid, () => exited, {
			platform: "win32",
			snapshot,
			taskkill,
			timeoutMs: 1200,
		});
		let completed = false;
		const pending = stop().then((stopped) => {
			completed = true;
			return stopped;
		});
		await vi.waitFor(() => expect(taskkill).toHaveBeenCalledWith(root.pid, "SIGKILL", expect.any(Function)));
		exited = true;
		rows = [child];
		expect(completed).toBe(false);
		expect(snapshot).toHaveBeenCalledTimes(1);
		killFinished?.();
		await vi.waitFor(() => expect(snapshot.mock.calls.length).toBeGreaterThan(1));
		expect(completed).toBe(false);
		rows = [row(child.pid, 100, 99n)]; // PID recycled after the owned descendant exited.
		await expect(pending).resolves.toBe(true);
	});
});
