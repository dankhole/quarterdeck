import { spawn, spawnSync } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { desktopRoot, requireNativeDesktopTarget } from "./paths.mjs";
import { windowsDesktopIcon } from "./windows-icon.mjs";

/** Compile with the installed native MSVC toolchain, without depending on shell profile setup. */
export async function buildWindowsAdmission(output, { test = false, gui = false, labProfileRoot } = {}) {
	requireNativeDesktopTarget(process.arch);
	if (process.platform !== "win32") throw new Error("Windows admission requires a native Windows compiler.");
	const directory = dirname(resolve(output));
	await mkdir(directory, { recursive: true });
	let labHeader;
	if (labProfileRoot !== undefined) {
		const profile = await realpath(labProfileRoot);
		if (!basename(dirname(profile)).startsWith("quarterdeck-agent-lab-") || basename(profile) !== "native-profile")
			throw new Error("A compiled synthetic profile must belong to a disposable Agent Lab fixture.");
		labHeader = join(directory, "synthetic-profile.h");
		await writeFile(labHeader, `#define QUARTERDECK_ADMISSION_LAB_PROFILE L${JSON.stringify(profile)}\n`, "utf8");
	}
	const vswhere = join(
		process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
		"Microsoft Visual Studio",
		"Installer",
		"vswhere.exe",
	);
	const installation = spawnSync(
		vswhere,
		[
			"-latest",
			"-products",
			"*",
			"-requires",
			"Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
			"-property",
			"installationPath",
		],
		{ encoding: "utf8", windowsHide: true, timeout: 10000 },
	);
	if (installation.error || installation.status !== 0 || !installation.stdout.trim())
		throw new Error("Install native Visual Studio C++ Build Tools to compile Windows admission.");
	const toolchain = join(installation.stdout.trim(), "VC", "Auxiliary", "Build", "vcvarsall.bat");
	await windowsDesktopIcon(join(directory, "quarterdeck.ico"));
	// Opt CRT image probes into long paths without changing the selected host's executable identity.
	await copyFile(
		join(desktopRoot, "native/windows-installation-admission.manifest"),
		join(directory, "admission.manifest"),
	);
	await writeFile(join(directory, "admission.rc"), '1 ICON "quarterdeck.ico"\r\n');
	const argumentsForCompiler = [
		"/nologo",
		"/W4",
		"/WX",
		"/O2",
		"/utf-8",
		"/DUNICODE",
		"/D_UNICODE",
		"/D_CRT_SECURE_NO_WARNINGS",
		...(test ? ["/DQUARTERDECK_ADMISSION_TEST"] : []),
		...(labHeader ? [`/FI${labHeader}`] : []),
		join(desktopRoot, "native", "windows-installation-admission.c"),
		join(desktopRoot, "native", "windows-installation-selector.c"),
		join(desktopRoot, "native", "windows-shortcut.cpp"),
		join(desktopRoot, "native", "windows-explorer-shell.cpp"),
		join(desktopRoot, "native", "windows-launch-custody.c"),
		join(desktopRoot, "native", "windows-process-snapshot.c"),
		`/Fe${resolve(output)}`,
		`/Fo${directory}/`,
		"shell32.lib",
		"advapi32.lib",
		"bcrypt.lib",
		"ole32.lib",
		"oleaut32.lib",
		"uuid.lib",
		"propsys.lib",
		"admission.res",
	];
	const response = join(directory, "windows-admission.rsp");
	await writeFile(
		response,
		Buffer.from(`\uFEFF${argumentsForCompiler.map((argument) => `"${argument}"`).join("\r\n")}`, "utf16le"),
	);
	const batch = join(directory, "build-windows-admission.cmd");
	const batchPath = (path) => {
		if (/["\r\n]/u.test(path)) throw new Error("Invalid compiler path.");
		return `"${path.replaceAll("%", "%%")}"`;
	};
	await writeFile(
		batch,
		`@echo off\r\ncall ${batchPath(toolchain)} ${process.arch === "arm64" ? "arm64" : "x64"} >nul\r\nif errorlevel 1 exit /b 1\r\nrc.exe /nologo /fo admission.res admission.rc\r\nif errorlevel 1 exit /b 1\r\ncl.exe /nologo /W4 /WX /O2 /utf-8 /LD ${batchPath(join(desktopRoot, "native/windows-admission-isolation.c"))} /link /OUT:admission-isolation.node\r\nif errorlevel 1 exit /b 1\r\ncl.exe @windows-admission.rsp /link /MANIFEST:EMBED /MANIFESTINPUT:admission.manifest${gui ? " /SUBSYSTEM:WINDOWS /ENTRY:wmainCRTStartup" : ""}\r\nexit /b %errorlevel%\r\n`,
	);
	const command = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
	await new Promise((resolve, reject) => {
		const compiler = spawn(command, ["/d", "/s", "/c", ".\\build-windows-admission.cmd"], {
			cwd: directory,
			windowsHide: true,
			// Lab commands reserve stdout for machine-readable results, not compiler progress.
			stdio: labProfileRoot === undefined ? "inherit" : ["inherit", 2, 2],
		});
		const timeout = setTimeout(() => compiler.kill(), 120_000);
		compiler.once("error", (error) => {
			clearTimeout(timeout);
			reject(error);
		});
		compiler.once("close", (code, signal) => {
			clearTimeout(timeout);
			if (code === 0) resolve();
			else reject(new Error(`${command} exited with code ${code ?? signal ?? "unknown"}.`));
		});
	});
	return resolve(output);
}

export function compileWindowsPackagingAdmission() {
	return buildWindowsAdmission(join(desktopRoot, ".cache", "native", process.arch, "admission.exe"), { gui: true });
}

/** Wrap the renamed, fused hosts; compile products stay outside the app's resource tree. */
export async function installWindowsNativeAdmission(appPath, bootstrap) {
	bootstrap ??= await compileWindowsPackagingAdmission();
	const entries = await readdir(appPath);
	const hostDirectory = join(appPath, "host");
	await mkdir(hostDirectory);
	// Keep the verified package pair intact. The installer separately provisions
	// the stable dispatcher and its byte-identical Quarterdeck-watch.exe.
	for (const entry of entries) await rename(join(appPath, entry), join(hostDirectory, entry));
	await copyFile(bootstrap, join(appPath, "Quarterdeck.exe"));
	const resources = join(hostDirectory, "resources");
	const runtime = join(resources, "runtime");
	// Provider shims and shells invoke the real Node on PATH. The desktop
	// bootstrap already holds admission for Electron and its runtime child.
	await copyFile(bootstrap, join(runtime, "installation-admission.exe"));
	await copyFile(join(dirname(bootstrap), "admission-isolation.node"), join(runtime, "admission-isolation.node"));
	const bundle = JSON.parse(await readFile(join(runtime, "bundle-manifest.json"), "utf8"));
	const metadata = JSON.parse(await readFile(join(desktopRoot, "package.json"), "utf8"));
	await writeFile(
		join(resources, "desktop-shell.json"),
		JSON.stringify({
			name: metadata.name,
			bundleId: metadata.quarterdeckDesktop.bundleId,
			version: metadata.version,
			buildId: bundle.buildId,
			sourceSha: bundle.sourceSha,
		}),
	);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const { values } = parseArgs({ options: { output: { type: "string" }, test: { type: "boolean", default: false } } });
	if (!values.output) throw new Error("Pass --output for the native admission executable.");
	await buildWindowsAdmission(values.output, { test: values.test });
}
