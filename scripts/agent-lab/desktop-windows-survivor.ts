import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { withDesktopPath } from "../../desktop/src/helper-path.js";
import { areFileSystemPathsEqual } from "../../src/core/path-comparison.js";
import { readWindowsSelection } from "../../src/desktop-install/windows-selection.js";
import { discoverRuntimeOwner } from "../../src/server/runtime-ownership.js";
import { type DesktopLabDriver, WINDOWS_LAB_GRACEFUL_CLOSE_MS } from "./desktop-driver";
import { listDesktopProcesses, sameDesktopProcess } from "./desktop-processes";
import { DesktopProcessEvidenceSchema } from "./desktop-types";
import { assertWindowsLockBusy, generationWitness, replaceWindowsLabGeneration } from "./desktop-windows-fixture";
import { exerciseSelectedWindowsDesktop } from "./desktop-windows-selected-launch";
import { writeJsonAtomic } from "./paths";

const execute = promisify(execFile);

// Detached Windows PowerShell can exit successfully without running -File.
// Use the lab runner's own Node, outside the synthetic installation. Only the
// late, unqualified lookup below should open A's Node and its adjacent data.
const waitScript = `
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
function signal(name) {
    fs.writeFileSync(name + '.tmp', String(process.pid));
    fs.renameSync(name + '.tmp', name);
}
let invoked = false;
signal('ready');
const timer = setInterval(() => {
    if (fs.existsSync('stop') || process.uptime() >= 300) {
        clearInterval(timer);
        signal('exited');
    } else if (!invoked && fs.existsSync('run')) {
        invoked = true;
        execFileSync('node.exe', ['read.cjs'], { windowsHide: true, stdio: 'ignore', timeout: 10000 });
    }
}, 100);
`;

const readScript = `
const fs = require('node:fs');
const path = require('node:path');
const executable = fs.realpathSync.native(process.execPath);
const witness = fs.readFileSync(path.join(path.dirname(executable), ${JSON.stringify(basename(generationWitness))}), 'utf8');
const result = path.join(__dirname, 'result');
fs.writeFileSync(result + '.tmp', JSON.stringify({ parent: process.ppid, executable, witness, path: process.env.PATH }));
fs.renameSync(result + '.tmp', result);
`;

