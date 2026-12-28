import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { monitorDesktopAttachment } from "../../../src/server/desktop-attachment.js";
import { type DiscoveredRuntimeOwner, discoverRuntimeOwner } from "../../../src/server/runtime-ownership.js";
import { probeRuntimeProcess } from "../../../src/server/runtime-process-identity.js";

vi.mock("../../../src/server/runtime-ownership.js", () => ({ discoverRuntimeOwner: vi.fn() }));
vi.mock("../../../src/server/runtime-process-identity.js", () => ({ probeRuntimeProcess: vi.fn() }));

const current: DiscoveredRuntimeOwner = {
	claim: {
		version: 1,
		purpose: "runtime",
		generation: "355c5709-6b94-48fa-936a-b8e9df87d1bc",
		previousGeneration: null,
		canonicalStateHome: "/synthetic/state",
		hostIdentity: "synthetic",
		process: { pid: 123, creationIdentity: "synthetic:original" },
		claimedAt: "2026-01-01T00:00:00Z",
	},
	descriptor: null,
	processState: "unknown",
	released: false,
};

describe("desktop relay owner observation", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.mocked(probeRuntimeProcess).mockReset().mockReturnValue("live");
		vi.mocked(discoverRuntimeOwner).mockReset().mockResolvedValue(current);
	});
	afterEach(() => vi.useRealTimers());

	it("retains the attachment across denied probes and transient discovery failures until proven exit", async () => {
		vi.mocked(probeRuntimeProcess).mockReturnValue("unknown");
		vi.mocked(discoverRuntimeOwner).mockRejectedValueOnce(new Error("temporary failure")).mockResolvedValueOnce(null);
		const lost = vi.fn();
		monitorDesktopAttachment(current.claim, lost);
		await vi.advanceTimersByTimeAsync(90_000);
		expect(discoverRuntimeOwner).toHaveBeenCalledTimes(3);
		expect(lost).not.toHaveBeenCalled();
		vi.mocked(probeRuntimeProcess).mockReturnValue("dead");
		await vi.advanceTimersByTimeAsync(2_000);
		expect(probeRuntimeProcess).toHaveBeenLastCalledWith(current.claim.process.pid);
		expect(lost).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	});

	it.each([
		{ ...current, released: true },
		{ ...current, processState: "dead" as const },
		{ ...current, claim: { ...current.claim, generation: "4808f5e5-2d80-4898-bc0e-768e05efcd68" } },
	])("retires the exact enrolled generation even when its PID still exists (%#)", async (owner) => {
		vi.mocked(discoverRuntimeOwner).mockResolvedValue(owner);
		const lost = vi.fn();
		monitorDesktopAttachment(current.claim, lost);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(discoverRuntimeOwner).toHaveBeenCalledExactlyOnceWith(current.claim.canonicalStateHome);
		expect(lost).toHaveBeenCalledOnce();
	});

	it("does not overlap checks or act on a delayed loss after detachment", async () => {
		let finish!: (owner: DiscoveredRuntimeOwner) => void;
		vi.mocked(discoverRuntimeOwner).mockReturnValue(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		const lost = vi.fn();
		const stop = monitorDesktopAttachment(current.claim, lost);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(discoverRuntimeOwner).toHaveBeenCalledOnce();
		stop();
		finish({ ...current, released: true });
		await vi.advanceTimersByTimeAsync(60_000);
		expect(lost).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});
});
