import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { OwnedProcessSnapshotSession } from "../../src/server/owned-process-snapshot.js";
import { startAdmittedRuntime } from "../../src/server/runtime-launch.js";
import { RuntimeOwnershipLease } from "../../src/server/runtime-ownership.js";
import { assertRuntimeWriteAdmission, RuntimeWriteAdmissionError } from "../../src/state/runtime-write-admission.js";

const home = process.env.HOME;
assert(home && process.env.USERPROFILE === home && process.env.QUARTERDECK_STATE_HOME === join(home, "state"));
assert.equal(process.platform, "win32");
const runtime = await startAdmittedRuntime({
	quarterdeckVersion: "shutdown-retry-test",
	nativeUiAvailable: false,
	hostSimulationConfigPath: null,
	skipShutdownCleanup: false,
	desktopStartup: null,
});
const released = join(home, "state/runtime-ownership/released", `${runtime.ready.runtimeGeneration}.json`);
const query = OwnedProcessSnapshotSession.prototype.queryWindows;
let observations = 0;
OwnedProcessSnapshotSession.prototype.queryWindows = async function (this: OwnedProcessSnapshotSession) {
	if (++observations === 2) throw new Error("Synthetic verification failure");
	return await query.call(this);
};
const release = RuntimeOwnershipLease.prototype.release;
let releases = 0;
RuntimeOwnershipLease.prototype.release = async function (this: RuntimeOwnershipLease) {
	++releases;
	return await release.call(this);
};
const first = await runtime.shutdown(true);
assert(first.status === "incomplete");
assert.deepEqual(first.reasons, ["processes_unconfirmed"]);
assert.equal(observations, 2);
assert.equal(existsSync(released), false);
const write = () => assertRuntimeWriteAdmission(join(home, "state/config.json"));
assert.throws(write, RuntimeWriteAdmissionError);
assert.equal((await runtime.shutdown(true)).status, "clean");
assert.throws(write, RuntimeWriteAdmissionError);
assert.equal((await runtime.shutdown(true)).status, "clean");
assert.equal(existsSync(released), true);
assert.equal(releases, 1);
console.log("Retried verification without reopening writes.");
