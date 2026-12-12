import { rm } from "node:fs/promises";
import { normalizeFileSystemPathForComparison } from "../../core/path-comparison.js";
import type { ConfirmWorkProcessStopped } from "./process-stop.js";

export const UNCONFIRMED_SUGGESTION_STOP =
	"Could not confirm the suggestion agent and its child processes stopped. Resolve the pending cleanup before running more suggestions.";

interface HeldRun {
	profileId: string;
	checkoutKey: string | null;
	retry: ConfirmWorkProcessStopped;
}

const pending = new Set<HeldRun>();

/** Defense in depth: even if a caller releases its reservation, an unconfirmed child keeps the checkout fenced. */
export function holdSuggestionCustody(
	profileId: string,
	checkout: string | null,
	privateDir: string | undefined,
	confirm: ConfirmWorkProcessStopped,
): ConfirmWorkProcessStopped {
	let attempt: Promise<boolean> | undefined;
	let confirmed = false;
	const run: HeldRun = {
		profileId,
		checkoutKey: checkout ? normalizeFileSystemPathForComparison(checkout) : null,
		retry: () => {
			if (confirmed) return Promise.resolve(true);
			attempt ??= Promise.resolve()
				.then(confirm)
				.then(async (stopped) => {
					if (!stopped) return false;
					if (privateDir)
						await rm(privateDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
					confirmed = true;
					pending.delete(run);
					return true;
				})
				.catch(() => false)
				.finally(() => {
					attempt = undefined;
				});
			return attempt;
		},
	};
	pending.add(run);
	return run.retry;
}

function pendingCleanup(predicate: (run: HeldRun) => boolean): ConfirmWorkProcessStopped | undefined {
	const held = [...pending].filter(predicate);
	if (!held.length) return undefined;
	return async () => (await Promise.all(held.map((run) => run.retry()))).every(Boolean);
}

export function pendingSuggestionCleanup(profileId: string): ConfirmWorkProcessStopped | undefined {
	return pendingCleanup((run) => run.profileId === profileId);
}

export function pendingReviewCheckoutCleanup(path: string): ConfirmWorkProcessStopped | undefined {
	const key = normalizeFileSystemPathForComparison(path);
	return pendingCleanup((run) => run.checkoutKey === key);
}
