import {
	commitWorkTaskHandoff,
	type PreparedWorkTaskHandoff,
	type WorkTaskHandoffDeps,
	type WorkTaskHandoffResult,
} from "./work-task-handoff";

interface WorkTaskAttempt {
	pending: PreparedWorkTaskHandoff;
	keepOpen: boolean;
	promise?: Promise<WorkTaskHandoffResult>;
}

// A dialog or view can close while a command response is unknown. Keep the prepared intent
// in this window, not in the dialog's render state; never retain it after an acknowledged save.
const attempts = new Map<string, WorkTaskAttempt>();

export function getWorkTaskAttempt(itemId: string) {
	return attempts.get(itemId);
}

export function startWorkTaskAttempt(pending: PreparedWorkTaskHandoff, keepOpen: boolean, deps: WorkTaskHandoffDeps) {
	const attempt = attempts.get(pending.itemId) ?? { pending, keepOpen };
	attempts.set(pending.itemId, attempt);
	attempt.promise ??= commitWorkTaskHandoff(attempt.pending, deps)
		.then((result) => {
			attempts.delete(pending.itemId);
			return result;
		})
		.finally(() => {
			delete attempt.promise;
		});
	return attempt.promise;
}
