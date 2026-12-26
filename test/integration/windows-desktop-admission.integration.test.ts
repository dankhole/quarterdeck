import { type ChildProcess, execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ensurePrivateDirectory } from "../../src/core/private-directory.js";
import { resolveWindowsSystem32ExecutablePath } from "../../src/core/windows-system-paths.js";
import { acquireDesktopMutation } from "../../src/desktop-install/admission.js";
import { readRuntimeBootIdentity } from "../../src/server/runtime-boot-identity.js";

const execute = promisify(execFile);
let root: string;
let executable: string;
let production: string;
interface Lease {
	handle: string;
	birth: string;
}
async function acquire(lock: string, otherBoot = false): Promise<Lease> {
	const { stdout } = await execute(executable, ["--quarterdeck-acquire-mutation", lock], {
		env: { ...process.env, QUARTERDECK_TEST_OTHER_BOOT: otherBoot ? "1" : "0" },
		timeout: 10000,
		windowsHide: true,
	});
	return JSON.parse(stdout) as Lease;
}
async function release(lock: string, lease: Lease) {
	await execute(executable, ["--quarterdeck-release-mutation", lock, lease.handle, lease.birth], {
		timeout: 10000,
		windowsHide: true,
	});
}
async function expectBusy(lock: string, code: 73 | 74 | 75 | 76 | 77, diagnostic?: string): Promise<void> {
	let unexpected: Lease;
	try {
		unexpected = await acquire(lock);
	} catch (error) {
		expect(error).toMatchObject(diagnostic ? { code, stderr: expect.stringContaining(diagnostic) } : { code });
		return;
	}
	await release(lock, unexpected);
	throw new Error("Native mutation admission unexpectedly succeeded.");
}
function ready(child: ChildProcess): Promise<void> {
	return new Promise((accept, reject) => {
		let output = "",
			stderr = "";
		const timer = setTimeout(() => reject(new Error(`Native fixture did not become ready: ${stderr}`)), 10000);
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.stdout?.on("data", (chunk: Buffer) => {
			output += chunk.toString();
			if (output.includes("HELPER_READY")) {
				clearTimeout(timer);
				accept();
			}
		});
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (code) => {
			if (!output.includes("HELPER_READY")) {
				clearTimeout(timer);
				reject(new Error(`Native fixture exited ${code}: ${output}${stderr}`));
			}
		});
	});
}

