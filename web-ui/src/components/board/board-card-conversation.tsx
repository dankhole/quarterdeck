import {
	canSendTaskQuickReply,
	deriveTaskIndicatorState,
	getRunningPiTaskActivityText,
	hasTaskSessionEvidence,
	sessionSummaryMatchesTask,
	TASK_QUICK_REPLY_MAX_LENGTH,
} from "@runtime-contract";
import { MessageSquare, Send, Terminal, X } from "lucide-react";
import {
	type MouseEventHandler,
	type ReactNode,
	useCallback,
	useId,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { CardActionReveal } from "@/components/board/board-card-actions";
import { BoardResponsePreview } from "@/components/board/board-response-preview";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import type { BoardReplyScope } from "@/state/board-reply-drafts";
import { useCardListDisplay } from "@/theme/card-list-display";
import type { BoardCard, BoardColumnId } from "@/types";

function QuickReply({
	card,
	summary,
	scope,
	secondary,
	classic,
}: {
	card: BoardCard;
	summary?: RuntimeTaskSessionSummary;
	scope: BoardReplyScope;
	secondary: boolean;
	classic: boolean;
}): React.ReactElement {
	const key = JSON.stringify([scope.projectId, card.id, card.createdAt]);
	const subscribe = useCallback((listener: () => void) => scope.drafts.subscribe(key, listener), [scope.drafts, key]);
	const snapshot = useCallback(() => scope.drafts.get(key), [scope.drafts, key]);
	const draft = useSyncExternalStore(subscribe, snapshot);
	const [open, setOpen] = useState(Boolean(draft.text));
	const focusReply = useRef(false);
	const [sent, setSent] = useState(false);
	const ready = canSendTaskQuickReply(summary);
	const status = summary && deriveTaskIndicatorState(summary).publicStatus;
	const needsInput = status === "needs_input";
	const sendNoteId = useId();
	const notReady = needsInput
		? "Open the agent to answer its prompt. Your reply stays here as a draft."
		: status === "running"
			? "The agent is busy. Your reply stays here as a draft until it’s ready."
			: "The agent can’t accept replies yet. Your reply stays here as a draft.";
	const submit = async () => {
		if (!ready || !summary?.sessionInstanceId) return;
		const ok = await scope.drafts.send(key, (text) =>
			scope.sendInput(card.id, text, {
				intent: "submit",
				appendNewline: true,
				preferTerminal: false,
				replyToSessionInstanceId: summary.sessionInstanceId ?? undefined,
			}),
		);
		if (ok) {
			setOpen(false);
			setSent(true);
		}
	};
	if (!open)
		return (
			<div
				className={cn(
					"flex min-w-0 items-center gap-2",
					!classic && !draft.text && !sent && "kb-board-card-reply-focus-reveal",
				)}
			>
				<Button
					variant="ghost"
					size="sm"
					className={cn(
						"kb-board-card-footer-action shrink-0 whitespace-nowrap text-[12.5px] text-text-primary!",
						!classic && !draft.text && sent && "kb-board-card-reply-focus-reveal",
					)}
					icon={<MessageSquare size={14} aria-hidden="true" />}
					onDoubleClick={(event) => event.stopPropagation()}
					onClick={(event) => {
						event.stopPropagation();
						focusReply.current = true;
						setSent(false);
						setOpen(true);
					}}
				>
					<span className={ready && !secondary ? "text-text-primary" : "kb-meta-text"}>
						{draft.text ? "Continue draft" : classic && !ready ? "Draft reply" : "Reply"}
					</span>
				</Button>
				{sent ? (
					<span role="status" className="text-xs text-readable-status-green">
						Reply sent
					</span>
				) : null}
			</div>
		);
	return (
		<form
			className="min-w-0 basis-full"
			onClick={(event) => event.stopPropagation()}
			onDoubleClick={(event) => event.stopPropagation()}
			onSubmit={(event) => {
				event.preventDefault();
				void submit();
			}}
		>
			<div className="kb-meta-text mb-2 flex items-center justify-between text-xs">
				<label htmlFor={`reply-${card.id}`}>Reply to {card.title || "agent"}</label>
				<Button
					variant="ghost"
					size="sm"
					icon={<X size={13} />}
					aria-label="Close reply, keep draft"
					title="Close reply, keep draft"
					onClick={() => setOpen(false)}
				/>
			</div>
			<textarea
				id={`reply-${card.id}`}
				ref={(node) => {
					if (node && focusReply.current) {
						node.focus();
						focusReply.current = false;
					}
				}}
				rows={3}
				maxLength={TASK_QUICK_REPLY_MAX_LENGTH}
				className="w-full resize-y rounded-md border border-border-bright bg-surface-0 p-2 text-xs text-text-primary outline-none focus:border-accent disabled:opacity-60"
				placeholder="Ask a question or suggest a next step…"
				value={draft.text}
				disabled={draft.sending}
				onChange={(event) => scope.drafts.edit(key, event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
						event.preventDefault();
						void submit();
					}
				}}
			/>
			{draft.error ? (
				<p role="alert" className="kb-task-failure-text mt-2 text-xs">
					{draft.error}
				</p>
			) : null}
			<div className="mt-2 flex items-center justify-between gap-3">
				<p id={sendNoteId} className="kb-meta-text text-xs">
					{ready ? "⌘ / Ctrl + Enter to send" : notReady}
				</p>
				<Button
					type="submit"
					variant="primary"
					size="sm"
					icon={<Send size={13} />}
					aria-describedby={!ready ? sendNoteId : undefined}
					disabled={!ready || !draft.text.trim() || draft.sending}
				>
					{draft.sending ? "Sending…" : "Send"}
				</Button>
			</div>
		</form>
	);
}

