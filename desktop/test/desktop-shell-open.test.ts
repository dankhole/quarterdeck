import type * as childProcess from "node:child_process";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as core from "../../src/core/index.js";
import { type ResolvedWindowsCompatibleCommand, WindowsCommandResolutionError } from "../../src/core/index.js";
import { openWindowsDesktopEffect } from "../src/desktop-shell-open.js";

const { execFile, resolveCommand } = vi.hoisted(() => ({
	execFile: vi.fn<(file: string, args: string[], options: object, done: (error: Error | null) => void) => void>(),
	resolveCommand: vi.fn<(binary: string, args: string[], platform: string) => ResolvedWindowsCompatibleCommand>(),
}));
vi.mock("node:child_process", async (original) => ({ ...(await original<typeof childProcess>()), execFile }));
vi.mock("electron", () => ({ shell: {} }));
vi.mock("../../src/core/index.js", async (original) => ({
	...(await original<typeof core>()),
	resolveWindowsCompatibleCommand: resolveCommand,
}));

const resourceRoot = "C:\\Synthetic\\resources";
const project = "C:\\Synthetic\\Project Ω & tools";
const editor = { method: "open-project", targetId: "vscode", path: project } as const;

beforeEach(() => {
	vi.stubGlobal("process", Object.create(process, { resourcesPath: { value: resourceRoot } }));
	execFile.mockReset().mockImplementation((_file, _args, _options, done) => done(null));
	resolveCommand.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

function expectBroker(target: string, parameters = "", cwd = "") {
	expect(execFile).toHaveBeenCalledExactlyOnceWith(
		join(resourceRoot, "runtime", "installation-admission.exe"),
		["--quarterdeck-open-desktop-target", target, parameters, cwd],
		expect.objectContaining({ windowsHide: true }),
		expect.any(Function),
	);
}

describe("Windows external desktop launches", () => {
	it("preserves a native editor's path, argument boundaries, and working directory", async () => {
		const binary = "C:\\Program Files\\Synthetic Editor\\code.exe";
		resolveCommand.mockReturnValue({ binary, args: [project] });
		await expect(openWindowsDesktopEffect(editor)).resolves.toEqual({ status: "opened" });
		expect(resolveCommand).toHaveBeenCalledExactlyOnceWith("code", [project], "win32");
		expectBroker(binary, `"${project}"`, project);
	});

	it("keeps the cmd-specific serialization for a batch shim", async () => {
		const binary = "C:\\Windows\\System32\\cmd.exe";
		const commandLine = '/d /s /c "synthetic^ shim.cmd ^"quoted^ argument^""';
		resolveCommand.mockReturnValue({ binary, args: [], commandLine });
		await expect(openWindowsDesktopEffect(editor)).resolves.toEqual({ status: "opened" });
		expectBroker(binary, commandLine, project);
	});

	it("sends a file association without shell command arguments", async () => {
		await expect(openWindowsDesktopEffect({ method: "open-path", path: project })).resolves.toEqual({
			status: "opened",
		});
		expectBroker(project);
		expect(resolveCommand).not.toHaveBeenCalled();
	});

	it("fails when Explorer rejects the request, without relaunching the app by another route", async () => {
		const url = "https://example.com/path#anchor";
		execFile.mockImplementation((_file, _args, _options, done) => done(new Error("Explorer unavailable")));
		await expect(openWindowsDesktopEffect({ method: "open-external-url", url })).resolves.toEqual({
			status: "failed",
			reason: "launch_failed",
		});
		expectBroker(url);
	});

	it("preserves the unavailable outcome for a missing editor", async () => {
		resolveCommand.mockImplementation(() => {
			throw new WindowsCommandResolutionError("code");
		});
		await expect(openWindowsDesktopEffect(editor)).resolves.toEqual({ status: "failed", reason: "unavailable" });
		expect(execFile).not.toHaveBeenCalled();
	});
});
