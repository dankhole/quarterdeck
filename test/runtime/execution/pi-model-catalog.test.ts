import { afterEach, describe, expect, it, vi } from "vitest";

import { loadPiModelCatalog, parsePiModelCatalog } from "../../../src/config/pi-model-catalog.js";
import { PiModelDiscoveryError } from "../../../src/config/pi-model-discovery-error.js";
import { PiModelDiscoveryPool } from "../../../src/config/pi-model-discovery-pool.js";
import { runtimePiOptionsSchema } from "../../../src/core/api/board.js";

const { prepareDiscovery } = vi.hoisted(() => ({
	prepareDiscovery: vi.fn(async () => ({
		binary: process.execPath,
		args: [
			"--input-type=module",
			"--eval",
			`import { createInterface } from 'node:readline';
console.log('{"ready":true}');
for await (const line of createInterface({input: process.stdin})) {
  if (line !== 'refresh' || process.env.PI_OFFLINE !== '1') throw new Error('private details');
  console.log('{"models":[{"provider":"alpha","id":"ready"}]}');
}`,
		],
		installationKey: "synthetic",
	})),
}));
vi.mock("../../../src/config/pi-model-discovery.js", () => ({ preparePiModelDiscovery: prepareDiscovery }));

const models = [
	{ provider: "alpha", id: "shared-model" },
	{ provider: "beta", id: "shared-model" },
	{ provider: "local", id: "qwen:7b" },
];
const pool = new PiModelDiscoveryPool();
afterEach(() => vi.clearAllMocks());

describe("Pi model catalog", () => {
	it("retains exact provider/model identities including local model tags without forwarding other fields", () => {
		expect(parsePiModelCatalog(JSON.stringify({ models, unavailableReason: "private-secret" }))).toEqual({ models });
		expect(parsePiModelCatalog(JSON.stringify({ models: [models[0], models[0]] })).models).toHaveLength(1);
		expect(parsePiModelCatalog(JSON.stringify({ models: [{ ...models[0], apiKey: "private-secret" }] }))).toEqual({
			models: [models[0]],
		});
	});
	it("keeps valid thinking levels in the catalog only and deduplicates by provider and model ID", () => {
		const withLevels = { ...models[0], thinkingLevels: ["low", "medium", "xhigh"] };
		const parsed = parsePiModelCatalog(
			JSON.stringify({ models: [withLevels, { ...models[0], thinkingLevels: ["off"] }, ...models.slice(1)] }),
		);
		expect(parsed.models).toEqual([withLevels, ...models.slice(1)]);
		expect(runtimePiOptionsSchema.parse({ model: withLevels })).toStrictEqual({ model: models[0] });
	});

	it("drops malformed or unknown optional levels without rejecting the catalog", () => {
		const withEmptyLevels = { ...models[1], thinkingLevels: [] };
		for (const thinkingLevels of [null, "low", ["high", "private-secret"]]) {
			const parsed = parsePiModelCatalog(
				JSON.stringify({ models: [{ ...models[0], thinkingLevels }, withEmptyLevels] }),
			);
			expect(JSON.stringify(parsed)).toBe(JSON.stringify({ models: [models[0], withEmptyLevels] }));
		}
	});

	it("handles native empty catalogs and rejects malformed output without reflecting it", () => {
		expect(parsePiModelCatalog('{"models":[]}')).toEqual({ models: [] });
		for (const output of [
			"secret-error",
			JSON.stringify({ models: [{ provider: "alpha", id: 42, apiKey: "private-secret" }] }),
			JSON.stringify({ models: [{ provider: "alpha", id: "https://secret?key=value" }] }),
		]) {
			expect(() => parsePiModelCatalog(output)).toThrow("Pi model discovery returned an invalid catalog.");
			expect(() => parsePiModelCatalog(output)).not.toThrow(/private-secret|secret-error|key=value/);
		}
	});

	it("verifies the Pi installation and requests metadata directly without a CLI probe", async () => {
		const cwd = process.cwd();
		try {
			await expect(loadPiModelCatalog(cwd, pool)).resolves.toEqual({ models: [{ provider: "alpha", id: "ready" }] });
			expect(prepareDiscovery).toHaveBeenCalledExactlyOnceWith("pi", cwd);
		} finally {
			await pool.close();
		}
	});

	it("reports an unsupported Pi installation without launching a lookup", async () => {
		prepareDiscovery.mockRejectedValueOnce(new PiModelDiscoveryError("version"));
		await expect(loadPiModelCatalog(process.cwd(), pool)).rejects.toMatchObject({
			reason: "version",
			stage: "installation",
			message: expect.stringMatching(/^Model discovery requires a supported Pi release: [\d., ]+\.$/),
		});
	});
});
