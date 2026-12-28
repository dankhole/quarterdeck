import { describe, expect, it, vi } from "vitest";

import { createStructuredShutdownPreparation } from "../../../src/execution";

describe("createStructuredShutdownPreparation", () => {
	it("shares confirmation, retries only a failed stop, and retains success", async () => {
		const finalizeProjects = vi.fn(async () => {});
		const stopOwners = vi.fn(async () => {}).mockRejectedValueOnce(new Error("unconfirmed"));
		const shutdown = createStructuredShutdownPreparation({ finalizeProjects, stopOwners });
		const first = shutdown.stop(true);
		expect(shutdown.stop(false)).toBe(first);
		await expect(first).rejects.toThrow("unconfirmed");
		await shutdown.sealPersistence();
		await Promise.all([shutdown.stop(false), shutdown.stop(false)]);
		await shutdown.stop(true);
		expect(finalizeProjects).toHaveBeenCalledOnce();
		expect(finalizeProjects).toHaveBeenCalledBefore(stopOwners);
		expect(stopOwners).toHaveBeenCalledTimes(2);
	});

	it("never opens project writes when confirmation first runs after the persistence barrier", async () => {
		const finalizeProjects = vi.fn(async () => {});
		const stopOwners = vi.fn(async () => {});
		const shutdown = createStructuredShutdownPreparation({ finalizeProjects, stopOwners });
		await shutdown.sealPersistence();
		await shutdown.stop(true);
		expect(finalizeProjects).not.toHaveBeenCalled();
		expect(stopOwners).toHaveBeenCalledOnce();
	});

	it("reports durable failure even after process confirmation succeeds on retry", async () => {
		const failure = new Error("ownership journal failed");
		const finalizeProjects = vi.fn(async () => {}).mockRejectedValueOnce(failure);
		const stopOwners = vi.fn(async () => {}).mockRejectedValueOnce(new Error("unconfirmed"));
		const shutdown = createStructuredShutdownPreparation({ finalizeProjects, stopOwners });
		await expect(shutdown.stop(true)).rejects.toThrow("unconfirmed");
		await expect(shutdown.sealPersistence()).rejects.toBe(failure);
		await shutdown.stop(false);
		await expect(shutdown.sealPersistence()).rejects.toBe(failure);
		expect(finalizeProjects).toHaveBeenCalledOnce();
		expect(stopOwners).toHaveBeenCalledTimes(2);
	});
});
