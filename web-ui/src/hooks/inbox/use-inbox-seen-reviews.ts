import { useCallback, useSyncExternalStore } from "react";
import type { AllTasksEntry } from "@/hooks/inbox/all-tasks-projection";
import { sharedUiPreferences } from "@/storage/shared-ui-preferences";

export function useInboxSeenReviews() {
	const seenReviews = useSyncExternalStore(sharedUiPreferences.subscribe, sharedUiPreferences.readInboxSeenReviews);
	const markSeen = useCallback((entry: AllTasksEntry) => {
		if (!entry.unread || entry.reviewMarker === null) return;
		const seen = sharedUiPreferences.readInboxSeenReviews()[entry.key];
		if (seen?.marker === entry.reviewMarker && seen.taskCreatedAt === entry.taskCreatedAt) return;
		sharedUiPreferences.writeInboxSeenReview(entry.key, {
			taskCreatedAt: entry.taskCreatedAt,
			marker: entry.reviewMarker,
			seenAt: Date.now(),
		});
	}, []);
	return { seenReviews, markSeen };
}
