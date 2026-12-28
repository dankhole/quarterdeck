import { describe, expect, it, vi } from "vitest";
import { RuntimeServerResources } from "../../../src/server/runtime-server-resources";

describe("runtime server resource phases", () => {
	it.each([true, false])("drains every producer even after a synchronous failure (writable: %s)", async (writable) => {
		const resources = new RuntimeServerResources();
		const failure = new Error("producer failed");
		resources.producer(() => {
			throw failure;
		});
		const stopped = vi.fn(async () => {});
		resources.producer(stopped);
		expect(await resources.stopProducers(() => writable)).toEqual([failure]);
		expect(stopped).toHaveBeenCalledExactlyOnceWith(writable);
	});
	it("prepares only acquired resources with writes disabled on failed startup", async () => {
		const resources = new RuntimeServerResources();
		const stop = vi.fn();
		const rollback = vi.fn();
		resources.producer(stop);
		resources.onStartupFailure(rollback);
		expect(await resources.prepareRollback()).toEqual([]);
		expect(rollback).toHaveBeenCalledOnce();
		expect(stop).toHaveBeenCalledExactlyOnceWith(false);
	});
	it.each(["rollback", "shutdown"])(
		"keeps transport teardown in reverse acquisition order during %s",
		async (path) => {
			const resources = new RuntimeServerResources();
			const calls: string[] = [];
			const failures: unknown[] = [];
			const failure = new Error("bridge failed");
			resources.onClose("access", () => {
				calls.push("access");
			});
			resources.onClose("rollbackOnly", () => {
				calls.push("rollback");
			});
			resources.onClose("observers", () => {
				calls.push("observer");
			});
			resources.onClose("transport", () => {
				calls.push("http");
			});
			resources.onClose("transport", async () => {
				calls.push("bridge");
				throw failure;
			});
			if (path === "rollback") {
				await resources.dispose("rollback", failures);
				expect(calls).toEqual(["bridge", "http", "observer", "rollback", "access"]);
			} else {
				await resources.dispose("observers", failures);
				await resources.dispose("access", failures);
				await resources.dispose("transport", failures);
				expect(calls).toEqual(["observer", "access", "bridge", "http"]);
			}
			expect(failures).toEqual([failure]);
		},
	);
});