function launchSurvivor(lock: string, inheritsAdmission: boolean, watcher: "abandon" | "normal" = "normal") {
	const finish = `${lock}.finish`;
	const helper = `
const fs = require('node:fs');
${inheritsAdmission ? "fs.fstatSync(4);" : ""}
const parent = Number(process.argv[1]);
let announced = false;
// A watchdog is only a cleanup fallback; the test releases the descendant explicitly.
setTimeout(() => process.exit(1), 30_000).unref();
setInterval(() => {
	if (fs.existsSync(${JSON.stringify(finish)})) process.exit(0);
	if (announced) return;
	try {
		process.kill(parent, 0);
	} catch (error) {
		if (error.code !== 'ESRCH') throw error;
		announced = true;
		console.log('HELPER_READY');
	}
}, 25);`;
	const main = `
const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(helper)}, String(process.pid)], {
	stdio: ${inheritsAdmission ? "['ignore', 'inherit', 'inherit', 'ignore', 198]" : "['ignore', 'inherit', 'inherit']"},
	detached: true,
	windowsHide: true,
});
child.unref();`;
	const child = spawn(executable, ["--quarterdeck-test-exec", lock, process.execPath, "-e", main], {
		env: { ...process.env, QUARTERDECK_TEST_WATCHER: watcher },
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	const exited = new Promise<void>((accept) => child.once("exit", () => accept()));
	const closed = new Promise<void>((accept) => child.once("close", () => accept()));
	const stop = async () => {
		await writeFile(finish, "");
		await closed;
	};
	return { child, exited, stop };
}

describe.skipIf(process.platform !== "win32")("native Windows installation admission", () => {
	beforeAll(async () => {
		const parent = resolve("desktop/.cache/test-results");
		await mkdir(parent, { recursive: true });
		root = await mkdtemp(join(parent, "windows admission 项目-"));
		await ensurePrivateDirectory(root);
		executable = join(root, "admission.exe");
		await execute(
			process.execPath,
			[resolve("desktop/scripts/windows-native-admission.mjs"), "--output", executable, "--test"],
			{ timeout: 120000, windowsHide: true },
		);
		const runtime = join(root, "host", "resources", "runtime");
		await mkdir(runtime, { recursive: true });
		await copyFile(executable, join(runtime, "installation-admission.exe"));
		production = join(root, "production.exe");
		await execute(
			process.execPath,
			[resolve("desktop/scripts/windows-native-admission.mjs"), "--output", production],
			{ timeout: 120000, windowsHide: true },
		);
	}, 130000);
	afterAll(async () => {
		if (root) await rm(root, { recursive: true, force: true });
	});
	it("retains exclusive admission in the installer after its native helper has exited", async () => {
		const lock = join(root, "mutation.lock");
		const lease = await acquire(lock);
		try {
			await expect(rm(lock)).rejects.toThrow();
			await expectBusy(lock, 76);
			await expect(release(lock, { ...lease, birth: "1" })).rejects.toThrow();
			await expectBusy(lock, 76);
		} finally {
			await release(lock, lease);
		}
		await release(lock, await acquire(lock));
	}, 30_000);
	it("releases through the shared API after the source helper is moved or removed", async () => {
		const source = join(root, "source-helper.exe");
		const moved = join(root, "moved-helper.exe");
		await copyFile(executable, source);
		const lock = join(root, "shared-api.lock");
		const releaseLease = await acquireDesktopMutation(source, lock);
		try {
			await rename(source, moved);
			await rm(moved);
			await expectBusy(lock, 76);
		} finally {
			const first = releaseLease();
			expect(releaseLease()).toBe(first);
			await first;
		}
		await releaseLease();
		await release(lock, await acquire(lock));
		expect((await readdir(root)).filter((name) => name.startsWith(".mutation-"))).toEqual([]);
	});
	it("recovers after a real installer exits without releasing its Windows lease", async () => {
		const metadata = join(root, "interrupted-installer");
		await ensurePrivateDirectory(metadata);
		const lock = join(metadata, "admission.lock");
		const module = pathToFileURL(resolve("src/desktop-install/windows-admission.ts")).href;
		const script = `import {acquireWindowsDesktopMutation} from ${JSON.stringify(module)};
await acquireWindowsDesktopMutation(${JSON.stringify(executable)}, ${JSON.stringify(lock)});
process.exit(79);`;
		await expect(
			execute(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", script], {
				timeout: 25000,
				windowsHide: true,
			}),
		).rejects.toMatchObject({ code: 79 });
		const helpers = async () => (await readdir(metadata)).filter((name) => name.startsWith(".mutation-"));
		expect(await helpers()).toHaveLength(1);
		await (await acquireDesktopMutation(executable, lock))();
		expect(await helpers()).toEqual([]);
	}, 45000);
	it("refuses to hand custody to a missing or mismatched backup image", async () => {
		const app = join(root, "broken-app");
		const runtime = join(app, "host", "resources", "runtime");
		await mkdir(runtime, { recursive: true });
		const launcher = join(app, "Quarterdeck.exe");
		await copyFile(executable, launcher);
		const lock = join(root, "broken-image.lock");
		// The production binary also speaks the watcher protocol. A successful
		// handshake alone would incorrectly let this mismatched app start.
		for (const missing of [true, false]) {
			if (!missing) await copyFile(production, join(runtime, "installation-admission.exe"));
			await expect(
				execute(launcher, ["--quarterdeck-test-exec", lock, process.execPath, "--version"], {
					timeout: 10000,
					windowsHide: true,
				}),
			).rejects.toMatchObject({ code: 73, stdout: "", stderr: expect.stringContaining("descendant custody") });
			await release(lock, await acquire(lock));
		}
	});
	it("inherits a real CRT descriptor and preserves quoted Unicode and backslash arguments", async () => {
		const lock = join(root, "arguments.lock");
		const expected = ["a b", 'quote"value', "D:\\项目\\trailing\\", "$(literal) %PATH% & text", ""];
		const script = "require('node:fs').fstatSync(198); console.log(JSON.stringify(process.argv.slice(1)));";
		const { stdout } = await execute(
			executable,
			["--quarterdeck-test-exec", lock, process.execPath, "-e", script, ...expected],
			{ timeout: 10000, windowsHide: true },
		);
		expect(JSON.parse(stdout)).toEqual(expected);
	});
	it("keeps relative driver writes outside the verified host tree and the launching project", async () => {
		const metadata = join(root, "private-metadata");
		await ensurePrivateDirectory(metadata);
		const script = `if(process.cwd().toLowerCase() === ${JSON.stringify(metadata.toLowerCase())}) require('node:fs').mkdirSync('synthetic-driver-log');console.log(process.cwd())`;
		const { stdout } = await execute(
			executable,
			["--quarterdeck-test-exec", join(metadata, "admission.lock"), process.execPath, "-e", script],
			{ cwd: root, timeout: 10000, windowsHide: true },
		);
		expect(stdout.trim().toLowerCase()).toBe(metadata.toLowerCase());
		expect(await readdir(metadata)).toContain("synthetic-driver-log");
	});

	it("exposes inherited admission through the production descriptor validator", async () => {
		const lock = join(root, "descriptor.lock");
		const module = pathToFileURL(resolve("src/desktop-install/admission.ts")).href;
		const script = `import {getDesktopAdmissionDescriptor} from ${JSON.stringify(module)}; console.log(JSON.stringify(getDesktopAdmissionDescriptor()));`;
		const { stdout } = await execute(
			executable,
			[
				"--quarterdeck-test-exec",
				lock,
				process.execPath,
				"--import",
				import.meta.resolve("tsx"),
				"--input-type=module",
				"-e",
				script,
			],
			{ timeout: 10000, windowsHide: true },
		);
		expect(JSON.parse(stdout)).toEqual({ fd: 198, path: lock });
	});
	it("keeps arbitrary lock paths and test-only commands out of the production helper", async () => {
		await expect(
			execute(production, ["--quarterdeck-acquire-mutation", join(root, "foreign.lock")], {
				timeout: 10000,
				windowsHide: true,
			}),
		).rejects.toMatchObject({ code: 73 });
		await expect(
			execute(production, ["--quarterdeck-test-exec", join(root, "foreign.lock"), process.execPath, "--version"], {
				timeout: 10000,
				windowsHide: true,
			}),
		).rejects.toMatchObject({ code: 73 });
		await expect(
			execute(production, ["--quarterdeck-test-explorer"], { timeout: 10000, windowsHide: true }),
		).rejects.toMatchObject({ code: 73 });
	});
	it.each([
		["relative-target", "", ""],
		["\\\\?\\C:\\Synthetic\\not-an-app.exe", "", ""],
		["quarterdeck-test-unregistered-scheme:synthetic-target", "", ""],
		["C:\\Synthetic\\not-an-app.exe", "invalid\nargument", ""],
		["C:\\Synthetic\\not-an-app.exe", "", "relative-directory"],
	])("refuses invalid Explorer launch inputs before contacting the desktop: %s", async (target, args, cwd) => {
		await expect(
			execute(production, ["--quarterdeck-open-desktop-target", target, args, cwd], {
				timeout: 10000,
				windowsHide: true,
			}),
		).rejects.toMatchObject({
			code: 73,
			stderr: expect.stringContaining("invalid open arguments"),
		});
	});
	it("preserves the private Node IPC channel through native admission", async () => {
		const lock = join(root, "ipc.lock");
		const script = "process.send({admitted:require('node:fs').fstatSync(198).isFile()});process.disconnect();";
		const child = spawn(executable, ["--quarterdeck-test-exec", lock, process.execPath, "-e", script], {
			stdio: ["ignore", "ignore", "pipe", "ipc"],
			windowsHide: true,
		});
		const closed = new Promise<void>((accept) => child.once("close", () => accept()));
		try {
			const message = await new Promise<unknown>((accept, reject) => {
				let stderr = "";
				child.stderr?.on("data", (chunk: Buffer) => {
					stderr += chunk.toString();
				});
				const timer = setTimeout(
					() => reject(new Error(`Admitted Node IPC channel did not respond: ${stderr}`)),
					5000,
				);
				child.once("message", (value) => {
					clearTimeout(timer);
					accept(value);
				});
				child.once("error", (error) => {
					clearTimeout(timer);
					reject(error);
				});
				child.once("close", (code) => {
					clearTimeout(timer);
					reject(new Error(`Admitted IPC child exited ${code} before sending a message: ${stderr}`));
				});
			});
			expect(message).toEqual({ admitted: true });
			await closed;
			expect(child.exitCode).toBe(0);
		} finally {
			child.kill();
			await closed;
		}
	});
	it.each([
		[true, false],
		[true, true],
		[false, false],
		[false, true],
	])(
		"protects a surviving descendant (inherits admission=%s, launcher killed=%s)",
		async (inherits, killed) => {
			const lock = join(root, `survivor-${inherits}-${killed}.lock`);
			const { child, exited, stop } = launchSurvivor(lock, inherits);
			try {
				// Readiness comes from the descendant only after its admitted parent has exited.
				await ready(child);
				if (killed) {
					expect(child.kill()).toBe(true);
					await exited;
				}
				// Even without the launcher or an inherited descriptor in the command,
				// the watcher holds shared admission until the exact job drains.
				await expectBusy(lock, 76);
				if (!killed) expect(child.exitCode).toBeNull();
			} finally {
				await stop();
			}
			if (!killed) {
				expect(child.exitCode).toBe(0);
				// Normal exit must finish the watcher handoff, not leave cleanup running after the launcher exits.
				expect((await readdir(root)).some((name) => name.startsWith(`${basename(lock)}.launch-`))).toBe(false);
			}
			// On launcher loss the same boot must admit mutation once the backup drains the exact job.
			await release(lock, await acquire(lock));
		},
		30_000,
	);
	it("retains evidence after losing both monitors until a different Windows kernel is proven", async () => {
		const lock = join(root, "both-monitors-lost.lock");
		const { child, exited, stop } = launchSurvivor(lock, false, "abandon");
		try {
			await ready(child);
			expect(child.kill()).toBe(true);
			await exited;
			await expectBusy(lock, 74);
		} finally {
			await stop();
		}
		// The missing job and zero visible PIDs are not proof of a clean exit.
		await expectBusy(lock, 74);
		await release(lock, await acquire(lock, true));
		await release(lock, await acquire(lock));
	}, 30_000);
	it("finishes the same link preflight when the launcher exits before a slow managed command", async () => {
		const local = join(root, "AppData", "Local");
		const app = join(local, "Programs", "Quarterdeck");
		const metadata = join(local, "Quarterdeck", "installation");
		await mkdir(app, { recursive: true });
		await ensurePrivateDirectory(metadata);
		await copyFile(executable, join(app, "Quarterdeck.exe"));
		const lock = join(metadata, "admission.lock");
		const { child, exited, stop } = launchSurvivor(lock, false);
		try {
			await ready(child);
			const module = pathToFileURL(resolve("scripts/windows-link-admission.mjs")).href;
			const script = `import {assertWindowsLinkAdmissionAvailable} from ${JSON.stringify(module)};
await assertWindowsLinkAdmissionAvailable({userHome: ${JSON.stringify(root)}});`;
			const check = execute(process.execPath, ["--input-type=module", "-e", script], {
				timeout: 20000,
				windowsHide: true,
			});
			// Release the launcher only after the first real native refusal. The
			// watcher must keep the descriptor-free command protected on retry.
			await Promise.race([
				new Promise<void>((accept) => check.child.stdout?.once("data", () => accept())),
				check.then(() => {
					throw new Error("Link preflight skipped live admission.");
				}),
			]);
			expect(child.kill()).toBe(true);
			await exited;
			await stop();
			expect((await check).stdout).toContain("Waiting for Quarterdeck");
			await release(lock, await acquire(lock));
		} finally {
			await stop();
		}
	}, 30_000);
	it("matches runtime System birth, rejects damaged proof and requires a new kernel for modern and legacy launches", async () => {
		const lock = join(root, "legacy-marker.lock");
		const { child, stop } = launchSurvivor(lock, false);
		let markerPath: string;
		let marker: Buffer;
		try {
			await ready(child);
			const names = (await readdir(root)).filter((name) => name.startsWith(`${basename(lock)}.launch-`));
			expect(names).toHaveLength(1);
			markerPath = join(root, names[0]);
			marker = await readFile(markerPath);
			expect(marker).toHaveLength(56);
			expect(marker.subarray(0, 8)).toEqual(Buffer.from("QDLAUNC\x02"));
			const birth = marker.readBigUInt64LE(24).toString(16).padStart(16, "0");
			expect((await readRuntimeBootIdentity())?.split(":")[2]).toBe(birth);
		} finally {
			await stop();
		}
		expect(child.exitCode).toBe(0);
		await release(lock, await acquire(lock));
		// No monitor remains. A flipped GUID or birth byte is damage, not a reboot.
		for (const offset of [8, 24, 32, 40]) {
			const damaged = Buffer.from(marker);
			damaged[offset] ^= 0xff;
			await writeFile(markerPath, damaged);
			await expectBusy(lock, 75);
			expect(await readFile(markerPath)).toEqual(damaged);
		}
		await writeFile(markerPath, marker);
		await expectBusy(lock, 74);
		expect(await readFile(markerPath)).toEqual(marker);
		await release(lock, await acquire(lock, true));
		await expect(readFile(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
		const legacy = Buffer.from(marker.subarray(0, 24));
		legacy[7] = 1;
		await writeFile(markerPath, legacy, { flag: "wx" });
		await expectBusy(lock, 74);
		const observed = await readFile(markerPath);
		expect(observed.subarray(0, 24)).toEqual(legacy);
		expect(observed.subarray(24)).toEqual(marker.subarray(24));
		await expectBusy(lock, 74);
		await writeFile(markerPath, observed.subarray(0, 30));
		await expectBusy(lock, 75);
		await writeFile(markerPath, observed);
		await release(lock, await acquire(lock, true));
		await expect(readFile(markerPath)).rejects.toMatchObject({ code: "ENOENT" });
	}, 30_000);
	it("refuses a reparse-point ancestor and an unprotected metadata directory", async () => {
		const actual = join(root, "actual");
		await ensurePrivateDirectory(actual);
		const alias = join(root, "alias");
		await symlink(actual, alias, "junction");
		await expect(acquireDesktopMutation(executable, join(alias, "admission.lock"))).rejects.toMatchObject({
			code: "installation_changed",
		});
		await expectBusy(join(alias, "admission.lock"), 73, "parent directory: reparse point refused");
		// An unprotected parent outside the protected fixture has inherited broad access.
		const outside = await mkdtemp(join(resolve("desktop/.cache"), "unprotected-admission-"));
		try {
			await expectBusy(join(outside, "admission.lock"), 73, "protected metadata directory:");
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});
	it("refuses hard-linked lock files", async () => {
		const lock = join(root, "linked.lock");
		await writeFile(lock, "");
		await link(lock, join(root, "second-link.lock"));
		await expectBusy(lock, 73, "installation lock: not a regular single-link file");
	});
	it("refuses an Administrators access grant even inside protected metadata", async () => {
		const lock = join(root, "administrators-access.lock");
		// Prove the parent and initial lock pass admission before changing the DACL.
		await release(lock, await acquire(lock));
		await execute(resolveWindowsSystem32ExecutablePath("icacls.exe"), [lock, "/grant", "*S-1-5-32-544:(R)"], {
			timeout: 10_000,
			windowsHide: true,
		});
		await expectBusy(
			lock,
			73,
			"installation lock: DACL grants access to a principal other than the current user or LocalSystem",
		);
	});
	it("creates an owned shortcut with Windows app identity and preserves unrelated links", async () => {
		const target = join(root, "app target 项目.exe"),
			other = join(root, "other.exe"),
			shortcut = join(root, "Quarterdeck.lnk");
		await copyFile(executable, target);
		await copyFile(executable, other);
		const shortcutOperation = (operation: string, app = target) =>
			execute(executable, ["--quarterdeck-test-shortcut", operation, app, shortcut], {
				timeout: 10000,
				windowsHide: true,
			});
		await shortcutOperation("install");
		await shortcutOperation("install");
		await shortcutOperation("check");
		await expect(shortcutOperation("install", other)).rejects.toMatchObject({ code: 73 });
		await shortcutOperation("remove", other);
		await shortcutOperation("check");
		await shortcutOperation("remove");
		await expect(shortcutOperation("check")).rejects.toMatchObject({ code: 73 });
		await shortcutOperation("remove");
	});

	it.each(["QuarterdeckHost.exe", "host/Quarterdeck.exe"])(
		"repairs a Quarterdeck shortcut retargeted to %s",
		async (hostPath) => {
			const bootstrap = join(root, "Quarterdeck.exe");
			const host = join(root, hostPath);
			const shortcut = join(root, "Retargeted Quarterdeck.lnk");
			await copyFile(executable, bootstrap);
			await ensurePrivateDirectory(join(root, "host"));
			await copyFile(executable, host);
			const run = (operation: string, target: string) =>
				execute(executable, ["--quarterdeck-test-shortcut", operation, target, shortcut], {
					timeout: 10_000,
					windowsHide: true,
				});
			await run("install", host);
			await expect(run("check", bootstrap)).rejects.toMatchObject({ code: 73 });
			await run("install", bootstrap);
			await run("check", bootstrap);
			await run("remove", bootstrap);
		},
	);

	it("hands updates to Explorer outside the application job or refuses on the hosted ARM64 desktop", async () => {
		let expectRefusal = false;
		if (process.env.RUNNER_ENVIRONMENT === "github-hosted" && process.arch === "arm64") {
			// The hosted ARM64 image can have a shell HWND without a desktop in the ShellWindows collection.
			// Only an independent canonical lookup may select the refusal test, never a product error.
			const { stdout } = await execute(executable, ["--quarterdeck-test-explorer"], {
				timeout: 10_000,
				windowsHide: true,
			});
			const desktop = stdout.trim();
			expect(["present registered", "present not-found"]).toContain(desktop);
			expectRefusal = desktop === "present not-found";
		}
		const directory = join(root, "update-broker");
		await ensurePrivateDirectory(directory);
		const marker = join(directory, "ready"),
			finish = join(directory, "finish"),
			done = join(directory, "done"),
			script = join(directory, "Update.ps1"),
			lock = join(directory, "admission.lock");
		const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
		// Keep PowerShell alive until the assertion finishes rather than racing a fixed sleep.
		await writeFile(
			script,
			`\uFEFF[IO.File]::WriteAllText(${quote(marker)},$PID.ToString())
$timer = [Diagnostics.Stopwatch]::StartNew()
while (-not [IO.File]::Exists(${quote(finish)})) {
    if ($timer.ElapsedMilliseconds -ge 20000) { exit 1 }
    Start-Sleep -Milliseconds 50
}
[IO.File]::WriteAllText(${quote(done)},'done')`,
		);
		// The production helper is safe to run on the refusal path. Use the fixture's SW_HIDE only for success.
		const helper = expectRefusal ? production : executable;
		const main = `
require('node:fs').fstatSync(198);
const result = require('node:child_process').spawnSync(${JSON.stringify(helper)},
    ['--quarterdeck-update-window', ${JSON.stringify(script)}], {stdio:'inherit', windowsHide:true, timeout:10000});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
`;
		const handoff = execute(executable, ["--quarterdeck-test-exec", lock, process.execPath, "-e", main], {
			timeout: 35_000,
			windowsHide: true,
		});
		let failure: unknown;
		try {
			if (expectRefusal) {
				await expect(handoff).rejects.toMatchObject({
					code: 73,
					stderr: expect.stringContaining(
						"FindWindowSW returned S_FALSE, HRESULT 0x00000001); no worker launched.",
					),
				});
				// A fallback could start asynchronously; give it a chance to write its first receipt.
				await delay(2_000);
				await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
				await expect(readFile(done)).rejects.toMatchObject({ code: "ENOENT" });
				console.info("Hosted ARM64 Explorer handoff refused: shell window present, automation desktop not found.");
			} else {
				await handoff;
				const pid = await vi.waitFor(
					async () => {
						const value = Number(await readFile(marker, "utf8"));
						expect(Number.isInteger(value) && value > 0).toBe(true);
						return value;
					},
					{ timeout: 10_000 },
				);
				// Custody has drained and admission is exclusive while this PowerShell is still running.
				const lease = await acquire(lock);
				try {
					process.kill(pid, 0);
					await expect(readFile(done)).rejects.toMatchObject({ code: "ENOENT" });
				} finally {
					await release(lock, lease);
				}
			}
		} catch (error) {
			failure = error;
		} finally {
			try {
				await writeFile(finish, "");
				if (existsSync(marker)) {
					await vi.waitFor(async () => expect(await readFile(done, "utf8")).toBe("done"), { timeout: 10_000 });
				}
			} catch (cause) {
				failure ??= new Error("Synthetic Explorer worker cleanup was not confirmed.", { cause });
			}
		}
		if (failure) throw failure;
	}, 60_000);
});
