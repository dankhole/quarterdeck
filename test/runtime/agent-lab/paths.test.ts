import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeJsonAtomic } from "../../../scripts/agent-lab/paths";

vi.mock("node:fs/promises", { spy: true });

const locked = (code: string) => Object.assign(new Error(`rename failed: ${code}`), { code });

let directory: string;
const originalPlatform = process.platform;

beforeEach(async () => {
	directory = await fs.mkdtemp(join(tmpdir(), "quarterdeck-lab-evidence-"));
});

afterEach(async () => {
	vi.useRealTimers();
	Object.defineProperty(process, "platform", { value: originalPlatform });
	vi.restoreAllMocks();
	await fs.rm(directory, { recursive: true, force: true });
});

function onPlatform(platform: NodeJS.Platform): void {
	Object.defineProperty(process, "platform", { value: platform });
}

async function temporaryFiles(): Promise<string[]> {
	return (await fs.readdir(directory)).filter((name) => name.includes(".tmp-"));
}

describe("agent-lab atomic evidence writes", () => {
	it.each(["EPERM", "EACCES", "EBUSY"])(
		"retries a transient Windows %s rename without replacing prior evidence early",
		async (code) => {
			onPlatform("win32");
			const path = join(directory, "desktop-manifest.json");
			await fs.writeFile(path, '"previous"\n');
			vi.mocked(fs.rename).mockImplementationOnce(async () => {
				expect(await fs.readFile(path, "utf8")).toBe('"previous"\n');
				throw locked(code);
			});
			await writeJsonAtomic(path, { status: "stopped" });
			expect(fs.rename).toHaveBeenCalledTimes(2);
			expect(await fs.readFile(path, "utf8")).toBe('{\n  "status": "stopped"\n}\n');
			expect(await temporaryFiles()).toEqual([]);
		},
	);

	it("bounds repeated Windows lock failures and leaves the previous manifest intact", async () => {
		onPlatform("win32");
		const path = join(directory, "desktop-manifest.json");
		await fs.writeFile(path, '"previous"\n');
		const error = locked("EPERM");
		vi.mocked(fs.rename).mockRejectedValue(error);
		await expect(writeJsonAtomic(path, { status: "stopped" })).rejects.toBe(error);
		expect(fs.rename).toHaveBeenCalledTimes(5);
		expect(await fs.readFile(path, "utf8")).toBe('"previous"\n');
		expect(await temporaryFiles()).toEqual([]);
	});

	it.each([
		["win32", "ENOENT"],
		["linux", "EPERM"],
	] as const)("does not retry %s %s failures", async (platform, code) => {
		onPlatform(platform);
		const path = join(directory, "desktop-manifest.json");
		const error = locked(code);
		vi.mocked(fs.rename).mockRejectedValue(error);
		await expect(writeJsonAtomic(path, { status: "starting" })).rejects.toBe(error);
		expect(fs.rename).toHaveBeenCalledTimes(1);
		expect(await temporaryFiles()).toEqual([]);
	});
});
