import type { WorkSuggestionFeature } from "../../../core/api/work.js";

export const featureInstructions: Record<WorkSuggestionFeature, string> = {
	triage:
		"Suggest needs_you for a direct request to the user, for_review for a requested review, waiting for a request the user is waiting on, or watching for informational items. Give one clear reason. Never suggest snoozed, hidden, or done.",
	summary:
		"Summarize the item briefly: what happened, any unresolved request, and who needs to act. Distinguish facts from guesses and say if context is missing.",
	reply_draft:
		"Draft an unsent reply to the latest relevant message or comment. Match the conversation tone, do not commit the user to work they did not offer, and explain the draft briefly in rationale.",
	pr_review:
		"Review the provided changes for correctness, regressions, maintainability, and missing tests. Give actionable findings anchored to changed paths and positive new-file line numbers when known; use null when unknown. Do not infer a clean review from incomplete context; explain the limitation and use a null verdict if the patch is absent or truncated. Never build, install, or execute repository code.",
	suggested_task:
		"Draft a task title and a starting prompt with the concrete objective, relevant source context, and a checkable outcome. Choose a projectId only from candidateProjectIds, otherwise return null.",
	waiting_detection:
		"Identify clear outstanding requests in the user's own messages (fromMe:true) that still need someone else's answer. Quote the exact message ID and indicate who owes a response if clear. Return an empty waits array if no such request remains.",
	follow_up:
		"Answer the user's question using the item and previous notes. Repeat the original question verbatim. If evidence is missing, say what remains unknown instead of guessing.",
	daily_summary:
		"Write a short Markdown digest with what needs the user, what they are waiting on, and what changed. Prioritize the most actionable items. Do not infer facts not in the digest.",
	meeting_prep:
		"Prepare a concise brief about the meeting based on the invite and related items. State the likely purpose, what to bring, open questions, and what is unknown. A subject or attendee match is not proof of relevance. Reference only the IDs of supplied related items that you actually used (or return an empty list).",
};
