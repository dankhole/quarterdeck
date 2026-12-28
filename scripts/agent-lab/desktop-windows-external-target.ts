import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { buildWindowsProcessArgsCommandLine } from "../../src/core/windows-cmd-launch";
import { desktopBootstrapPath } from "../../src/desktop-install/layout";
import type { DesktopLabDriver } from "./desktop-driver";
import { listDesktopProcesses, sameDesktopProcess } from "./desktop-processes";
import type { DesktopLabProcess } from "./desktop-types";
import { writeJsonAtomic } from "./paths";

const execute = promisify(execFile);

async function waitFor<T>(probe: () => Promise<T | undefined>, description: string): Promise<T> {
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		const result = await probe();
		if (result !== undefined) return result;
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	throw new Error(`Timed out waiting for ${description}.`);
}

/** Run outside the install tree, with a run-private stop signal and a hard self-exit limit. */
export async function prepareWindowsExternalTarget(driver: DesktopLabDriver) {
	const { fixture } = driver;
	const systemRoot = process.env.SystemRoot;
	if (!systemRoot || !isAbsolute(systemRoot)) throw new Error("Missing absolute Windows SystemRoot.");
	const target = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const token = randomUUID();
	const cwd = join(fixture.config.tempRoot, `external-target-${token}`);
	const script = join(cwd, "fixture.ps1");
	const stop = join(cwd, "stop");
	const ready = join(cwd, "ready");
	const exited = join(cwd, "exited");
	await mkdir(cwd);
	await writeFile(
		script,
		`\uFEFF
$ErrorActionPreference = 'Stop'
$stop = Join-Path $PSScriptRoot 'stop'
if (Test-Path -LiteralPath $stop) { exit }
if ([Environment]::CurrentDirectory -ne $PSScriptRoot) { throw 'Wrong desktop target working directory' }
function Write-Marker($name) {
    $path = Join-Path $PSScriptRoot $name
    [IO.File]::WriteAllText("$path.tmp", [string]$PID)
    [IO.File]::Move("$path.tmp", $path)
}
Write-Marker 'ready'
$limit = [Diagnostics.Stopwatch]::StartNew()
while ($limit.Elapsed.TotalSeconds -lt 300 -and !(Test-Path -LiteralPath $stop)) {
    Start-Sleep -Milliseconds 200
}
Write-Marker 'exited'
`,
	);
	if (!fixture.windowsInstallation) throw new Error("Missing private Windows desktop installation.");
	const helper = desktopBootstrapPath(fixture.windowsInstallation.initial.physicalAppPath, "win32");
	const parameters = buildWindowsProcessArgsCommandLine([
		"-NoLogo",
		"-NoProfile",
		"-NonInteractive",
		"-WindowStyle",
		"Hidden",
		"-ExecutionPolicy",
		"Bypass",
		"-File",
		script,
	]);
	const args = ["--quarterdeck-open-desktop-target", target, parameters, cwd];
	const markedProcesses = async () =>
		(await listDesktopProcesses()).filter(
			(row) =>
				row.command.includes(token) &&
				/^(?:"[^"]*\\powershell\.exe"|[^\s"]*\\powershell\.exe)\s/iu.test(row.command),
		);
	const marker = async (path: string) => {
		try {
			return Number(await readFile(path, "utf8"));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			return undefined;
		}
	};
	let identity: DesktopLabProcess | undefined;
	let launchAttempted = false;
	const checkpoints: string[] = [];
	const assertAlive = async (phase: string) => {
		const expected = identity;
		if (!expected || !(await markedProcesses()).some((row) => sameDesktopProcess(row, expected)))
			throw new Error(`The exact external desktop process was not alive ${phase}.`);
		checkpoints.push(phase);
	};
	return {
		async launch(job: string, jobMemberPid: number) {
			launchAttempted = true;
			// This calls the packaged native entrypoint from the real Electron main's job.
			// It deliberately does not change the product's simulated host-effect policy.
			await driver.app.evaluate(
				async (_electron, { helper, args }) => {
					const childProcess = process.getBuiltinModule("node:child_process");
					if (!childProcess) throw new Error("Missing Electron main child_process module.");
					await new Promise<void>((resolve, reject) => {
						childProcess.execFile(helper, args, { windowsHide: true, timeout: 15_000 }, (error) => {
							if (error) reject(error);
							else resolve();
						});
					});
				},
				{ helper, args },
			);
			identity = await waitFor(async () => {
				const pid = await marker(ready);
				return pid ? (await markedProcesses()).find((row) => row.pid === pid && row.startedAt) : undefined;
			}, "external desktop target process and ready marker");
			const probe = (pid: number) =>
				execute(fixture.manifest.executablePath, ["--quarterdeck-test-job-member", job, String(pid)], {
					windowsHide: true,
					timeout: 5_000,
				});
			await probe(jobMemberPid);
			try {
				await probe(identity.pid);
				throw new Error("External desktop process joined the application job.");
			} catch (error) {
				if (!(error instanceof Error && "code" in error && error.code === 73)) throw error;
			}
			await assertAlive("outside-job-before-quit");
		},
		assertAlive,
		async cleanup() {
			await writeFile(stop, "stop");
			if (!launchAttempted) return;
			await waitFor(async () => {
				if ((await markedProcesses()).length) return undefined;
				// A failed launch may never have written ready, or the wrong job may have killed it.
				return checkpoints.length && (await marker(exited)) !== identity?.pid ? undefined : true;
			}, "external desktop target self-exit");
			await writeJsonAtomic(join(fixture.manifest.artifactDir, "windows-external-target.json"), {
				pid: identity?.pid,
				startedAt: identity?.startedAt,
				checkpoints,
				selfExitConfirmed: identity !== undefined && (await marker(exited)) === identity.pid,
			});
		},
	};
}
