import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerRecoverCommand } from "../../../src/commands/recover.js";

const mocks = vi.hoisted(() => ({
	lease: { canonicalStateHome: "/synthetic/state" },
	inspect: vi.fn<() => Promise<{ recoveryRequired: boolean }>>(),
	acknowledge: vi.fn<() => Promise<{ recoveryRequired: boolean }>>(),
	maintenance: vi.fn(),
	release: vi.fn(),
}));

vi.mock("../../../src/server/runtime-ownership.js", () => ({
	withRuntimeMaintenance: async (
		home: string,
		operation: (lease: typeof mocks.lease) => Promise<void>,
	): Promise<void> => {
		mocks.maintenance(home);
		try {
			await operation(mocks.lease);
		} finally {
			mocks.release();
		}
	},
}));
vi.mock("../../../src/server/runtime-recovery-acknowledgement.js", () => ({
	inspectRuntimeRecovery: mocks.inspect,
	acknowledgeRuntimeRecovery: mocks.acknowledge,
}));
vi.mock("../../../src/state/project-state-utils.js", () => ({ getRuntimeHomePath: () => "/synthetic/state" }));

describe("explicit recovery command", () => {
	let originalExitCode: NodeJS.Process["exitCode"];
	beforeEach(() => {
		vi.resetAllMocks();
		mocks.inspect.mockResolvedValue({ recoveryRequired: true });
		mocks.acknowledge.mockResolvedValue({ recoveryRequired: true });
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		originalExitCode = process.exitCode;
		process.exitCode = undefined;
	});
	afterEach(() => {
		process.exitCode = originalExitCode;
		vi.restoreAllMocks();
	});

	async function run(...args: string[]): Promise<void> {
		const program = new Command();
		registerRecoverCommand(program);
		await program.parseAsync(["recover", ...args], { from: "user" });
	}

	it("inspects under maintenance ownership and requires explicit confirmation", async () => {
		await run();
		expect(mocks.maintenance).toHaveBeenCalledWith("/synthetic/state");
		expect(mocks.inspect).toHaveBeenCalledWith(mocks.lease);
		expect(mocks.acknowledge).not.toHaveBeenCalled();
		expect(console.log).toHaveBeenCalledWith(expect.stringContaining("quarterdeck recover --confirm-stopped"));
		expect(mocks.release).toHaveBeenCalledOnce();
	});

	it("uses the confirmation's own inspection rather than running it twice", async () => {
		await run("--confirm-stopped");
		expect(mocks.inspect).not.toHaveBeenCalled();
		expect(mocks.acknowledge).toHaveBeenCalledExactlyOnceWith(mocks.lease);
		expect(console.log).toHaveBeenCalledWith(expect.stringContaining("Recovery confirmation recorded"));
		expect(mocks.release).toHaveBeenCalledOnce();
	});

	it("reports when confirmation found an already recoverable home", async () => {
		mocks.acknowledge.mockResolvedValue({ recoveryRequired: false });
		await run("--confirm-stopped");
		expect(console.log).toHaveBeenCalledWith(expect.stringContaining("No recovery confirmation is needed"));
	});

	it("cannot use confirmation to bypass live or unreadable evidence", async () => {
		mocks.acknowledge.mockRejectedValue(new Error("Saved process is still live."));
		await run("--confirm-stopped");
		expect(console.log).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(1);
		expect(mocks.release).toHaveBeenCalledOnce();
	});

	it("reports failed receipt publication as failure", async () => {
		mocks.acknowledge.mockRejectedValue(new Error("Cannot publish receipt."));
		await run("--confirm-stopped");
		expect(process.exitCode).toBe(1);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Cannot publish receipt"));
	});
});
