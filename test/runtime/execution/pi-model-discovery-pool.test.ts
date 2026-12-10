import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";

import { parsePiModelCatalog } from "../../../src/config/pi-model-catalog.js";
import { PiModelDiscoveryPool } from "../../../src/config/pi-model-discovery-pool.js";
import type { PiModelDiscoveryCommand } from "../../../src/config/pi-model-discovery-worker.js";

const cwd = process.cwd();
const pools: PiModelDiscoveryPool[] = [];

function pool(overrides: Partial<{ startupMs: number; lookupMs: number; idleMs: number }> = {}) {
	const instance = new PiModelDiscoveryPool({ startupMs: 4_000, lookupMs: 4_000, idleMs: 60_000, ...overrides });
	pools.push(instance);
	return instance;
}

afterEach(async () => {
	await Promise.all(pools.splice(0).map((instance) => instance.close()));
});

function command(source: string, installationKey = "installation-a"): PiModelDiscoveryCommand {
	return { binary: process.execPath, args: ["--input-type=module", "--eval", source], installationKey };
}

const preamble = `import { createInterface } from 'node:readline';
const requests = createInterface({input: process.stdin})[Symbol.asyncIterator]();`;
const ready = `console.log('{"ready":true}');`;
const count = `let count = 0;
for await (const request of requests) {
  if (request !== 'refresh') process.exit(91);
  console.log(++count);
}`;
const counter = command(`${preamble}\n${ready}\n${count}`);

describe("Pi metadata worker retention and transport", () => {
	it("reuses imports only for the same project directory and verified installation", async () => {
		const instance = pool();
		await expect(instance.read(counter, cwd, Number)).resolves.toBe(1);
		await expect(instance.read(counter, cwd, Number)).resolves.toBe(2);
		const changedInstall = { ...counter, installationKey: "installation-b" };
		await expect(instance.read(changedInstall, cwd, Number)).resolves.toBe(1);
		await expect(instance.read(changedInstall, dirname(cwd), Number)).resolves.toBe(1);
	});

	it("keeps an overlapping project independent and retains only the original worker", async () => {
		const instance = pool();
		await instance.read(counter, cwd, Number);
		const results = await Promise.all([
			instance.read(counter, cwd, Number),
			instance.read(counter, dirname(cwd), Number),
		]);
		expect(results).toEqual([2, 1]);
		await expect(instance.read(counter, cwd, Number)).resolves.toBe(3);
	});

	it("retires the idle worker and fences new launches on shutdown", async () => {
		const instance = pool({ idleMs: 30 });
		await expect(instance.read(counter, cwd, Number)).resolves.toBe(1);
		await delay(100);
		await expect(instance.read(counter, cwd, Number)).resolves.toBe(1);
		await instance.close();
		await expect(instance.read(counter, cwd, Number)).rejects.toMatchObject({ reason: "launch", stage: "startup" });
	});

	it("does not charge cold imports to the lookup deadline", async () => {
		const instance = pool({ lookupMs: 250 });
		const slowStart = command(`
${preamble}
await new Promise(resolve => setTimeout(resolve, 350));
${ready}
${count}`);
		await expect(instance.read(slowStart, cwd, Number)).resolves.toBe(1);
	});

	it("distinguishes startup and lookup timeouts and discards a failed worker", async () => {
		const starting = pool({ startupMs: 150 });
		await expect(
			starting.read(command(`${preamble}\nfor await (const _ of requests) {}`), cwd, Number),
		).rejects.toMatchObject({
			reason: "timeout",
			stage: "startup",
		});
		const lookingUp = pool({ lookupMs: 150 });
		await expect(
			lookingUp.read(command(`${preamble}\n${ready}\nfor await (const _ of requests) {}`), cwd, Number),
		).rejects.toMatchObject({ reason: "timeout", stage: "lookup" });
		await expect(lookingUp.read(counter, cwd, Number)).resolves.toBe(1);
	});

	it("discards a worker that sends invalid or overlimit protocol output", async () => {
		const instance = pool();
		for (const response of [`console.log('private detail')`, `process.stdout.write('x'.repeat(1024 * 1024 + 1))`]) {
			const invalid = command(`${preamble}\n${ready}\nfor await (const _ of requests) { ${response}; }`);
			await expect(instance.read(invalid, cwd, parsePiModelCatalog)).rejects.toMatchObject({
				reason: "format",
				stage: "lookup",
				message: "Pi model discovery returned an invalid catalog.",
			});
		}
		await expect(instance.read(counter, cwd, Number)).resolves.toBe(1);
	});
});
