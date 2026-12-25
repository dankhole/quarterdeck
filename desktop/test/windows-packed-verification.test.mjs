import { EventEmitter } from "node:events";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ manifest: undefined, run: vi.fn(), spawn: vi.fn() }));
vi.mock("node:child_process", async (original) => ({ ...(await original()), spawn: state.spawn }));
vi.mock("node:fs/promises", async (original) => ({
	...(await original()),
	readFile: async () => JSON.stringify(state.manifest),
	lstat: async (path) => {
		if (path.endsWith("nodeHost")) throw Object.assign(new Error("not wrapped"), { code: "ENOENT" });
		return { isFile: () => true };
	},
	realpath: async (path) => path,
}));
vi.mock("../../scripts/build-manifest.mjs", () => ({ readBuildManifest: async () => state.manifest }));
vi.mock("../scripts/build-identity.mjs", () => ({ readPairedBuildIdentity: async () => state.manifest.buildId }));
vi.mock("../scripts/process.mjs", () => ({ run: state.run }));
vi.mock("../scripts/release-policy.mjs", async (original) => ({
	...(await original()),
	validateReleasePolicy: vi.fn(),
}));
vi.mock("../scripts/runtime-resources.mjs", () => ({ validateRuntimeDependencyLinks: async () => {} }));

import { verifyRuntime } from "../scripts/verify-artifact.mjs";

const tokens = [
	"quarterdeck-bundled-pty-ok",
	"quarterdeck-windows-terminal-input-ok",
	"quarterdeck-bundled-conpty-mouse-ok",
];
const candidate = resolve("synthetic-packed-candidate");

describe.runIf(process.platform === "win32")("Windows packed PTY verification", () => {
	beforeEach(() => {
		state.manifest = {
			schemaVersion: 1,
			desktopLaunchProtocolVersion: 1,
			platform: process.platform,
			arch: process.arch,
			version: "1.2.3",
			nodeVersion: "22.0.0",
			nodeAbi: "127",
			buildId: "build",
			distributionMode: "local",
			signedDistribution: false,
			expectedTeamId: null,
		};
		let probe = 0;
		state.run.mockReset().mockImplementation((_command, args) => ({
			stdout:
				args[0] === "-p"
					? JSON.stringify({
							version: state.manifest.nodeVersion,
							abi: state.manifest.nodeAbi,
							arch: process.arch,
						})
					: args.includes("--version")
						? state.manifest.version
						: tokens[probe++],
		}));
		state.spawn.mockReset();
	});

	it("runs all three opted-in PTY probes together after the CLI and waits for closed siblings on failure", async () => {
		const children = [];
		const started = Promise.withResolvers();
		state.spawn.mockImplementation((_command, _args, options) => {
			const child = new EventEmitter();
			child.stdout = new EventEmitter();
			child.stderr = options.stdio[2] === "pipe" ? new EventEmitter() : null;
			children.push(child);
			if (children.length === 3) started.resolve();
			return child;
		});
		const settled = vi.fn();
		const verification = verifyRuntime(candidate, { parallelWindowsPtyProbes: true }).then(settled, settled);
		await Promise.race([started.promise, verification]);
		expect(children).toHaveLength(3);
		expect(state.run).toHaveBeenCalledTimes(2);
		expect(state.run.mock.invocationCallOrder[1]).toBeLessThan(state.spawn.mock.invocationCallOrder[0]);
		for (const [index, [, args, options]] of state.spawn.mock.calls.entries()) {
			expect(args[1]).toContain(tokens[index]);
			expect(options.timeout).toBe(10_000);
		}
		const failure = new Error("could not start synthetic PTY probe");
		children[0].emit("error", failure);
		children[0].emit("close", -1);
		children[1].stdout.emit("data", Buffer.from(tokens[1]));
		children[1].emit("close", 0);
		await new Promise(setImmediate);
		expect(settled).not.toHaveBeenCalled();
		children[2].stdout.emit("data", Buffer.from(tokens[2]));
		children[2].emit("close", 0);
		await verification;
		expect(settled).toHaveBeenCalledExactlyOnceWith(failure);
	});

	it.each([
		["local", false],
		["windows-unsigned", true],
	])("keeps %s verification sequential without a local opt-in", async (mode, optIn) => {
		state.manifest.distributionMode = mode;
		await expect(verifyRuntime(candidate, { parallelWindowsPtyProbes: optIn })).resolves.toEqual(state.manifest);
		expect(state.spawn).not.toHaveBeenCalled();
		expect(state.run).toHaveBeenCalledTimes(5);
	});
});
