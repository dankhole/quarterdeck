import {
	deriveTaskIndicatorState,
	getRunningPiTaskActivityText,
	hasTaskSessionEvidence,
	sessionSummaryMatchesTask,
} from "@runtime-contract";
import type { ReactNode } from "react";
import { CardActionReveal } from "@/components/board/board-card-actions";
import { BoardResponsePreview } from "@/components/board/board-response-preview";
import { cn } from "@/components/ui/cn";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { useCardListDisplay } from "@/theme/card-list-display";
import type { BoardCard, BoardColumnId } from "@/types";

export function BoardCardConversation({
	card,
	columnId,
	summary,
	starting = false,
	integrationSummary,
	cardMeta,
	hasVisibleMetadata,
	cardMetaTitle,
	cardActions,
	cardStatus,
	classic = false,
	classicChips,
	readOnly = false,
}: {
	card: Pick<BoardCard, "id" | "createdAt" | "prompt">;
	columnId: BoardColumnId;
	summary?: RuntimeTaskSessionSummary;
	starting?: boolean;
	integrationSummary?: ReactNode;
	cardMeta?: ReactNode;
	hasVisibleMetadata?: boolean;
	cardMetaTitle?: string;
	cardActions?: ReactNode;
	cardStatus?: ReactNode;
	classic?: boolean;
	classicChips?: ReactNode;
	readOnly?: boolean;
}): React.ReactElement {
	const { recessedCardText } = useCardListDisplay();
	const currentSummary =
		summary && sessionSummaryMatchesTask(card, summary) && hasTaskSessionEvidence(summary) ? summary : undefined;
	const latest = currentSummary?.completedResponses.at(-1);
	const finalMessage = currentSummary?.latestHookActivity?.finalMessage;
	const indicator = currentSummary && deriveTaskIndicatorState(currentSummary);
	const progressMessage = indicator?.publicStatus === "running" ? currentSummary?.progressMessage?.trim() : undefined;
	const response = progressMessage || finalMessage || latest?.text;
	const activityText = columnId === "in_progress" ? getRunningPiTaskActivityText(currentSummary) : null;
	const savedPrompt = !currentSummary && Boolean(card.prompt);
	return (
		<>
			{classic && cardMeta}
			<div
				className={cn(
					"kb-board-card-preview mt-2.5",
					classic && "kb-classic-card-preview",
					recessedCardText && "kb-board-card-text-well",
				)}
			>
				{activityText && (
					<p className="kb-meta-text mt-0 mb-1 wrap-anywhere text-[13px] leading-[1.55]">{activityText}</p>
				)}
				{!classic && savedPrompt && <span className="kb-card-meta mb-0.5 block text-[11.5px]">Saved prompt</span>}
				<BoardResponsePreview
					text={
						starting
							? "Starting…"
							: response || card.prompt || "No response yet. Open the agent to follow its progress."
					}
					className={
						response
							? "text-[color:color-mix(in_srgb,var(--color-text-primary)_78%,var(--color-text-secondary))]"
							: "text-card-prompt"
					}
				/>
			</div>
			{!classic && integrationSummary}
			<div
				className="kb-board-card-footer mt-auto flex min-h-7 shrink-0 items-center gap-x-1 gap-y-1 pt-2"
				data-board-card-footer
				data-task-card-meta={hasVisibleMetadata ? "true" : undefined}
				title={cardMetaTitle}
			>
				{(readOnly || columnId === "trash") && (
					<span className="kb-meta-text text-xs leading-5">{readOnly ? "Saved task" : "In Trash"}</span>
				)}
				{classic && classicChips}
				{!classic && (cardMeta || cardActions || cardStatus) && (
					<div className="kb-board-card-footer-row flex min-w-0 flex-1 items-center justify-end">
						{cardMeta}
						{cardActions && <CardActionReveal>{cardActions}</CardActionReveal>}
						{cardStatus}
					</div>
				)}
			</div>
			{classic && integrationSummary}
		</>
	);
}
