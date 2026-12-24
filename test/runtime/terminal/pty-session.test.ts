import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type MockFsWrite = (
	fd: number,
	buffer: Buffer,
	offset: number,
	callback: (error: NodeJS.ErrnoException | null, written: number) => void,
) => void;

const ptyMocks = vi.hoisted(() => ({
	spawn: vi.fn(),
}));
const fsWriteMock = vi.hoisted(() => vi.fn<MockFsWrite>());
const preflightPtyLaunchMock = vi.hoisted(() => vi.fn());
const setPriorityMock = vi.hoisted(() => vi.fn());
const managedProcessOwnershipMocks = vi.hoisted(() => ({
	register: vi.fn(),
	retire: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		write: fsWriteMock,
	};
});

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	return {
		...actual,
		setPriority: setPriorityMock,
	};
});

vi.mock("../../../src/terminal/pty-runtime-health", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/terminal/pty-runtime-health")>();
	return {
		...actual,
		preflightPtyLaunch: preflightPtyLaunchMock,
	};
});

vi.mock("../../../src/terminal/managed-process-ownership", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../../src/terminal/managed-process-ownership")>();
	return {
		...actual,
		registerManagedProcessOwnership: managedProcessOwnershipMocks.register,
		retireManagedProcessOwnership: managedProcessOwnershipMocks.retire,
	};
});

import { WindowsCommandSerializationError } from "../../../src/core";
import { PtySession } from "../../../src/terminal";
import * as ptyRuntimeHealth from "../../../src/terminal/pty-runtime-health";
import { PtyLaunchSizeError } from "../../../src/terminal/pty-runtime-health";
import { LOWERED_PROCESS_PRIORITY, _testing as ptySessionTesting } from "../../../src/terminal/pty-session";

const originalPlatform = process.platform;
const originalComSpec = process.env.ComSpec;
const originalCOMSPEC = process.env.COMSPEC;
const originalPath = process.env.PATH;
const originalPathExt = process.env.PATHEXT;
let windowsCommandDirectory: string;

interface MockNodePtyWriteStream {
	_fd: number;
	_writeQueue: Array<{ buffer: Buffer; offset: number }>;
	_writeImmediate?: NodeJS.Immediate;
	_processWriteQueue: () => void;
}

function setPlatform(value: NodeJS.Platform): void {
	Object.defineProperty(process, "platform", {
		value,
		configurable: true,
	});
}

function createMockWriteStream(buffer = Buffer.from("hello")): MockNodePtyWriteStream {
	return {
		_fd: 10,
		_writeQueue: [{ buffer, offset: 0 }],
		_processWriteQueue: vi.fn(),
	};
}

function createMockPtyProcess(writeStream?: MockNodePtyWriteStream) {
	const listeners: {
		onData?: (data: string | Buffer | Uint8Array) => void;
		onExit?: (event: { exitCode: number; signal?: number }) => void;
	} = {};

	return {
		pid: 4242,
		onData: vi.fn((listener: (data: string | Buffer | Uint8Array) => void) => {
			listeners.onData = listener;
		}),
		onExit: vi.fn((listener: (event: { exitCode: number; signal?: number }) => void) => {
			listeners.onExit = listener;
		}),
		kill: vi.fn(),
		write: vi.fn(),
		resize: vi.fn(),
		pause: vi.fn(),
		resume: vi.fn(),
		emitData: (data: string | Buffer | Uint8Array) => {
			listeners.onData?.(data);
		},
		emitExit: (event: { exitCode: number; signal?: number }) => {
			listeners.onExit?.(event);
		},
		_writeStream: writeStream,
	};
}

