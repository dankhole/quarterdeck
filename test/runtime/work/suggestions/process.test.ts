import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { createWorkProcessRunner, runWorkProcess, workChildEnv } from "../../../../src/work/suggestions/process.js";

const spec = { binary: process.execPath, cwd: tmpdir(), env: workChildEnv("claude") };

describe("bounded Work subprocesses", () => {
	it("uses a pipe for stdin and captures only bounded output", async () => {
		const signal = new AbortController().signal;
		expect(
			await runWorkProcess({
				...spec,
				args: ["-e", "process.stdin.pipe(process.stdout)"],
				stdin: "sample",
				signal,
				timeoutMs: 2000,
			}),
		).toMatchObject({
			kind: "exited",
			code: 0,
			stdout: "sample",
		});
		expect(
			await runWorkProcess({
				...spec,
				args: ["-e", "process.stdout.write('x'.repeat(1200000)); setInterval(() => {}, 60_000);"],
				signal,
				timeoutMs: 2000,
			}),
		).toEqual({ kind: "output_limit" });
	}, 20_000);

	it("terminates a hung or cancelled child without waiting for its output", async () => {
		const controller = new AbortController();
		const partial = { ...spec, args: ["-e", "setInterval(() => {}, 60_000)"], signal: controller.signal };
		expect(await runWorkProcess({ ...partial, timeoutMs: 80 })).toEqual({ kind: "timeout" });
		const pending = runWorkProcess({ ...partial, timeoutMs: 5000 });
		controller.abort();
		expect(await pending).toEqual({ kind: "cancelled" });
	}, 30_000);

	it("does not settle cancellation on pipe close while stop verification is pending", async () => {
		let childExited: (() => boolean) | undefined;
		let confirm: ((value: boolean) => void) | undefined;
		const run = createWorkProcessRunner((_pid, exited) => {
			childExited = exited;
			return () =>
				new Promise((resolve) => {
					confirm = resolve;
				});
		});
		const controller = new AbortController();
		let settled = false;
		const pending = run({
			...spec,
			args: ["-e", "setTimeout(() => {}, 50)"],
			signal: controller.signal,
			timeoutMs: 2000,
		}).then((result) => {
			settled = true;
			return result;
		});
		controller.abort();
		await vi.waitFor(() => expect(childExited?.()).toBe(true));
		expect(settled).toBe(false);
		confirm?.(true);
		await expect(pending).resolves.toEqual({ kind: "cancelled" });
	});
});
