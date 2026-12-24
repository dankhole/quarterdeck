interface PartitionClock {
	firstDueAt: number | null;
	lastCheckedAt: number | null;
	lastAttemptAt: number | null;
}

export interface DuePartition {
	dueAt: number;
	lastAttemptAt: number | null;
}

/** Only a fully read partition earns another interval. A continuing page stays due. */
export function duePartition(
	clock: PartitionClock,
	now: number,
	intervalMinutes: number,
	continuing = false,
): DuePartition | null {
	clock.firstDueAt ??= now;
	const dueAt = clock.lastCheckedAt === null ? clock.firstDueAt : clock.lastCheckedAt + intervalMinutes * 60_000;
	return continuing || dueAt <= now ? { dueAt, lastAttemptAt: clock.lastAttemptAt } : null;
}

/** Oldest due first; an incomplete attempt yields to partitions already waiting for a turn. */
export function oldestDue(a: DuePartition, b: DuePartition): number {
	const aQueuedAt = Math.max(a.dueAt, a.lastAttemptAt ?? -1);
	const bQueuedAt = Math.max(b.dueAt, b.lastAttemptAt ?? -1);
	return aQueuedAt - bQueuedAt || (a.lastAttemptAt ?? -1) - (b.lastAttemptAt ?? -1) || a.dueAt - b.dueAt;
}
