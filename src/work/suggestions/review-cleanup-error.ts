export interface WorkReviewCleanupFailure {
	profileId: string | null;
	itemId: string | null;
	artifact: "directory" | "checkout" | "ref" | "metadata";
	reason: "in_use" | "unconfirmed_stop" | "not_removed" | "not_readable";
}

/** Preserve retry evidence without including Git output, remote URLs, credentials, or local paths. */
export class WorkReviewCleanupError extends Error {
	constructor(readonly failures: readonly WorkReviewCleanupFailure[]) {
		const first = failures[0];
		const target = first?.itemId
			? ` for Work item ${first.itemId}`
			: first?.profileId
				? ` for Work profile ${first.profileId}`
				: "";
		super(
			`Could not clean up Work review ${first?.artifact ?? "data"}${target}${failures.length > 1 ? ` and ${failures.length - 1} other entries` : ""}. Retry before deleting Work data.`,
		);
		this.name = "WorkReviewCleanupError";
	}
}

export class ReviewRemovalError extends Error {
	constructor(
		readonly artifact: "checkout" | "ref" | "metadata",
		options: ErrorOptions,
	) {
		super(`Could not remove review ${artifact}.`, options);
	}
}
