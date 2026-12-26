import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	manifest: undefined,
	compile: vi.fn(),
	install: vi.fn(),
	record: vi.fn(),
	copy: vi.fn(),
	move: vi.fn(),
}));
vi.mock("node:fs/promises", async (original) => {
	const fs = await original();
	return {
		...fs,
		rename: state.move,
		readFile: (path, ...args) =>
			path.endsWith("bundle-manifest.json") ? JSON.stringify(state.manifest) : fs.readFile(path, ...args),
	};
});
vi.mock("../scripts/windows-native-admission.mjs", () => ({
	compileWindowsPackagingAdmission: state.compile,
	installWindowsNativeAdmission: state.install,
}));
vi.mock("../scripts/artifact-manifest.mjs", () => ({ recordPackagedApp: state.record, recordMakeArtifacts: vi.fn() }));
vi.mock("../scripts/runtime-resources.mjs", () => ({ copyRuntimeResource: state.copy }));

import { releaseBuildSettings } from "../scripts/release-policy.mjs";

const target = { arch: process.arch, outputPaths: ["candidate"] };
async function hooks(distribution, scratch) {
	vi.stubEnv("QUARTERDECK_DESKTOP_PACKAGE_SCRATCH", scratch);
	vi.resetModules();
	vi.stubEnv("QUARTERDECK_DESKTOP_LOCAL_PACKAGE", "1");
	vi.stubEnv("QUARTERDECK_DESKTOP_DISTRIBUTION", distribution);
	const metadata = (await import("../package.json")).default;
	state.manifest = {
		platform: process.platform,
		arch: process.arch,
		version: metadata.version,
		...releaseBuildSettings(process.env, metadata.version),
	};
	const config = (await import("../forge.config.mjs")).default;
	return { ...config.hooks, afterCopy: config.packagerConfig.afterCopy };
}

afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetAllMocks();
});

describe.runIf(process.platform === "win32")("Windows native compile and package verification ordering", () => {
	it("starts compile in prePackage but waits before installing and verifying", async () => {
		const { promise, resolve } = Promise.withResolvers();
		state.compile.mockReturnValue(promise);
		const { prePackage, postPackage, afterCopy } = await hooks(undefined);
		expect(afterCopy).toHaveLength(0);
		await prePackage({}, process.platform, process.arch);
		expect(state.copy).not.toHaveBeenCalled();
		expect(state.compile).toHaveBeenCalledOnce();
		expect(state.install).not.toHaveBeenCalled();
		const pending = postPackage({}, target);
		expect(state.record).not.toHaveBeenCalled();
		resolve("new-bootstrap.exe");
		await pending;
		expect(state.copy).toHaveBeenCalledWith(expect.any(String), join("candidate", "resources", "app"));
		expect(state.copy.mock.invocationCallOrder[0]).toBeLessThan(state.install.mock.invocationCallOrder[0]);
		expect(state.install).toHaveBeenCalledWith("candidate", "new-bootstrap.exe");
		expect(state.record).toHaveBeenCalledWith("candidate", process.arch, { parallelWindowsPtyProbes: true });
	});

	it("copies while Forge runs and waits for the copy before attaching and verifying", async () => {
		const { promise, resolve } = Promise.withResolvers();
		state.compile.mockResolvedValue("bootstrap.exe");
		state.copy.mockReturnValue(promise);
		const { prePackage, postPackage } = await hooks(undefined, "scratch");
		await prePackage({}, process.platform, process.arch);
		expect(state.copy).toHaveBeenCalledExactlyOnceWith(expect.any(String), join("scratch", "app"));
		const pending = postPackage({}, target);
		await vi.waitFor(() => expect(state.compile).toHaveResolved());
		expect(state.move).not.toHaveBeenCalled();
		resolve();
		await pending;
		expect(state.move).toHaveBeenCalledWith(join("scratch", "runtime"), join("candidate", "resources", "runtime"));
		expect(state.move).toHaveBeenCalledBefore(state.install);
		expect(state.install).toHaveBeenCalledBefore(state.record);
	});

	it("rejects a failed runtime copy without installing or recording", async () => {
		state.compile.mockResolvedValue("bootstrap.exe");
		state.copy.mockRejectedValue(new Error("copy failed"));
		const { prePackage, postPackage } = await hooks(undefined, "scratch");
		await prePackage({}, process.platform, process.arch);
		await expect(postPackage({}, target)).rejects.toThrow("copy failed");
		expect(state.move).not.toHaveBeenCalled();
		expect(state.install).not.toHaveBeenCalled();
		expect(state.record).not.toHaveBeenCalled();
	});

	it("rejects a failed compile before calling install or record", async () => {
		state.compile.mockRejectedValue(new Error("compile failed"));
		const { prePackage, postPackage } = await hooks(undefined);
		await prePackage({}, process.platform, process.arch);
		await expect(postPackage({}, target)).rejects.toThrow("compile failed");
		expect(state.install).not.toHaveBeenCalled();
		expect(state.record).not.toHaveBeenCalled();
	});

	it("keeps public packaging on its ordinary compile-then-verify path even if opted in", async () => {
		const { prePackage, postPackage, afterCopy } = await hooks("windows-unsigned", "scratch");
		await prePackage({}, process.platform, process.arch);
		expect(state.compile).not.toHaveBeenCalled();
		await afterCopy[0]({ buildPath: "Forge temporary shell" });
		await postPackage({}, target);
		expect(state.copy).toHaveBeenCalledExactlyOnceWith(expect.any(String), "Forge temporary shell");
		expect(state.install).toHaveBeenCalledWith("candidate", undefined);
		expect(state.record).toHaveBeenCalledWith("candidate", process.arch);
	});
});
