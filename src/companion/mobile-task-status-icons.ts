import type { RuntimeTaskIndicatorKind } from "../core/api/task-indicators.js";

// Lucide glyphs from desktop's TaskStatusIcon, serialized as static markup for the hosted phone.
const outlines = {
	running: '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>', // LoaderCircle
	needs_input: // MessageCircleQuestion
		'<path d="M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/>',
	failed: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>', // CircleX
	review: // Eye
		'<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
	not_started: // CircleDashed
		'<path d="M10.1 2.182a10 10 0 0 1 3.8 0"/><path d="M13.9 21.818a10 10 0 0 1-3.8 0"/><path d="M17.609 3.721a10 10 0 0 1 2.69 2.7"/><path d="M2.182 13.9a10 10 0 0 1 0-3.8"/><path d="M20.279 17.609a10 10 0 0 1-2.7 2.69"/><path d="M21.818 10.1a10 10 0 0 1 0 3.8"/><path d="M3.721 6.391a10 10 0 0 1 2.7-2.69"/><path d="M6.391 20.279a10 10 0 0 1-2.69-2.7"/>',
	idle: '<circle cx="12" cy="12" r="10"/><line x1="10" x2="10" y1="15" y2="9"/><line x1="14" x2="14" y1="15" y2="9"/>', // PauseCircle
};

// Match desktop's presentTaskStatus visual mapping from the already-classified indicator.
// Keep finer distinctions in the button's accessible name, using only details sent to phone.
const presentation = {
	idle: ["idle", "Idle"],
	running: ["running", "Running"],
	unconfirmed: ["idle", "Not confirmed running"],
	approval_required: ["needs_input", "Waiting for approval"],
	response_pending: ["idle", "Response sent"],
	interaction_unknown: ["failed", "Response outcome unknown"],
	review_ready: ["review", "Ready for review"],
	needs_input: ["needs_input", "Waiting for input"],
	completed: ["review", "Completed"],
	error: ["failed", "Failed"],
	stalled: ["review", "Stalled"],
	interrupted: ["idle", "Interrupted"],
	not_started: ["not_started", "Not started"],
} satisfies Record<RuntimeTaskIndicatorKind | "not_started", [keyof typeof outlines, string]>;

// Lucide FileDiff, as used by desktop's UncommittedChangesIndicator.
const uncommittedChangesOutline =
	'<path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z"/><path d="M9 10h6"/><path d="M12 13V7"/><path d="M9 17h6"/>';

function taskRowIcon(outline: string): string {
	return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${outline}</svg>`;
}

export function buildMobileTaskStatusIconsJs(): string {
	const icons = Object.fromEntries(
		Object.entries(outlines).map(([visual, outline]) => [visual, taskRowIcon(outline)]),
	);
	return `
    const rowStatusPresentation = ${JSON.stringify(presentation)};
    const rowStatusIcons = ${JSON.stringify(icons)};
    function renderTaskRowStatus(indicator) {
      const [visual, label] = typeof indicator === 'string' && Object.hasOwn(rowStatusPresentation, indicator)
        ? rowStatusPresentation[indicator] : rowStatusPresentation.not_started;
      const status = node('span'); status.className = 'phone-task-status';
      status.setAttribute('aria-hidden', 'true');
      status.dataset.taskStatus = visual;
      status.innerHTML = rowStatusIcons[visual];
      return { status, label };
    }
    function renderTaskRowUncommitted(hasUncommittedChanges) {
      if (hasUncommittedChanges !== true) return null;
      const icon = node('span'); icon.className = 'phone-task-uncommitted';
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = ${JSON.stringify(taskRowIcon(uncommittedChangesOutline))};
      return icon;
    }
`;
}
