import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRuntimeOwnedProcessShutdown } from "../../../src/server/owned-process-shutdown.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn, execFile: vi.fn() }));

const platform = Object.getOwnPropertyDescriptor(process, "platform");
afterEach(() => {
	if (platform) Object.defineProperty(process, "platform", platform);
	vi.useRealTimers();
	spawn.mockReset();
});

function probeChild() {
	const child = Object.assign(new EventEmitter(), {
		pid: process.pid + 1,
		exitCode: null,
		signalCode: null,
		kill: vi.fn(),
		stdin: new PassThrough(),
		stdout: new PassThrough(),
	});
	spawn.mockReturnValueOnce(child);
	return child;
}

const runtime = { pid: process.pid, parentPid: 0, creationTime: "1" };
const probe = { pid: process.pid + 1, parentPid: process.pid, creationTime: "2" };
const root = { pid: process.pid + 2, parentPid: process.pid, creationTime: "3" };

describe("attempt-scoped Windows shutdown probe", () => {
	it("uses one probe for fresh split-line responses, excludes only its own PID and waits for close", async () => {
		Object.defineProperty(process, "platform", { value: "win32" });
		const child = probeChild();
		const signal = vi.fn();
		let requests = 0;
		child.stdin.on("data", (request: Buffer) => {
			expect(request.toString()).toBe("snapshot\n");
			const rows = ++requests < 3 ? [runtime, root, probe] : [runtime, probe];
			child.stdout.write(JSON.stringify(rows));
			child.stdout.write("\r\n");
		});
		const shutdown = createRuntimeOwnedProcessShutdown({
			getRootPids: () => [root.pid],
			includeRuntimeChildren: true,
			signal,
		});
		const settled = vi.fn();
		const stopping = shutdown(() => {}).then(settled);
		await vi.waitFor(() => expect(child.kill).toHaveBeenCalledOnce());
		expect(settled).not.toHaveBeenCalled();
		expect(spawn).toHaveBeenCalledOnce();
		expect(requests).toBe(3);
		expect(signal).toHaveBeenCalledExactlyOnceWith(root.pid, "SIGTERM");
		child.emit("close");
		await stopping;
		expect(settled).toHaveBeenCalledExactlyOnceWith({ status: "stopped" });
	});

	it.each(["timeout", "missing probe", "missing runtime", "broken pipe"])(
		"retains incomplete initial coverage and retires the helper after %s",
		async (failure) => {
			vi.useFakeTimers();
			Object.defineProperty(process, "platform", { value: "win32" });
			const child = probeChild();
			child.stdin.on("data", () => {
				if (failure === "missing probe") child.stdout.write(`${JSON.stringify([runtime, root])}\n`);
				if (failure === "missing runtime") child.stdout.write(`${JSON.stringify([probe, root])}\n`);
				if (failure === "broken pipe") child.stdin.emit("error", new Error("synthetic EPIPE"));
			});
			child.kill.mockImplementation(() => child.emit("close"));
			const signal = vi.fn();
			const shutdown = createRuntimeOwnedProcessShutdown({ getRootPids: () => [root.pid], signal });
			const stopping = shutdown(() => {});
			await vi.advanceTimersByTimeAsync(1_501);
			expect(await stopping).toEqual({ status: "unconfirmed" });
			expect(shutdown.getEvidence()?.coverageUncertain).toBe(true);
			expect(signal).not.toHaveBeenCalled();
			expect(child.kill).toHaveBeenCalledOnce();
		},
	);
});
