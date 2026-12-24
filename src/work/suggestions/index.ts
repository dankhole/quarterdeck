import type { WorkReviewContextProvider, WorkSuggestionRunner } from "../types.js";
import { fetchReviewDiff, type ReviewDiffDependencies } from "./review-diff.js";
import { type ReviewWorktreeDependencies, ReviewWorktrees } from "./review-worktrees.js";
import { createSuggestionRunner } from "./runner.js";

export { WorkReviewCleanupError, type WorkReviewCleanupFailure } from "./review-cleanup-error.js";

export function createWorkSuggestionRunner(): WorkSuggestionRunner {
	return createSuggestionRunner();
}

export function createWorkReviewContextProvider(
	deps: ReviewDiffDependencies & ReviewWorktreeDependencies,
): WorkReviewContextProvider {
	const worktrees = new ReviewWorktrees(deps);
	return {
		diffFor: (profile, item, signal) => fetchReviewDiff(deps, profile, item, signal),
		ensureReviewWorktree: (profile, item, signal) => worktrees.ensure(profile, item, signal),
		cleanup: (profiles, openPrItems) => worktrees.cleanup(profiles, openPrItems),
	};
}
