import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveWindowsPowerShellPath } from "../../src/core/windows-system-paths.js";

const execute = promisify(execFile);
const MESSAGE_TIMEOUT_MS = 3_000;
const SUBPROCESS_TIMEOUT_MS = 10_000;

const PROBE = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class QuarterdeckLabSessionQuery {
    private const uint WM_QUERYENDSESSION = 0x0011;
    private const uint SMTO_BLOCK = 0x0001;
    private const uint SMTO_ABORTIFHUNG = 0x0002;
    private const uint SMTO_ERRORONEXIT = 0x0020;
    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const long FILETIME_EPOCH_TICKS = 504911232000000000L;

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint processId);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit,
        out long kernel, out long user);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);

    [DllImport("kernel32.dll", ExactSpelling = true)]
    private static extern void SetLastError(uint error);

    [DllImport("user32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern IntPtr SendMessageTimeoutW(IntPtr hwnd, uint message, UIntPtr wParam, IntPtr lParam,
        uint flags, uint timeout, out UIntPtr messageResult);

    public static string Query(string hwndHex, uint expectedPid, string birthTicks, uint timeout) {
        var hwnd = new IntPtr(Convert.ToInt64(hwndHex, 16));
        var process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, expectedPid);
        if (process == IntPtr.Zero) return "identity_mismatch";
        try {
            long creation, exit, kernel, user;
            // Match the UTC .NET ticks from the lab's WMI census (microsecond precision).
            if (!GetProcessTimes(process, out creation, out exit, out kernel, out user) || exit != 0 ||
                creation - creation % 10 + FILETIME_EPOCH_TICKS != long.Parse(birthTicks))
                return "identity_mismatch";
            uint ownerPid;
            if (GetWindowThreadProcessId(hwnd, out ownerPid) == 0 || ownerPid != expectedPid)
                return "owner_mismatch";

            // Hold the verified process handle through delivery. The return value reports
            // transport success (not a vote), and target destruction is a transport error.
            SetLastError(0);
            UIntPtr vote;
            if (SendMessageTimeoutW(hwnd, WM_QUERYENDSESSION, UIntPtr.Zero, IntPtr.Zero,
                    SMTO_BLOCK | SMTO_ABORTIFHUNG | SMTO_ERRORONEXIT, timeout, out vote) == IntPtr.Zero)
                return "transport_error:" + Marshal.GetLastWin32Error();
            return vote == UIntPtr.Zero ? "vetoed" : "allowed";
        } finally {
            CloseHandle(process);
        }
    }
}
'@
`;

/** Inject one window message; never broadcast, end the session, or request OS shutdown. */
export async function injectWindowsSessionQuery(
	hwndHex: string,
	expectedPid: number,
	startedAt: string,
): Promise<boolean> {
	if (process.platform !== "win32") throw new Error("Native session query requires Windows.");
	if (
		!/^[1-9a-f][0-9a-f]{0,15}$/u.test(hwndHex) ||
		hwndHex === "ffff" || // HWND_BROADCAST is not a target window.
		!Number.isInteger(expectedPid) ||
		expectedPid < 1 ||
		expectedPid > 0xffffffff
	)
		throw new Error("Native session query requires a single valid HWND and lab Electron PID.");

	const birthTicks = /^windows:([1-9]\d{0,17})$/u.exec(startedAt)?.[1];
	if (!birthTicks) throw new Error("Native session query requires the lab Electron birth identity.");
	const script = `${PROBE}\n[Console]::WriteLine([QuarterdeckLabSessionQuery]::Query('${hwndHex}', ${expectedPid}, '${birthTicks}', ${MESSAGE_TIMEOUT_MS}))`;
	const { stdout } = await execute(
		resolveWindowsPowerShellPath(),
		[
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			Buffer.from(script, "utf16le").toString("base64"),
		],
		{ encoding: "utf8", windowsHide: true, timeout: SUBPROCESS_TIMEOUT_MS, maxBuffer: 16_384 },
	).catch((error: { killed?: boolean }) => {
		if (error.killed)
			throw new Error(`Native session query subprocess was terminated (limit ${SUBPROCESS_TIMEOUT_MS}ms).`);
		throw new Error("Native session query subprocess failed.");
	});
	const receipt = stdout.trim();
	if (receipt === "vetoed") return true;
	if (receipt === "allowed") return false;
	if (receipt === "identity_mismatch")
		throw new Error("Native session query lab Electron identity no longer matched.");
	if (receipt === "owner_mismatch")
		throw new Error("Native session query HWND did not belong to the lab Electron PID.");
	const transportError = /^transport_error:(\d+)$/u.exec(receipt)?.[1];
	if (transportError)
		throw new Error(`Native session query transport failed (SendMessageTimeoutW, Win32 error ${transportError}).`);
	throw new Error("Native session query subprocess returned no valid message result.");
}
