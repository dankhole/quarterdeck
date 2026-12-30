import type * as childProcess from "node:child_process";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { injectWindowsSessionQuery } from "../../../scripts/agent-lab/desktop-windows-session-query";

const execute = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof childProcess>()),
	execFile: Object.assign(vi.fn(), { [Symbol.for("nodejs.util.promisify.custom")]: execute }),
}));

const platform = process.platform;
const birth = "windows:639342144000000000";

describe("Windows native session-query sender", () => {
	beforeEach(() => {
		execute.mockReset();
		Object.defineProperty(process, "platform", { value: "win32" });
	});
	afterEach(() => Object.defineProperty(process, "platform", { value: platform }));

	it("sends a bounded, PID-checked HWND query and reports FALSE as a veto, not a transport error", async () => {
		execute.mockResolvedValueOnce({ stdout: "vetoed\r\n" });
		await expect(injectWindowsSessionQuery("12345689abc", 50001, birth)).resolves.toBe(true);
		const [file, args, options] = execute.mock.calls[0] ?? [];
		const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
		expect(file).toMatch(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/u);
		expect(options).toMatchObject({ windowsHide: true, timeout: 10_000 });
		expect(script).toContain("GetProcessTimes(process, out creation");
		expect(script).toContain("ownerPid != expectedPid");
		expect(script).toContain("SendMessageTimeoutW(hwnd, WM_QUERYENDSESSION,");
		expect(script).toContain("SMTO_BLOCK | SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT");
		expect(script).toContain("Query('12345689abc', 50001, '639342144000000000', 3000)");
		expect(script).not.toContain("WM_ENDSESSION");
	});

	it("keeps a delivered TRUE result distinct from a veto or failed delivery", async () => {
		execute.mockResolvedValueOnce({ stdout: "allowed\n" });
		await expect(injectWindowsSessionQuery("123", 50001, birth)).resolves.toBe(false);
	});

	it.each([
		["identity_mismatch", "lab Electron identity no longer matched"],
		["owner_mismatch", "did not belong to the lab Electron PID"],
		["transport_error:1400", "transport failed (SendMessageTimeoutW, Win32 error 1400)"],
		["transport_error:1460", "transport failed (SendMessageTimeoutW, Win32 error 1460)"],
		["transport_error:0", "transport failed (SendMessageTimeoutW, Win32 error 0)"],
		["", "no valid message result"],
		["vetoed\nallowed", "no valid message result"],
	])("rejects invalid or unsuccessful native evidence: %j", async (stdout, message) => {
		execute.mockResolvedValueOnce({ stdout });
		await expect(injectWindowsSessionQuery("123", 50001, birth)).rejects.toThrow(message);
	});

	it("rejects subprocess failure even if stdout began with a veto receipt", async () => {
		execute.mockRejectedValueOnce({ killed: true, stdout: "vetoed\n" });
		await expect(injectWindowsSessionQuery("123", 50001, birth)).rejects.toThrow("subprocess was terminated");
	});

	it.each(["ffff", "0", "123;", "12345678901234567"])("never spawns for unsafe HWND %j", async (hwnd) => {
		await expect(injectWindowsSessionQuery(hwnd, 50001, birth)).rejects.toThrow("valid HWND");
		expect(execute).not.toHaveBeenCalled();
	});

	it("never spawns the probe off Windows or with an invalid PID", async () => {
		await expect(injectWindowsSessionQuery("123", 0, birth)).rejects.toThrow("lab Electron PID");
		await expect(injectWindowsSessionQuery("123", 50001, "")).rejects.toThrow("birth identity");
		Object.defineProperty(process, "platform", { value: "darwin" });
		await expect(injectWindowsSessionQuery("123", 50001, birth)).rejects.toThrow("requires Windows");
		expect(execute).not.toHaveBeenCalled();
	});

	it.runIf(platform === "win32")(
		"compiles the real probe and rejects a stale creation identity without sending",
		async () => {
			const native = await vi.importActual<typeof childProcess>("node:child_process");
			execute.mockImplementationOnce(promisify(native.execFile));
			await expect(injectWindowsSessionQuery("1", process.pid, "windows:1")).rejects.toThrow(
				"lab Electron identity no longer matched",
			);
		},
		15_000,
	);
});
