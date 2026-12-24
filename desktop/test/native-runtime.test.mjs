import { createRequire } from "node:module";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prepareRuntimePty } from "../scripts/native-runtime.mjs";
import { desktopRoot } from "../scripts/paths.mjs";

const { run } = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("../scripts/process.mjs", () => ({ run }));
const require = createRequire(import.meta.url);

beforeEach(() => run.mockReset());

describe("bundled Node PTY compilation", () => {
	it("keeps Windows toolchain flags free of Darwin compiler options", () => {
		prepareRuntimePty({
			runtimePath: "/synthetic/runtime",
			nodeBin: "/synthetic/runtime/bin/node.exe",
			nodeVersion: "22.22.2",
			arch: "x64",
			env: { CXXFLAGS: "/O2", npm_config_target: "electron" },
			platform: "win32",
		});
		expect(run.mock.calls[0][2].env.CXXFLAGS).toBe("/O2");
		expect(run.mock.calls[0][2].env.npm_config_target).toBeUndefined();
		expect(run.mock.calls[0][1][0]).toBe("-e");
		expect(run.mock.calls[0][1][1]).toContain("/conpty_console_list.node");
		expect(run).toHaveBeenCalledTimes(2);
	});
	it("calls node-gyp directly with the helper target and preserves node-pty postinstall", () => {
		const runtimePath = "/synthetic/runtime";
		const nodeBin = join(runtimePath, "bin", "node");
		const env = {
			CXXFLAGS: "-O2 -Wall",
			PATH: "/synthetic/runtime/bin:/toolchain/bin",
			npm_config_cache: "/synthetic/npm-cache",
			npm_config_python: "/toolchain/python",
			npm_config_runtime: "electron",
			npm_config_target: "44.5.1",
			npm_config_arch: "x64",
			npm_config_disturl: "https://electron.example",
			npm_config_devdir: "/electron/headers",
			npm_package_config_node_gyp_target: "44.5.1",
			npm_package_config_node_gyp_dist_url: "https://electron.example",
			npm_package_config_node_gyp_nodedir: "/electron/headers",
		};
		prepareRuntimePty({ runtimePath, nodeBin, nodeVersion: "22.22.2", arch: "arm64", env, platform: "darwin" });
		const options = {
			cwd: join(runtimePath, "node_modules", "node-pty"),
			env: {
				CXXFLAGS: "-O2 -Wall -Wno-missing-field-initializers",
				PATH: env.PATH,
				npm_config_cache: env.npm_config_cache,
				npm_config_python: env.npm_config_python,
			},
		};
		expect(run.mock.calls).toEqual([
			[
				nodeBin,
				[
					require.resolve("node-gyp/bin/node-gyp.js"),
					"rebuild",
					"--loglevel=warn",
					"--target=22.22.2",
					"--arch=arm64",
					"--dist-url=https://nodejs.org/download/release",
					`--devdir=${join(desktopRoot, ".cache", "node-gyp")}`,
				],
				options,
			],
			[nodeBin, [join(options.cwd, "scripts", "post-install.js")], options],
		]);
		expect(env.npm_config_target).toBe("44.5.1");
		expect(env.CXXFLAGS).toBe("-O2 -Wall");
	});

	it("does not run postinstall after a failed native compilation", () => {
		run.mockImplementationOnce(() => {
			throw new Error("Native compilation failed");
		});
		expect(() =>
			prepareRuntimePty({
				runtimePath: "/synthetic/runtime",
				nodeBin: "/synthetic/runtime/bin/node",
				nodeVersion: "22.22.2",
				arch: "arm64",
				env: {},
				platform: "darwin",
			}),
		).toThrow("Native compilation failed");
		expect(run).toHaveBeenCalledTimes(1);
		expect(run.mock.calls[0][2].env.CXXFLAGS).toBe("-Wno-missing-field-initializers");
	});
});
