import { describe, expect, it } from "vitest";
import {
	parseNativeWindowsProcesses,
	WindowsSnapshotError,
} from "../../../src/core/windows-native-process-snapshot.js";
import { createRuntimeOwnedProcessShutdown } from "../../../src/server/owned-process-shutdown.js";

const owner = { pid: 100, parentPid: 42, creationTime: "639018475999999990", creationTicks: "639018475999999999" };
const observer = {
	pid: 500,
	parentPid: owner.pid,
	creationTime: "639018480000000000",
	creationTicks: "639018480000000002",
};
const child = { ...observer, pid: 501 };
const wire = (rows: unknown[]) => `${JSON.stringify(rows)}\n`;

describe("packaged Windows process reader", () => {
	it("excludes the requesting observer but no sibling with a matching birth time", () => {
		expect(parseNativeWindowsProcesses(wire([observer, owner, child]), observer.pid, owner.pid)).toEqual([
			owner,
			child,
		]);
	});
	it.each([
		wire([]),
		wire([owner]),
		wire([observer]),
		wire([owner, { ...observer, parentPid: 42 }]),
		wire([owner, observer, child, child]),
		wire([owner, observer, { ...child, creationTime: null }]),
		wire([owner, observer, { ...child, creationTime: 123 }]),
		wire([owner, observer, { ...child, creationTicks: undefined }]),
		wire([owner, observer, { ...child, creationTicks: "639018480000000010" }]),
		wire([owner, observer, { ...child, creationTicks: "63901848000000000a" }]),
		wire([{ ...owner, creationTime: observer.creationTime, creationTicks: "639018480000000003" }, observer]),
		wire([owner, observer, { ...child, pid: 0 }]),
		wire([owner, observer]).trim(),
		"[{",
	])("refuses missing, ambiguous or partial native observations (%#)", (value) => {
		expect(() => parseNativeWindowsProcesses(value, observer.pid, owner.pid)).toThrow(WindowsSnapshotError);
	});
	it("reports which snapshot failed without leaking command output or treating timeout as absence", async () => {
		const reports: unknown[] = [];
		const stop = createRuntimeOwnedProcessShutdown({
			getRootPids: () => [child.pid],
			snapshot: async () => {
				throw new WindowsSnapshotError("timeout");
			},
			onUnconfirmed: (report) => reports.push(report),
		});
		expect(await stop(() => {})).toEqual({ status: "unconfirmed" });
		expect(reports[0]).toMatchObject({
			snapshot: { phase: "initial", failure: "timeout", durationMs: expect.any(Number) },
			coverageUncertain: true,
		});
	});
});