describe("PtySession", () => {
	it.each([undefined, Number.NaN, 1.5])(
		"normalizes an unavailable native exit code (%s) to durable null",
		(exitCode) => {
			const ptyProcess = createMockPtyProcess();
			ptyMocks.spawn.mockReturnValue(ptyProcess);
			const onExit = vi.fn();
			PtySession.spawn({ binary: process.execPath, cwd: process.cwd(), cols: 80, rows: 24, onExit });
			// Native ConPTY callbacks can violate node-pty's declared numeric exitCode.
			ptyProcess.emitExit({ exitCode } as unknown as { exitCode: number });
			expect(onExit).toHaveBeenCalledWith({ exitCode: null });
		},
	);
	it("does not report a signal termination as a successful zero exit", () => {
		const ptyProcess = createMockPtyProcess();
		ptyMocks.spawn.mockReturnValue(ptyProcess);
		const onExit = vi.fn();
		PtySession.spawn({ binary: process.execPath, cwd: process.cwd(), cols: 80, rows: 24, onExit });
		ptyProcess.emitExit({ exitCode: 0, signal: 15 });
		expect(onExit).toHaveBeenCalledWith({ exitCode: null, signal: 15 });
	});

	it("admits preview environment keys only from the exact configured launch", () => {
		vi.stubEnv("QUARTERDECK_PREVIEW_PORT", "60000");
		vi.stubEnv("quarterdeck_preview_token", "not-authorized");
		try {
			const base = {
				binary: process.execPath,
				cwd: process.cwd(),
				cols: 80,
				rows: 24,
				env: { QUARTERDECK_PREVIEW_TOKEN: "ignored-supplied-token" },
			};
			ptyMocks.spawn.mockReturnValue(createMockPtyProcess());
			PtySession.spawn(base);
			const noPreview = ptyMocks.spawn.mock.lastCall?.[2].env;
			expect(Object.keys(noPreview).some((key) => /^QUARTERDECK_PREVIEW_/iu.test(key))).toBe(false);
			PtySession.spawn({
				...base,
				workspacePreview: { port: 3000, token: "launch-proof", preparedAt: 1, url: "http://127.0.0.1:3000/" },
			});
			expect(ptyMocks.spawn.mock.lastCall?.[2].env).toMatchObject({
				QUARTERDECK_PREVIEW_PORT: "3000",
				QUARTERDECK_PREVIEW_TOKEN: "launch-proof",
			});
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("prepares interruption without node-pty or process-group signals under external termination ownership", () => {
		setPlatform("darwin");
		const ptyProcess = createMockPtyProcess();
		ptyMocks.spawn.mockReturnValue(ptyProcess);
		const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
		try {
			const session = PtySession.spawn({ binary: "synthetic-agent", cwd: "/tmp", cols: 80, rows: 24 });
			session.stop({ interrupted: true, signalProcess: false });
			// Generic disposal cannot take signal ownership back, even before the
			// delayed node-pty exit callback has run.
			session.stop();
			session.stop({ interrupted: true, signalProcess: true });
			expect(session.wasInterrupted()).toBe(true);
			expect(ptyProcess.kill).not.toHaveBeenCalled();
			expect(killSpy).not.toHaveBeenCalled();
		} finally {
			killSpy.mockRestore();
		}
	});

	beforeEach(() => {
		ptyMocks.spawn.mockReset();
		ptySessionTesting.setNodePtySpawnOverride(ptyMocks.spawn);
		fsWriteMock.mockReset();
		preflightPtyLaunchMock.mockReset();
		setPriorityMock.mockReset();
		managedProcessOwnershipMocks.register.mockReset();
		managedProcessOwnershipMocks.retire.mockReset();
		managedProcessOwnershipMocks.retire.mockResolvedValue(undefined);
		setPlatform(originalPlatform);
		if (originalComSpec === undefined) {
			delete process.env.ComSpec;
		} else {
			process.env.ComSpec = originalComSpec;
		}
		if (originalCOMSPEC === undefined) {
			delete process.env.COMSPEC;
		} else {
			process.env.COMSPEC = originalCOMSPEC;
		}
		if (originalPath === undefined) {
			delete process.env.PATH;
		} else {
			process.env.PATH = originalPath;
		}
		if (originalPathExt === undefined) {
			delete process.env.PATHEXT;
		} else {
			process.env.PATHEXT = originalPathExt;
		}
		windowsCommandDirectory = mkdtempSync(join(tmpdir(), "quarterdeck-win-pty-default-"));
		writeFileSync(join(windowsCommandDirectory, "codex.cmd"), "@echo off\r\n");
		writeFileSync(join(windowsCommandDirectory, "claude.cmd"), "@echo off\r\n");
		writeFileSync(join(windowsCommandDirectory, "node.exe"), "");
		process.env.PATH = windowsCommandDirectory;
		process.env.PATHEXT = ".cmd";
	});

	afterEach(() => {
		ptySessionTesting.setNodePtySpawnOverride(null);
		setPlatform(originalPlatform);
		rmSync(windowsCommandDirectory, { recursive: true, force: true });
		if (originalPath === undefined) delete process.env.PATH;
		else process.env.PATH = originalPath;
		if (originalPathExt === undefined) delete process.env.PATHEXT;
		else process.env.PATHEXT = originalPathExt;
	});

	it.each([
		["win32", true, true],
		["win32", false, undefined],
		["darwin", true, undefined],
	] as const)("uses bundled ConPTY only on Windows with opt-in (%s, %s)", (platform, optIn, expected) => {
		setPlatform(platform);
		ptyMocks.spawn.mockReturnValue(createMockPtyProcess());
		PtySession.spawn({
			binary: join(windowsCommandDirectory, "node.exe"),
			cwd: process.cwd(),
			cols: 80,
			rows: 24,
			useBundledConpty: optIn,
		});
		const options = ptyMocks.spawn.mock.calls[0]?.[2];
		expect(options).toBeDefined();
		expect(options?.useConptyDll).toBe(expected);
	});

	it("releases bundled ConPTY I/O on exit without signalling the process again", () => {
		setPlatform("win32");
		const destroy = vi.fn();
		const dispose = vi.fn();
		const pty = Object.assign(createMockPtyProcess(), {
			_agent: { inSocket: { destroy }, _conoutSocketWorker: { dispose } },
		});
		ptyMocks.spawn.mockReturnValue(pty);
		const onExit = vi.fn();
		PtySession.spawn({
			binary: join(windowsCommandDirectory, "node.exe"),
			cwd: process.cwd(),
			cols: 80,
			rows: 24,
			useBundledConpty: true,
			onExit,
		});
		pty.emitExit({ exitCode: 0 });
		pty.emitExit({ exitCode: 0 });
		expect(destroy).toHaveBeenCalledOnce();
		expect(dispose).toHaveBeenCalledOnce();
		expect(onExit).toHaveBeenCalledOnce();
		expect(pty.kill).not.toHaveBeenCalled();
	});

	it("preserves existing macOS launches with 300 KiB arguments", () => {
		setPlatform("darwin");
		ptyMocks.spawn.mockReturnValue(createMockPtyProcess());
		expect(() =>
			PtySession.spawn({
				binary: "agent",
				args: ["x".repeat(300 * 1024)],
				cwd: "/tmp",
				cols: 80,
				rows: 24,
			}),
		).not.toThrow();
		expect(ptyMocks.spawn).toHaveBeenCalledOnce();
	});

	it("rejects an oversized prompt before asking node-pty to spawn", () => {
		setPlatform("darwin");
		expect(() =>
			PtySession.spawn({
				binary: "agent",
				args: ["x".repeat(1_990_000)],
				cwd: "/tmp",
				cols: 80,
				rows: 24,
			}),
		).toThrow(PtyLaunchSizeError);
		expect(ptyMocks.spawn).not.toHaveBeenCalled();
	});

	it("checks the merged inherited environment, not only explicit launch overrides", () => {
		setPlatform("darwin");
		process.env.QUARTERDECK_SYNTHETIC_LARGE_ENV = "x".repeat(2_000_000);
		try {
			expect(() =>
				PtySession.spawn({
					binary: "agent",
					args: [],
					env: { TERM: "xterm" },
					cwd: "/tmp",
					cols: 80,
					rows: 24,
				}),
			).toThrow("Reduce exported environment variables");
			expect(ptyMocks.spawn).not.toHaveBeenCalled();
		} finally {
			delete process.env.QUARTERDECK_SYNTHETIC_LARGE_ENV;
		}
	});

	it("measures Unix node-pty's PWD/TERM replacements and inherited-only sanitation", () => {
		setPlatform("darwin");
		const previousTermcap = process.env.TERMCAP;
		const previousPwd = process.env.PWD;
		process.env.TERMCAP = "x".repeat(2_000_000);
		process.env.PWD = "x".repeat(2_000_000);
		ptyMocks.spawn.mockReturnValue(createMockPtyProcess());
		try {
			expect(() => PtySession.spawn({ binary: "agent", cwd: "/tmp", cols: 80, rows: 24 })).not.toThrow();
			// An explicit env object disables node-pty's inherited-env sanitation.
			expect(() =>
				PtySession.spawn({ binary: "agent", env: { TERM: "xterm" }, cwd: "/tmp", cols: 80, rows: 24 }),
			).toThrow(PtyLaunchSizeError);
			expect(ptyMocks.spawn).toHaveBeenCalledOnce();
		} finally {
			if (previousTermcap === undefined) delete process.env.TERMCAP;
			else process.env.TERMCAP = previousTermcap;
			if (previousPwd === undefined) delete process.env.PWD;
			else process.env.PWD = previousPwd;
		}
	});

	it("checks the final escaped Windows cmd command rather than original argument lengths", () => {
		setPlatform("win32");
		process.env.ComSpec = "C:\\Windows\\System32\\cmd.exe";
		// cmd escaping doubles each space, so a raw prompt smaller than 8 KiB
		// exceeds cmd's parser budget after command resolution.
		expect(() =>
			PtySession.spawn({
				binary: "codex",
				args: ["x ".repeat(3000)],
				cwd: "C:/repo",
				cols: 80,
				rows: 24,
			}),
		).toThrow(PtyLaunchSizeError);
		expect(ptyMocks.spawn).not.toHaveBeenCalled();
	});

	it("maps a native size failure after preflight to the same safe typed error", () => {
		setPlatform("darwin");
		ptyMocks.spawn.mockImplementation(() => {
			throw Object.assign(new Error("sensitive native details"), { code: "E2BIG" });
		});
		expect(() =>
			PtySession.spawn({
				binary: "agent",
				args: ["small"],
				cwd: "/tmp",
				cols: 80,
				rows: 24,
			}),
		).toThrow(PtyLaunchSizeError);
		expect(ptyMocks.spawn).toHaveBeenCalledOnce();
	});

	it("keeps the requested Windows command identity when classifying a resolved launcher failure", () => {
		setPlatform("win32");
		process.env.ComSpec = "C:\\Windows\\System32\\cmd.exe";
		const nativeError = new Error("synthetic launcher failure");
		ptyMocks.spawn.mockImplementation(() => {
			throw nativeError;
		});
		const classify = vi
			.spyOn(ptyRuntimeHealth, "classifyPtySpawnFailure")
			.mockReturnValue(new ptyRuntimeHealth.PtyLaunchCommandError("codex"));
		try {
			expect(() =>
				PtySession.spawn({ binary: "codex", args: ["hello"], cwd: "C:/repo", cols: 80, rows: 24 }),
			).toThrow('The terminal command "codex"');
			expect(classify).toHaveBeenCalledWith(nativeError, expect.objectContaining({ binary: "codex" }));
			expect(ptyMocks.spawn.mock.calls[0]?.[0]).toBe("C:\\Windows\\System32\\cmd.exe");
		} finally {
			classify.mockRestore();
		}
	});

	it("launches through cmd shell on Windows", () => {
		setPlatform("win32");
		process.env.ComSpec = "C:\\Windows\\System32\\cmd.exe";
		const ptyProcess = createMockPtyProcess();
		ptyMocks.spawn.mockReturnValue(ptyProcess);

		const session = PtySession.spawn({
			binary: "codex",
			args: ["--foo", "hello world"],
			cwd: "C:/repo",
			env: { TERM: "xterm-256color" },
			cols: 120,
			rows: 40,
		});

		expect(ptyMocks.spawn).toHaveBeenCalledTimes(1);
		expect(ptyMocks.spawn.mock.calls[0]?.[0]).toBe("C:\\Windows\\System32\\cmd.exe");
		expect(ptyMocks.spawn.mock.calls[0]?.[1]).toContain("/d /s /c");
		expect(ptyMocks.spawn.mock.calls[0]?.[1]).toContain(join(windowsCommandDirectory, "codex.cmd"));
		expect(ptyMocks.spawn.mock.calls[0]?.[1]).toContain("hello^");
		expect(ptyMocks.spawn.mock.calls[0]?.[1]).toContain("world");
		expect(session.pid).toBe(4242);
	});

	it("registers and retires exact managed ownership around a Windows PTY lifetime", async () => {
		setPlatform("win32");
		process.env.ComSpec = "C:\\Windows\\System32\\cmd.exe";
		const ptyProcess = createMockPtyProcess();
		ptyMocks.spawn.mockReturnValue(ptyProcess);
		const handle = {
			recordId: "12345678-1234-1234-1234-123456789abc",
			path: "C:\\state\\managed-processes\\12345678-1234-1234-1234-123456789abc.json",
			rootProcess: { pid: 4242, creationTime: "638920000000000200" },
		};
		managedProcessOwnershipMocks.register.mockResolvedValue(handle);

		const session = PtySession.spawn({
			binary: "codex",
			args: [],
			cwd: "C:/repo",
			cols: 120,
			rows: 40,
		});
		await session.registerManagedProcessOwnership(handle.recordId);

		expect(managedProcessOwnershipMocks.register).toHaveBeenCalledWith(4242, handle.recordId);
		expect(session.matchesOwnedProcessRoot(4242, handle.rootProcess.creationTime)).toBe(true);
		expect(session.matchesOwnedProcessRoot(4242, "reused-pid")).toBe(false);
		ptyProcess.emitExit({ exitCode: 0 });
		await vi.waitFor(() => expect(managedProcessOwnershipMocks.retire).toHaveBeenCalledWith(handle));
	});

	it("waits for the deferred ConPTY PID before registering managed ownership", async () => {
		setPlatform("win32");
		process.env.ComSpec = "C:\\Windows\\System32\\cmd.exe";
		let pid = 0;
		const ptyProcess = createMockPtyProcess();
		Object.defineProperty(ptyProcess, "pid", { get: () => pid });
		ptyMocks.spawn.mockReturnValue(ptyProcess);
		managedProcessOwnershipMocks.register.mockResolvedValue(null);

		const session = PtySession.spawn({
			binary: "codex",
			args: [],
			cwd: "C:/repo",
			cols: 120,
			rows: 40,
		});
		setTimeout(() => {
			pid = 5151;
		}, 0);

		await session.registerManagedProcessOwnership("12345678-1234-1234-1234-123456789abc");

		expect(managedProcessOwnershipMocks.register).toHaveBeenCalledWith(5151, "12345678-1234-1234-1234-123456789abc");
	});

	it("does not over-quote bare executables on Windows", () => {
		setPlatform("win32");
		process.env.ComSpec = "C:\\Windows\\System32\\cmd.exe";
		const ptyProcess = createMockPtyProcess();
		ptyMocks.spawn.mockReturnValue(ptyProcess);

		PtySession.spawn({
			binary: "claude",
			args: [],
			cwd: "C:/repo",
			cols: 120,
			rows: 40,
		});

		expect(ptyMocks.spawn).toHaveBeenCalledTimes(1);
		expect(ptyMocks.spawn.mock.calls[0]?.[1]).toContain(join(windowsCommandDirectory, "claude.cmd"));
	});

	it("launches bare executables directly on Windows when PATH resolves to .exe", () => {
		setPlatform("win32");
		process.env.ComSpec = "C:\\Windows\\System32\\cmd.exe";
		process.env.PATHEXT = ".com;.exe;.bat;.cmd";
		const windowsBinDir = mkdtempSync(join(tmpdir(), "quarterdeck-win-path-"));
		writeFileSync(join(windowsBinDir, "codex.exe"), "");
		process.env.PATH = "";

		const ptyProcess = createMockPtyProcess();
		ptyMocks.spawn.mockReturnValue(ptyProcess);

		try {
			PtySession.spawn({
				binary: "codex",
				args: ["--foo", "bar"],
				cwd: "C:/repo",
				env: {
					PATH: windowsBinDir,
					PATHEXT: ".com;.exe;.bat;.cmd",
					ComSpec: "C:\\Windows\\System32\\cmd.exe",
				},
				cols: 120,
				rows: 40,
			});
		} finally {
			rmSync(windowsBinDir, { recursive: true, force: true });
		}

		expect(ptyMocks.spawn).toHaveBeenCalledTimes(1);
		expect(ptyMocks.spawn.mock.calls[0]?.[0]).toBe(join(windowsBinDir, "codex.exe"));
		expect(ptyMocks.spawn.mock.calls[0]?.[1]).toEqual(["--foo", "bar"]);
	});

	it("fails closed when a Windows batch command cannot preserve a multiline prompt", () => {
		setPlatform("win32");
		process.env.ComSpec = "C:\\Windows\\System32\\cmd.exe";
		const ptyProcess = createMockPtyProcess();
		ptyMocks.spawn.mockReturnValue(ptyProcess);

		expect(() =>
			PtySession.spawn({
				binary: "claude",
				args: ["add comment to random file\nwith more context"],
				cwd: "C:/repo",
				cols: 120,
				rows: 40,
			}),
		).toThrow(WindowsCommandSerializationError);
		expect(ptyMocks.spawn).not.toHaveBeenCalled();
	});

	it("prefers a sibling PowerShell shim so Windows PTYs preserve multiline prompts", () => {
		setPlatform("win32");
		process.env.ComSpec = "C:\\Windows\\System32\\cmd.exe";
		process.env.PATHEXT = ".COM;.EXE;.BAT;.CMD";
		const windowsBinDir = mkdtempSync(join(tmpdir(), "quarterdeck-win-pty-shim-"));
		writeFileSync(join(windowsBinDir, "codex.cmd"), "@echo off\r\n");
		writeFileSync(join(windowsBinDir, "codex.ps1"), "exit 0\r\n");
		const ptyProcess = createMockPtyProcess();
		ptyMocks.spawn.mockReturnValue(ptyProcess);

		try {
			PtySession.spawn({
				binary: "codex",
				args: ["--", "first line\r\nsecond line"],
				cwd: "C:/repo",
				env: {
					PATH: windowsBinDir,
					PATHEXT: ".COM;.EXE;.BAT;.CMD",
					SystemRoot: "C:\\Windows",
				},
				cols: 120,
				rows: 40,
			});
		} finally {
			rmSync(windowsBinDir, { recursive: true, force: true });
		}

		expect(ptyMocks.spawn).toHaveBeenCalledWith(
			"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
			[
				"-NoLogo",
				"-NoProfile",
				"-NonInteractive",
				"-ExecutionPolicy",
				"Bypass",
				"-File",
				join(windowsBinDir, "codex.ps1"),
				"--",
				"first line\r\nsecond line",
			],
			expect.objectContaining({ cwd: "C:/repo" }),
		);
	});

	it("does not use cmd shell outside Windows", () => {
		setPlatform("darwin");
		const ptyProcess = createMockPtyProcess();
		ptyMocks.spawn.mockReturnValue(ptyProcess);

		PtySession.spawn({
			binary: "codex",
			args: [],
			cwd: "/tmp",
			cols: 120,
			rows: 40,
		});

		expect(ptyMocks.spawn).toHaveBeenCalledTimes(1);
		expect(ptyMocks.spawn.mock.calls[0]?.[0]).toBe("codex");
	});

	it("lowers the spawned child's CPU priority only when requested", () => {
		setPlatform("darwin");
		ptyMocks.spawn.mockReturnValue(createMockPtyProcess());

		const normal = PtySession.spawn({ binary: "agent", cwd: "/tmp", cols: 80, rows: 24 });
		expect(setPriorityMock).not.toHaveBeenCalled();
		expect(normal.processPriorityLowered).toBe(false);

		const lowered = PtySession.spawn({
			binary: "agent",
			cwd: "/tmp",
			cols: 80,
			rows: 24,
			lowerProcessPriority: true,
		});
		expect(LOWERED_PROCESS_PRIORITY).toBe(10);
		expect(setPriorityMock).toHaveBeenCalledExactlyOnceWith(4242, LOWERED_PROCESS_PRIORITY);
		expect(lowered.processPriorityLowered).toBe(true);
	});

	it("keeps the launch when lowering priority fails", () => {
		setPlatform("darwin");
		ptyMocks.spawn.mockReturnValue(createMockPtyProcess());
		setPriorityMock.mockImplementation(() => {
			throw Object.assign(new Error("no such process"), { code: "ESRCH" });
		});

		const session = PtySession.spawn({
			binary: "agent",
			cwd: "/tmp",
			cols: 80,
			rows: 24,
			lowerProcessPriority: true,
		});
		expect(session.pid).toBe(4242);
		expect(session.processPriorityLowered).toBe(false);
	});

	it("skips lowering priority when the PTY has no PID yet", () => {
		setPlatform("darwin");
		ptyMocks.spawn.mockReturnValue({ ...createMockPtyProcess(), pid: 0 });

		const session = PtySession.spawn({
			binary: "agent",
			cwd: "/tmp",
			cols: 80,
			rows: 24,
			lowerProcessPriority: true,
		});
		expect(setPriorityMock).not.toHaveBeenCalled();
		expect(session.processPriorityLowered).toBe(false);
	});

	it("does not wrap cmd itself on Windows", () => {
		setPlatform("win32");
		process.env.ComSpec = "C:\\Windows\\System32\\cmd.exe";
		const ptyProcess = createMockPtyProcess();
		ptyMocks.spawn.mockReturnValue(ptyProcess);

		PtySession.spawn({
			binary: "cmd.exe",
			args: ["/c", "echo hi"],
			cwd: "C:/repo",
			cols: 120,
			rows: 40,
		});

		expect(ptyMocks.spawn).toHaveBeenCalledTimes(1);
		expect(ptyMocks.spawn.mock.calls[0]?.[0]).toBe("C:\\Windows\\System32\\cmd.exe");
	});

	it("ignores resize calls after the pty has exited", () => {
		setPlatform("win32");
		const ptyProcess = createMockPtyProcess();
		ptyMocks.spawn.mockReturnValue(ptyProcess);

		const session = PtySession.spawn({
			binary: "claude",
			args: [],
			cwd: "C:/repo",
			cols: 120,
			rows: 40,
		});

		ptyProcess.emitExit({ exitCode: 0 });

		expect(() => session.resize(100, 30, 1200, 720)).not.toThrow();
		expect(ptyProcess.resize).not.toHaveBeenCalled();
	});

	it("forces a same-size Windows redraw through a bounded ConPTY row nudge", () => {
		setPlatform("win32");
		const ptyProcess = createMockPtyProcess();
		ptyMocks.spawn.mockReturnValue(ptyProcess);

		const session = PtySession.spawn({
			binary: "claude",
			args: [],
			cwd: "C:/repo",
			cols: 120,
			rows: 40,
		});

		session.forceRedraw(120, 40, 1200, 800);

		expect(ptyProcess.resize).toHaveBeenNthCalledWith(1, 120, 39, { width: 1200, height: 800 });
		expect(ptyProcess.resize).toHaveBeenNthCalledWith(2, 120, 40, { width: 1200, height: 800 });
	});

	it("uses SIGWINCH for a same-size redraw outside Windows", () => {
		setPlatform("linux");
		const ptyProcess = createMockPtyProcess();
		ptyMocks.spawn.mockReturnValue(ptyProcess);
		const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);

		const session = PtySession.spawn({
			binary: "claude",
			args: [],
			cwd: "/tmp",
			cols: 120,
			rows: 40,
		});
		session.forceRedraw(120, 40);

		expect(killSpy).toHaveBeenCalledWith(4242, "SIGWINCH");
		killSpy.mockRestore();
	});

	it("ignores node-pty resize races after process exit", () => {
		setPlatform("win32");
		const ptyProcess = createMockPtyProcess();
		ptyProcess.resize.mockImplementation(() => {
			throw new Error("Cannot resize a pty that has already exited");
		});
		ptyMocks.spawn.mockReturnValue(ptyProcess);

		const session = PtySession.spawn({
			binary: "claude",
			args: [],
			cwd: "C:/repo",
			cols: 120,
			rows: 40,
		});

		expect(() => session.resize(100, 30)).not.toThrow();
		expect(() => session.resize(120, 40)).not.toThrow();
		expect(ptyProcess.resize).toHaveBeenCalledTimes(1);
	});

	it("rethrows non-ignorable resize errors", () => {
		setPlatform("win32");
		const ptyProcess = createMockPtyProcess();
		ptyProcess.resize.mockImplementation(() => {
			const error = new Error("permission denied") as NodeJS.ErrnoException;
			error.code = "EPERM";
			throw error;
		});
		ptyMocks.spawn.mockReturnValue(ptyProcess);

		const session = PtySession.spawn({
			binary: "claude",
			args: [],
			cwd: "C:/repo",
			cols: 120,
			rows: 40,
		});

		expect(() => session.resize(100, 30)).toThrow("permission denied");
	});

	it("ignores EIO write errors", () => {
		setPlatform("darwin");
		const ptyProcess = createMockPtyProcess();
		ptyProcess.write.mockImplementation(() => {
			const error = new Error("i/o error") as NodeJS.ErrnoException;
			error.code = "EIO";
			throw error;
		});
		ptyMocks.spawn.mockReturnValue(ptyProcess);

		const session = PtySession.spawn({
			binary: "claude",
			args: [],
			cwd: "/tmp",
			cols: 120,
			rows: 40,
		});

		expect(() => session.write("hello")).not.toThrow();
	});

	it("rethrows non-ignorable write errors", () => {
		setPlatform("darwin");
		const ptyProcess = createMockPtyProcess();
		ptyProcess.write.mockImplementation(() => {
			const error = new Error("permission denied") as NodeJS.ErrnoException;
			error.code = "EPERM";
			throw error;
		});
		ptyMocks.spawn.mockReturnValue(ptyProcess);

		const session = PtySession.spawn({
			binary: "claude",
			args: [],
			cwd: "/tmp",
			cols: 120,
			rows: 40,
		});

		expect(() => session.write("hello")).toThrow("permission denied");
	});

	it("suppresses node-pty async EIO write queue errors", () => {
		setPlatform("darwin");
		const writeStream = createMockWriteStream();
		const ptyProcess = createMockPtyProcess(writeStream);
		const error = new Error("i/o error") as NodeJS.ErrnoException;
		error.code = "EIO";
		fsWriteMock.mockImplementation((_fd, _buffer, _offset, callback) => {
			callback(error, 0);
		});
		ptyMocks.spawn.mockReturnValue(ptyProcess);
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			PtySession.spawn({
				binary: "claude",
				args: [],
				cwd: "/tmp",
				cols: 120,
				rows: 40,
			});

			writeStream._processWriteQueue();

			expect(fsWriteMock).toHaveBeenCalledTimes(1);
			expect(writeStream._writeQueue).toHaveLength(0);
			expect(consoleError).not.toHaveBeenCalled();
		} finally {
			consoleError.mockRestore();
		}
	});

	it("keeps node-pty async non-ignorable write errors visible", () => {
		setPlatform("darwin");
		const writeStream = createMockWriteStream();
		const ptyProcess = createMockPtyProcess(writeStream);
		const error = new Error("permission denied") as NodeJS.ErrnoException;
		error.code = "EPERM";
		fsWriteMock.mockImplementation((_fd, _buffer, _offset, callback) => {
			callback(error, 0);
		});
		ptyMocks.spawn.mockReturnValue(ptyProcess);
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

		try {
			PtySession.spawn({
				binary: "claude",
				args: [],
				cwd: "/tmp",
				cols: 120,
				rows: 40,
			});

			writeStream._processWriteQueue();

			expect(fsWriteMock).toHaveBeenCalledTimes(1);
			expect(writeStream._writeQueue).toHaveLength(0);
			expect(consoleError).toHaveBeenCalledWith("Unhandled pty write error", error);
		} finally {
			consoleError.mockRestore();
		}
	});
});
