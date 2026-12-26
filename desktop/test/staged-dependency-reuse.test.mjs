import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	canReuseStagedDependencies,
	hasReusableProductionLock,
	matchesStagedDependencies,
	readStagedDependencyReceipt,
	recordStagedDependencies,
} from "../scripts/staged-dependency-reuse.mjs";

const fixtures = [];
afterEach(async () => {
	await Promise.all(fixtures.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "quarterdeck-dependency-reuse-"));
	fixtures.push(root);
	const modules = join(root, "node_modules");
	const receiptPath = join(root, "receipt.json");
	await mkdir(join(modules, "example", "bin"), { recursive: true });
	const file = join(modules, "example", "bin", "dep.node");
	await writeFile(file, "native dependency");
	return { root, modules, receiptPath, file };
}

describe("staged Windows dependency reuse", () => {
	it("requires an explicit Windows local package opt-in", () => {
		expect(canReuseStagedDependencies(true, "package", "win32", "local")).toBe(true);
		expect(canReuseStagedDependencies(false, "package", "win32", "local")).toBe(false);
		expect(canReuseStagedDependencies(true, "package", "win32", "windows-unsigned")).toBe(false);
		expect(canReuseStagedDependencies(true, "package", "darwin", "local")).toBe(false);
		expect(canReuseStagedDependencies(true, "make", "win32", "local")).toBe(false);
	});

	it("requires integrity-pinned remote dependencies, never local link inputs", () => {
		const webpackLock = (dependency) => JSON.stringify({ packages: { "": {}, "node_modules/example": dependency } });
		expect(
			hasReusableProductionLock(webpackLock({ integrity: "sha512-example", resolved: "https://example.test/tar" })),
		).toBe(true);
		expect(hasReusableProductionLock(webpackLock({ resolved: "https://example.test/tar" }))).toBe(false);
		expect(hasReusableProductionLock(webpackLock({ link: true, resolved: "../local" }))).toBe(false);
	});

	it("verifies exact bytes and topology and refuses a different input key", async () => {
		const { modules, receiptPath, file } = await fixture();
		await recordStagedDependencies(modules, receiptPath, "key");
		const receipt = await readStagedDependencyReceipt(receiptPath);
		const matches = (key = "key") => matchesStagedDependencies(modules, receipt, key);
		expect(await matches()).toBe(true);
		expect(await matches("new-lock")).toBe(false);
		await writeFile(file, "native dependencY");
		expect(await matches()).toBe(false);
		await writeFile(file, "native dependency");
		expect(await matches()).toBe(true);
		await mkdir(join(modules, "added"));
		expect(await matches()).toBe(false);
		await rm(join(modules, "added"), { recursive: true });
		await rm(file);
		expect(await matches()).toBe(false);
	});

	it("rejects dependency junctions and does not publish or trust malformed receipts", async () => {
		const { root, modules, receiptPath } = await fixture();
		await recordStagedDependencies(modules, receiptPath, "key");
		const receipt = await readStagedDependencyReceipt(receiptPath);
		await rm(receiptPath);
		await symlink(join(modules, "example"), join(modules, "from-another-tree"), "junction");
		expect(await matchesStagedDependencies(modules, receipt, "key")).toBe(false);
		await recordStagedDependencies(modules, receiptPath, "key");
		expect(await readStagedDependencyReceipt(receiptPath)).toBeNull();
		await symlink(modules, join(root, "modules-junction"), "junction");
		expect(await matchesStagedDependencies(join(root, "modules-junction"), receipt, "key")).toBe(false);
		await writeFile(receiptPath, "{broken");
		expect(await readStagedDependencyReceipt(receiptPath)).toBeNull();
	});
});
