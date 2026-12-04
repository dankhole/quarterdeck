import { deriveTaskIndicatorState, hasTaskSessionEvidence, sessionSummaryMatchesTask } from "@runtime-contract";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import type { BoardCard, BoardColumnId, ReviewTaskWorktreeSnapshot } from "@/types";
import { shortenBranchName } from "@/utils/board-card-display";
import { describeSessionState, getSessionStatusBadgeStyle, getSessionStatusTooltip } from "@/utils/session-status";
import { getTaskAgentDisplayLabel, getTaskAgentShortLabel } from "@/utils/task-agent-display";
import { resolveDetachedTaskWorktreeDisplay } from "@/utils/task-base-ref-display";
import { resolveTaskIdentity } from "@/utils/task-identity";
import { truncateTaskPromptLabel } from "@/utils/task-prompt";

export function isBoardCardSessionDead(sessionSummary?: RuntimeTaskSessionSummary): boolean {
	if (!sessionSummary) return true;
	if (sessionSummary.pid !== null) return false;
	const indicator = deriveTaskIndicatorState(sessionSummary);
	return indicator.publicStatus === "none" || indicator.publicStatus === "error" || indicator.kind === "interrupted";
}

export function resolveBoardCardViewModel({
	card,
	columnId,
	sessionSummary,
	reviewWorktreeSnapshot,
	workspacePath,
	isRestartDelayElapsed,
	hasRestartSessionHandler,
}: {
	card: BoardCard;
	columnId: BoardColumnId;
	sessionSummary?: RuntimeTaskSessionSummary;
	reviewWorktreeSnapshot: ReviewTaskWorktreeSnapshot | null | undefined;
	workspacePath: string | null;
	isRestartDelayElapsed: boolean;
	hasRestartSessionHandler: boolean;
}) {
	const isTrashCard = columnId === "trash";
	const currentSummary =
		sessionSummary && sessionSummaryMatchesTask(card, sessionSummary) ? sessionSummary : undefined;
	const hasSessionEvidence = hasTaskSessionEvidence(currentSummary);
	const canStart = columnId === "review" && !hasSessionEvidence;
	const canAttachTerminal = !isTrashCard && currentSummary?.pid != null;
	const isCardInteractive = !isTrashCard;
	const taskIdentity = resolveTaskIdentity({
		projectRootPath: workspacePath,
		card,
		worktreeSnapshot: reviewWorktreeSnapshot ?? null,
		sessionSummary: currentSummary ?? null,
	});
	const isSharedCheckout = taskIdentity.isAssignedShared;
	const isSessionPathDiverged =
		(currentSummary?.state === "running" || currentSummary?.state === "awaiting_review") &&
		taskIdentity.isSessionLaunchDiverged;
	const displayTitle = card.title || truncateTaskPromptLabel(card.prompt);
	const statusLabel = currentSummary ? describeSessionState(currentSummary) : null;
	const statusTagStyle = currentSummary ? getSessionStatusBadgeStyle(currentSummary) : null;
	const statusTooltip = currentSummary ? getSessionStatusTooltip(currentSummary) : null;
	const showStatusBadge = Boolean(statusLabel && statusTagStyle && !isTrashCard);
	const isSessionDead = isBoardCardSessionDead(currentSummary);
	const isSessionRestartable =
		!isTrashCard &&
		(columnId === "in_progress" || hasSessionEvidence) &&
		isSessionDead &&
		isRestartDelayElapsed &&
		hasRestartSessionHandler;
	const statusMarker = columnId === "in_progress" ? (isSessionRestartable ? "restart" : "spinner") : null;
	const showProjectStatus = taskIdentity.assignedPath !== null || taskIdentity.displayBranchLabel !== null;
	const detachedWorktreeDisplay = resolveDetachedTaskWorktreeDisplay({
		isDetached: taskIdentity.assignedIsDetached,
		isAssignedShared: isSharedCheckout,
		baseRef: card.baseRef,
		headCommit: taskIdentity.assignedHeadCommit,
	});
	const reviewBranchLabel =
		detachedWorktreeDisplay?.label ??
		(taskIdentity.displayBranchLabel ? shortenBranchName(taskIdentity.displayBranchLabel) : null);
	const reviewBranchTooltip = detachedWorktreeDisplay
		? detachedWorktreeDisplay.tooltip
		: (taskIdentity.assignedBranch ?? reviewBranchLabel);
	const reviewChangeSummary =
		reviewWorktreeSnapshot?.changedFiles == null
			? null
			: {
					filesLabel: `${reviewWorktreeSnapshot.changedFiles} ${reviewWorktreeSnapshot.changedFiles === 1 ? "file" : "files"}`,
					additions: reviewWorktreeSnapshot.additions ?? 0,
					deletions: reviewWorktreeSnapshot.deletions ?? 0,
				};
	const showUncommittedChangesIndicator =
		showProjectStatus && !isTrashCard && (reviewWorktreeSnapshot?.changedFiles ?? 0) > 0;
	const effectiveAgentId = currentSummary?.agentId ?? card.agentId ?? null;
	const agentBadge = effectiveAgentId
		? {
				label: getTaskAgentShortLabel(effectiveAgentId),
				tooltip: `Harness: ${getTaskAgentDisplayLabel(effectiveAgentId)}`,
			}
		: null;

	return {
		isTrashCard,
		canStart,
		canAttachTerminal,
		isCardInteractive,
		isSharedCheckout,
		isSessionPathDiverged,
		displayTitle,
		statusLabel,
		statusTagStyle,
		statusTooltip,
		showStatusBadge,
		isSessionDead,
		isSessionRestartable,
		statusMarker,
		showProjectStatus,
		reviewBranchLabel,
		reviewBranchTooltip,
		showDetachedWorktreeHint: detachedWorktreeDisplay !== null,
		reviewChangeSummary,
		showUncommittedChangesIndicator,
		agentBadge,
	};
}
