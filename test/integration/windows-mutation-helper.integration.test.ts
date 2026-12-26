import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { acquireWindowsDesktopMutation } from "../../src/desktop-install/windows-admission.js";

const execute = promisify(execFile);

it.skipIf(process.platform !== "win32")(
	"acquires and releases through a long private helper path beyond MAX_PATH",
	async () => {
		const parent = resolve("desktop/.cache/test-results");
		await mkdir(parent, { recursive: true });
		const root = await mkdtemp(join(parent, "mutation-"));
		try {
			const bootstrap = join(root, "admission.exe");
			await execute(
				process.execPath,
				[resolve("desktop/scripts/windows-native-admission.mjs"), "--output", bootstrap, "--test"],
				{
					timeout: 120_000,
					windowsHide: true,
				},
			);
			// The native lock protocol takes a canonical, non-namespaced path. The
			// private helper executable itself must work well beyond MAX_PATH.
			const metadata = join(root, "long private metadata 项目".padEnd(Math.max(0, 215 - root.length), "a"));
			const lock = join(metadata, "admission.lock");
			const old = Array.from({ length: 4 }, () => `.mutation-${randomUUID()}`);
			for (const directory of old) {
				await mkdir(join(metadata, directory), { recursive: true });
				await writeFile(join(metadata, directory, "admission.exe"), "earlier interrupted build");
			}
			const release = await acquireWindowsDesktopMutation(bootstrap, lock);
			try {
				const retained = (await readdir(metadata)).find((name) => name.endsWith(".exe"));
				expect(retained && join(metadata, retained).length).toBeGreaterThan(260);
				await expect(rm(lock)).rejects.toThrow();
			} finally {
				await release();
			}
			const releaseAgain = await acquireWindowsDesktopMutation(bootstrap, lock);
			try {
				await rm(bootstrap);
			} finally {
				await releaseAgain();
			}
			await rm(lock);
			expect((await readdir(metadata)).filter((name) => name.startsWith(".mutation-")).sort()).toEqual(old.sort());
			for (const directory of old) {
				expect(await readFile(join(metadata, directory, "admission.exe"), "utf8")).toBe(
					"earlier interrupted build",
				);
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	},
	150_000,
);
