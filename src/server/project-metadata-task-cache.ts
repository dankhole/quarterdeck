import type { RuntimeTaskWorktreeMetadata } from "../core";

export interface TaskMetadataCommitOptions {
	/** Changes to the tracked card or a targeted refresh supersede outstanding probes. */
	expectedVersion: number;
	/** Ordered across full and background refreshes; null for a targeted refresh. */
	groupedSample: number | null;
}

export interface CachedTaskWorktreeMetadata {
	data: RuntimeTaskWorktreeMetadata;
	stateToken: string | null;
	baseRefCommit: string | null;
	originBaseRefCommit: string | null;
	lastKnownBranch: string | null;
}
