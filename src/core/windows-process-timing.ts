// A cold PowerShell must start and import both system modules before querying
// CIM. An incomplete first observation cannot be repaired after roots exit.
export const WINDOWS_COLD_SNAPSHOT_MS = 10_000;
export const WINDOWS_WARM_SNAPSHOT_MS = 1_500;

// A child, its PTY and a deferred console sibling need separate observations
// plus a final exit check. This budget starts after the first snapshot.
export const WINDOWS_TREE_DRAIN_MS = 8_000;

// Outer deadlines that can actually interrupt cleanup must cover both phases,
// a final in-flight query and time for persistence. UI response timers do not
// cancel work or authorize exit and need not wait this long.
export const WINDOWS_SHUTDOWN_LIMIT_MS =
	WINDOWS_COLD_SNAPSHOT_MS + WINDOWS_TREE_DRAIN_MS + WINDOWS_WARM_SNAPSHOT_MS + 2_500;
