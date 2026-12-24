import { afterEach, expect, it, vi } from "vitest";
import { workProfileSettingsSchema } from "../../../../src/core/api/work.js";
import type { WorkSourceConnector, WorkSourceFailure } from "../../../../src/work/types.js";
import { inQuietHours, unconfiguredHealth, WorkScheduler } from "../../../../src/work/work-scheduler.js";

const connector: WorkSourceConnector = {
	source: "jira",
	isConfigured: () => true,
	sync: async () => {
		throw new Error("Use the check seam");
	},
	testConnection: async () => ({ ok: true, message: "Connected", identity: "alice" }),
};
const closed: WorkScheduler[] = [];
afterEach(async () => {
	await Promise.all(closed.splice(0).map((scheduler) => scheduler.close()));
	vi.useRealTimers();
});

function schedulerFixture(start = new Date(2026, 3, 13, 8, 30)) {
	vi.useFakeTimers();
	vi.setSystemTime(start);
	const profile = workProfileSettingsSchema.parse({
		id: "example",
		name: "Example",
		createdAt: +start,
		updatedAt: +start,
		schedule: { jiraMinutes: 1, backgroundSlowdown: 2 },
	});
	const check = vi.fn(async (): Promise<WorkSourceFailure | null> => null);
	const scheduler = new WorkScheduler({
		check,
		connectors: new Map([["jira", connector]]),
		now: Date.now,
		idle: () => {},
		profiles: async () => [profile],
		persistedHealth: async () => ({}),
	});
	closed.push(scheduler);
	return { profile, scheduler, check };
}

it("stops on auth-required until the credential changes, and honors rate and connectivity backoff", async () => {
	const { profile, scheduler, check } = schedulerFixture();
	check.mockResolvedValueOnce({ kind: "auth_required", message: "Sign in again." });
	scheduler.setEnabled(true);
	await vi.advanceTimersByTimeAsync(0);
	expect(check).toHaveBeenCalledTimes(1);
	await vi.advanceTimersByTimeAsync(10 * 60_000);
	await scheduler.runProfile(profile, "jira", true);
	expect(check).toHaveBeenCalledTimes(1);
	expect(scheduler.projection(profile, unconfiguredHealth("jira")).status).toBe("auth_required");
	check.mockResolvedValueOnce({ kind: "rate_limited", message: "Try later.", retryAfterMs: 180_000 });
	scheduler.resetCredential(profile.id, "jira");
	await vi.advanceTimersByTimeAsync(0);
	expect(check).toHaveBeenCalledTimes(2);
	await vi.advanceTimersByTimeAsync(179_000);
	await scheduler.runProfile(profile, "jira", true);
	expect(check).toHaveBeenCalledTimes(2);
	check.mockResolvedValueOnce({ kind: "unreachable", message: "No connection." });
	await vi.advanceTimersByTimeAsync(1_000);
	await scheduler.runProfile(profile, "jira", true);
	expect(check).toHaveBeenCalledTimes(3);
	await scheduler.runProfile(profile, "jira", true);
	expect(check).toHaveBeenCalledTimes(3);
	await vi.advanceTimersByTimeAsync(60_000);
	await scheduler.runProfile(profile, "jira", true);
	expect(check).toHaveBeenCalledTimes(4);
});

it("does not restore an auth stop from a stale health read in flight during identity reset", async () => {
	vi.useFakeTimers();
	const profile = workProfileSettingsSchema.parse({
		id: "example",
		name: "Example",
		createdAt: Date.now(),
		updatedAt: Date.now(),
	});
	const check = vi.fn(async () => null);
	let resolveHealth: ((health: { jira: ReturnType<typeof unconfiguredHealth> }) => void) | undefined;
	const scheduler = new WorkScheduler({
		check,
		connectors: new Map([["jira", connector]]),
		now: Date.now,
		idle: () => {},
		profiles: async () => [profile],
		persistedHealth: () =>
			new Promise((resolve) => {
				resolveHealth = resolve;
			}),
	});
	closed.push(scheduler);
	scheduler.setEnabled(true);
	const running = scheduler.runProfile(profile, "jira", true);
	scheduler.resetCredential(profile.id, "jira");
	resolveHealth?.({ jira: { ...unconfiguredHealth("jira"), status: "auth_required" } });
	await running;
	expect(check).toHaveBeenCalledTimes(1);
});

it("uses local quiet hours including overnight, defers background work while hidden, and stays idle when disabled", async () => {
	const { profile, scheduler, check } = schedulerFixture(new Date(2026, 3, 14, 1, 0));
	profile.schedule.quietHours = { start: "23:00", end: "07:00", days: [1] };
	expect(inQuietHours(profile, Date.now())).toBe(true);
	scheduler.setEnabled(true);
	await vi.advanceTimersByTimeAsync(30_000);
	expect(check).not.toHaveBeenCalled();
	await scheduler.runProfile(profile, "jira", true);
	expect(check).toHaveBeenCalledTimes(1);
	vi.setSystemTime(new Date(2026, 3, 14, 8, 0));
	await vi.advanceTimersByTimeAsync(15_000);
	expect(check).toHaveBeenCalledTimes(2);
	await vi.advanceTimersByTimeAsync(61_000);
	expect(check).toHaveBeenCalledTimes(2);
	scheduler.reportVisibility(true);
	await vi.advanceTimersByTimeAsync(1);
	expect(check).toHaveBeenCalledTimes(3);
	scheduler.setEnabled(false);
	await vi.advanceTimersByTimeAsync(10 * 60_000);
	await scheduler.runProfile(profile, "jira", true);
	expect(check).toHaveBeenCalledTimes(3);
});
