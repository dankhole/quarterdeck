import { randomUUID } from "node:crypto";
import { link, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: Object.assign(vi.fn(), { [promisify.custom]: native }) }));
vi.mock("../../../src/core/private-directory.js", () => ({ ensurePrivateDirectory: vi.fn() }));
vi.mock("../../../src/server/runtime-process-identity.js", () => ({
	readRuntimeHostIdentity: async () => `win32:sha256:${"a".repeat(64)}`,
	readRuntimeProcessIdentity: async () => ({ pid: process.pid, creationIdentity: "windows:123456" }),
	inspectRuntimeProcess: vi.fn(),
	probeRuntimeProcess: vi.fn(),
}));

import { acquireWindowsDesktopMutation } from "../../../src/desktop-install/windows-admission.js";
import { inspectRuntimeProcess, probeRuntimeProcess } from "../../../src/server/runtime-process-identity.js";

let root: string;
let metadata: string;
let bootstrap: string;
const image = "synthetic verified bootstrap";
const acquire = () => acquireWindowsDesktopMutation(bootstrap, join(metadata, "admission.lock"));
const helpers = async () => (await readdir(metadata)).map((name) => join(metadata, name));

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "quarterdeck-windows-mutation-"));
	metadata = join(root, "installation");
	await mkdir(metadata);
	bootstrap = join(root, "source.exe");
	await writeFile(bootstrap, image);
	vi.mocked(inspectRuntimeProcess).mockReset().mockResolvedValue("live");
	vi.mocked(probeRuntimeProcess).mockReset().mockReturnValue("live");
	native.mockReset().mockResolvedValue({ stdout: JSON.stringify({ handle: "a", birth: "b" }) });
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

async function legacyHelper() {
	const directory = join(metadata, `.mutation-${randomUUID()}`);
	await mkdir(directory, { mode: 0o700 });
	return directory;
}