async function waitForFile(path: string): Promise<string> {
	const deadline = Date.now() + 15_000;
	do {
		try {
			return await readFile(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		await delay(100);
	} while (Date.now() < deadline);
	throw new Error(`Windows generation witness did not publish ${basename(path)}.`);
}

/** Only for hidden, fake, non-crash smoke. The driver owns the final process
 * census, SDK close and any failure cleanup; never signal by name or PID here. */
export async function prepareWindowsGenerationSurvivor(
	driver: DesktopLabDriver,
	job: string,
	afterQuit: () => Promise<void>,
) {
	const { fixture } = driver;
	const { windowsInstallation: installation, manifest, config } = fixture;
	const main = manifest.processes.find((row) => row.pid === manifest.mainPid);
	const helper = manifest.processes.find((row) => row.pid === manifest.helperPid);
	if (
		!installation ||
		config.showWindow ||
		manifest.agent.mode !== "fake" ||
		!main?.startedAt ||
		!helper?.startedAt ||
		helper.parentPid !== main.pid
	)
		throw new Error("Windows generation proof requires the exact hidden lab app and runtime.");
	const { initial, metadataRoot } = installation;
	const node = join(initial.physicalAppPath, "host/resources/runtime/bin/node.exe");
	if (!(helper.command.startsWith(`"${node}" `) || helper.command.startsWith(`${node} `)))
		throw new Error("The original runtime did not execute the selected physical Node.");
	const lock = `generation-${initial.installId}.lock`;
	const directory = await mkdtemp(join(config.tempRoot, "generation-witness-"));
	const script = join(directory, "wait.cjs");
	await writeFile(script, waitScript);
	await writeFile(join(directory, "read.cjs"), readScript);
	const stop = () => writeFile(join(directory, "stop"), "stop");
	try {
		// Model an external command with the runtime's original bundled bin first.
		// Omit every fallback PATH entry: never resolve a user-installed interpreter.
		const path = withDesktopPath({}, node, [], "win32").PATH;
		if (path !== dirname(node))
			throw new Error("The Windows witness requires only the original bundled bin on PATH.");
		const pid = await driver.app.evaluate(
			async (_electron, { runner, directory, script, path }) => {
				const cp = process.getBuiltinModule("node:child_process");
				if (!cp) throw new Error("Missing Electron main child_process module.");
				return new Promise<number>((resolve, reject) => {
					const child = cp.spawn(runner, [script], {
						cwd: directory,
						// unref() alone only releases the event loop. Avoid libuv's
						// kill-on-parent-exit job; the outer non-breakaway job still
						// owns this process and is explicitly verified below.
						detached: true,
						windowsHide: true,
						stdio: "ignore",
						env: {
							SystemRoot: process.env.SystemRoot,
							USERPROFILE: directory,
							TEMP: directory,
							TMP: directory,
							PATH: path,
						},
					});
					child.once("error", reject);
					child.once("spawn", () => {
						child.unref();
						resolve(child.pid ?? 0);
					});
				});
			},
			{ runner: process.execPath, directory, script, path },
		);
		if (!pid || Number(await waitForFile(join(directory, "ready"))) !== pid)
			throw new Error("The Windows witness did not identify its own process.");
		const witness = (await listDesktopProcesses()).find((row) => row.pid === pid);
		if (!witness?.startedAt || witness.parentPid !== main.pid || !witness.command.includes(script))
			throw new Error("The Windows witness is not the original desktop's child.");
		const assertProtected = async () => {
			if (!(await listDesktopProcesses()).some((row) => sameDesktopProcess(row, witness)))
				throw new Error("The Windows witness exited before its late Node invocation completed.");
			if (!(await readdir(metadataRoot)).includes(`${lock}.launch-${job}`))
				throw new Error("The live Windows witness lost its original generation marker.");
			await execute(manifest.executablePath, ["--quarterdeck-test-job-member", job, String(pid)], {
				windowsHide: true,
				timeout: 5_000,
			});
		};
		await assertProtected();
		return async () => {
			let selectedDesktop: Awaited<ReturnType<typeof exerciseSelectedWindowsDesktop>>;
			try {
				const deadline = Date.now() + WINDOWS_LAB_GRACEFUL_CLOSE_MS;
				while (
					(await listDesktopProcesses()).some(
						(row) => sameDesktopProcess(row, main) || sameDesktopProcess(row, helper),
					)
				) {
					if (Date.now() >= deadline) throw new Error("The original Windows app and runtime did not exit.");
					await delay(100);
				}
				const evidence = DesktopProcessEvidenceSchema.parse(
					JSON.parse(await readFile(config.processEvidencePath, "utf8")),
				);
				const owner = await discoverRuntimeOwner(config.stateHome);
				if (
					evidence.phase !== "stopped" ||
					evidence.appPid !== main.pid ||
					evidence.helperPid !== helper.pid ||
					!evidence.generation ||
					owner?.claim.generation !== evidence.generation ||
					owner.claim.process.pid !== helper.pid ||
					owner.claim.process.creationIdentity !== helper.startedAt ||
					!owner.released ||
					owner.processState !== "dead"
				)
					throw new Error("The Windows runtime did not report a clean exit before activation.");
				await assertProtected();
				await afterQuit();
				const replacement = await replaceWindowsLabGeneration(installation, manifest.artifactDir);
				const invokeOriginalNode = async () => {
					await assertProtected();
					await assertWindowsLockBusy(installation, lock);
					await writeFile(join(directory, "run"), "run", { flag: "wx" });
					const result = z
						.object({
							parent: z.literal(pid),
							executable: z.string(),
							witness: z.literal("A"),
							path: z.literal(path),
						})
						.parse(JSON.parse(await waitForFile(join(directory, "result"))));
					if (
						!areFileSystemPathsEqual(result.executable, node) ||
						(await readWindowsSelection(metadataRoot))?.installId !== replacement.installId
					)
						throw new Error("The late Node invocation did not stay on A while B was running.");
				};
				selectedDesktop = await exerciseSelectedWindowsDesktop(
					fixture,
					replacement,
					evidence.generation,
					invokeOriginalNode,
				);
				await assertProtected();
				installation.replacement = replacement;
			} finally {
				await stop();
			}
			if (Number(await waitForFile(join(directory, "exited"))) !== pid)
				throw new Error("The Windows witness did not acknowledge its private stop request.");
			await writeJsonAtomic(join(manifest.artifactDir, "windows-generation-survivor.json"), {
				job,
				pid,
				startedAt: witness.startedAt,
				appPid: main.pid,
				helperPid: helper.pid,
				initialInstallId: initial.installId,
				selectedInstallId: installation.replacement.installId,
				originalGenerationProtected: true,
				selectedLaunchValidated: true,
				selectedDesktop,
				lateNodeFromOriginalPath: true,
				latePayload: "A",
				selectedPayload: "B",
				stopAcknowledged: true,
			});
		};
	} catch (error) {
		await stop();
		throw error;
	}
}