export function BoardCardConversation({
	card,
	columnId,
	summary,
	replyScope,
	primaryAction,
	onOpenTask,
	integrationSummary,
	cardMeta,
	cardMetaTitle,
	cardActions,
	cardStatus,
	classic = false,
	classicChips,
	hasVisibleNeedsInputCue = false,
	readOnly = false,
}: {
	card: BoardCard;
	columnId: BoardColumnId;
	summary?: RuntimeTaskSessionSummary;
	replyScope?: BoardReplyScope;
	primaryAction?: ReactNode;
	onOpenTask?: MouseEventHandler<HTMLElement>;
	integrationSummary?: ReactNode;
	cardMeta?: ReactNode;
	cardMetaTitle?: string;
	cardActions?: ReactNode;
	cardStatus?: ReactNode;
	classic?: boolean;
	classicChips?: ReactNode;
	hasVisibleNeedsInputCue?: boolean;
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
	const reply = !readOnly && replyScope && currentSummary && columnId !== "trash";
	const inputAction = !readOnly && onOpenTask && indicator?.publicStatus === "needs_input" && (
		<Button
			variant="ghost"
			size="sm"
			className={cn(
				"kb-board-card-footer-action kb-meta-text shrink-0 whitespace-nowrap text-[12.5px]",
				hasVisibleNeedsInputCue && "kb-board-card-reply-reveal",
			)}
			icon={<Terminal size={14} aria-hidden="true" />}
			onClick={(event) => {
				event.stopPropagation();
				onOpenTask(event);
			}}
			onDoubleClick={(event) => event.stopPropagation()}
		>
			{indicator.kind === "approval_required" ? "Open to approve" : "Open agent"}
		</Button>
	);
	return (
		<>
			{classic && cardMeta}
			<div
				className={cn(
					"mt-2.5",
					classic && "kb-classic-card-preview",
					recessedCardText && "kb-board-card-text-well",
				)}
			>
				{activityText && (
					<p className="kb-meta-text mt-0 mb-1 wrap-anywhere text-[13px] leading-[1.55]">{activityText}</p>
				)}
				{!classic && savedPrompt && <span className="kb-card-meta mb-0.5 block text-[11.5px]">Saved prompt</span>}
				<BoardResponsePreview
					text={response || card.prompt || "No response yet. Open the agent to follow its progress."}
					emphasizeLead={Boolean(response)}
					className={
						response
							? "text-[color:color-mix(in_srgb,var(--color-text-primary)_78%,var(--color-text-secondary))]"
							: "text-card-prompt"
					}
				/>
			</div>
			{!classic && integrationSummary}
			<div
				className="kb-board-card-footer mt-auto flex min-h-7 shrink-0 items-center gap-x-1 gap-y-1 pt-2 has-[form]:flex-wrap"
				data-board-card-footer
				title={cardMetaTitle}
			>
				{primaryAction || inputAction}
				{reply && (
					<QuickReply
						card={card}
						summary={currentSummary}
						scope={replyScope}
						secondary={Boolean(primaryAction || inputAction)}
						classic={classic}
					/>
				)}
				{(readOnly || columnId === "trash") && (
					<span className="kb-meta-text text-xs leading-5">{readOnly ? "Saved task" : "In Trash"}</span>
				)}
				{classic && classicChips}
				{!classic && (cardMeta || cardActions || cardStatus) && (
					<div className="flex min-w-0 flex-1 items-center justify-end">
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