describe("Windows mutation helper recovery", () => {
	it("admits repairs past four empty and four populated legacy attempts without disturbing a preparing installer", async () => {
		const empty = await Promise.all(Array.from({ length: 4 }, legacyHelper));
		const full = await Promise.all(Array.from({ length: 4 }, legacyHelper));
		for (const directory of full) await writeFile(join(directory, "admission.exe"), image);
		const release = await acquire();
		await writeFile(join(empty[0], "admission.exe"), image);
		await rm(bootstrap);
		await release();
		expect((await helpers()).sort()).toEqual([...empty, ...full].sort());
		for (const directory of [empty[0], ...full])
			expect(await readFile(join(directory, "admission.exe"), "utf8")).toBe(image);
		for (const directory of empty.slice(1)) expect(await readdir(directory)).toEqual([]);
	});

	it.each(["extra", "changed", "hardlink", "junction"])(
		"never follows, executes or removes %s legacy evidence",
		async (kind) => {
			const directory = await legacyHelper();
			const helper = join(directory, "admission.exe");
			const outside = join(root, "outside");
			await mkdir(outside);
			await writeFile(join(outside, "admission.exe"), image);
			if (kind === "junction") {
				await rm(directory, { recursive: true });
				await symlink(outside, directory, "junction");
			} else if (kind === "hardlink") await link(join(outside, "admission.exe"), helper);
			else await writeFile(kind === "extra" ? join(directory, "notes") : helper, "not the helper");
			const entries = await readdir(directory);
			await (await acquire())();
			expect(native.mock.calls[0][0]).not.toContain(directory);
			expect(await readdir(directory)).toEqual(entries);
			expect(await readFile(join(outside, "admission.exe"), "utf8")).toBe(image);
		},
	);

	it.each([
		{ handle: "0", birth: "b" },
		{ handle: "a", birth: "0000000000000000" },
	])("refuses a zero lease identity without guessing a release handle ($handle, $birth)", async (lease) => {
		native.mockResolvedValueOnce({ stdout: JSON.stringify(lease) });
		await expect(acquire()).rejects.toMatchObject({ code: "incomplete_installation" });
		expect(native).toHaveBeenCalledTimes(1);
		expect(await helpers()).toHaveLength(1);
	});

	it("distinguishes explicit native refusals from interrupted acquisitions, then reclaims only proven-dead copies", async () => {
		native.mockRejectedValueOnce({ code: 76 });
		await expect(acquire()).rejects.toMatchObject({ code: "installation_in_use" });
		expect(await helpers()).toEqual([]);
		for (let i = 0; i < 4; i++) {
			native.mockResolvedValueOnce({ stdout: "torn lease" });
			await expect(acquire()).rejects.toMatchObject({ code: "incomplete_installation" });
		}
		const retained = await helpers();
		expect(retained).toHaveLength(4);
		vi.mocked(inspectRuntimeProcess).mockResolvedValue("unknown");
		await expect(acquire()).rejects.toMatchObject({ code: "installation_in_use" });
		expect(await helpers()).toEqual(retained);
		expect(inspectRuntimeProcess).toHaveBeenCalledWith({ pid: process.pid, creationIdentity: "windows:123456" });
		await writeFile(retained[0], "");
		await writeFile(retained[1], image.slice(0, 4));
		vi.mocked(probeRuntimeProcess).mockReturnValue("dead");
		await writeFile(bootstrap, "new build");
		await (await acquire())();
		expect(await helpers()).toEqual([retained[1]]);
		expect(await readFile(retained[1], "utf8")).toBe(image.slice(0, 4));
	});

	it("bounds simultaneous preparations even when their preflight scans overlap", async () => {
		const results = await Promise.allSettled(Array.from({ length: 8 }, acquire));
		const admitted = results.filter((result) => result.status === "fulfilled");
		expect(admitted.length).toBeLessThanOrEqual(4);
		expect(await helpers()).toHaveLength(admitted.length);
		for (const result of results) {
			if (result.status === "fulfilled") await result.value();
			else expect(result.reason).toMatchObject({ code: "installation_in_use" });
		}
		expect(await helpers()).toEqual([]);
		await (await acquire())();
	});

	it("leaves live helpers intact when a contender is refused, including an unfinished copy", async () => {
		const release = await acquire();
		const [path] = await helpers();
		await writeFile(path, image.slice(0, 3));
		native.mockRejectedValueOnce({ code: 76 });
		await expect(acquire()).rejects.toMatchObject({ code: "installation_in_use" });
		expect(await readFile(path, "utf8")).toBe(image.slice(0, 3));
		await writeFile(path, image);
		await release();
		expect(await helpers()).toEqual([]);
	});

	it("does not retire a helper on the strength of an unknown or foreign identity", async () => {
		native.mockResolvedValueOnce({ stdout: "torn lease" });
		await expect(acquire()).rejects.toMatchObject({ code: "incomplete_installation" });
		const [path] = await helpers();
		const foreign = path.replace("a".repeat(64), "f".repeat(64));
		await rename(path, foreign);
		vi.mocked(probeRuntimeProcess).mockReturnValue("dead");
		await (await acquire())();
		expect(probeRuntimeProcess).not.toHaveBeenCalled();
		expect(await readFile(foreign, "utf8")).toBe(image);
	});

	it("never executes or deletes a substituted release helper or retries an ambiguous close", async () => {
		const release = await acquire();
		const [path] = await helpers();
		await rename(path, join(root, "original"));
		await writeFile(path, "unrelated bytes");
		const closing = release();
		expect(release()).toBe(closing);
		await expect(closing).rejects.toMatchObject({ code: "incomplete_installation" });
		expect(native).toHaveBeenCalledTimes(1);
		vi.mocked(probeRuntimeProcess).mockReturnValue("dead");
		await (await acquire())();
		expect(await readFile(path, "utf8")).toBe("unrelated bytes");
	});
});
