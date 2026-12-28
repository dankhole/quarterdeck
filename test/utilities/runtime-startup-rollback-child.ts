import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ZodError } from "zod";
import { startAdmittedRuntime } from "../../src/server/runtime-launch.js";
import { RuntimeOwnershipLease } from "../../src/server/runtime-ownership.js";

const home = process.env.HOME;
assert(home && process.env.USERPROFILE === home && process.env.QUARTERDECK_STATE_HOME === join(home, "state"));
const ownership = join(home, "state", "runtime-ownership");

// Corrupt only the publication input, after the real listener has bound. Reject
// inside the lease's write queue so markStopping also sees the failed write.
const markReady = RuntimeOwnershipLease.prototype.markReady;
let publicationError: unknown;
let generation: string | undefined;
RuntimeOwnershipLease.prototype.markReady = async function (this: RuntimeOwnershipLease, endpoint) {
	assert(endpoint.port > 0);
	generation = this.generation;
	assert(existsSync(join(ownership, "custody-dirty", `${generation}.json`)));
	try {
		await markReady.call(this, { ...endpoint, port: 0 });
	} catch (error) {
		publicationError = error;
		throw error;
	}
};

await assert.rejects(
	startAdmittedRuntime({
		quarterdeckVersion: "startup-rollback-test",
		nativeUiAvailable: false,
		hostSimulationConfigPath: null,
		skipShutdownCleanup: false,
		desktopStartup: null,
	}),
	(error: unknown) =>
		error === publicationError &&
		error instanceof ZodError &&
		error.issues.some((issue) => issue.path.join(".") === "endpoint.port"),
);
// Release must already be visible to the caller, not just at process exit.
assert(existsSync(join(ownership, "released", `${generation}.json`)));
console.log("Original ready publication error returned.");
