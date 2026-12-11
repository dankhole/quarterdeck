import { hasTaskSessionEvidence, sessionSummaryMatchesTask } from "@runtime-contract";
import type { ReactNode } from "react";
import { TaskDetailAuxiliaryTerminalSurface } from "@/components/task/task-detail-auxiliary-terminal-surface";
import type { TaskDetailTerminalProps } from "@/components/task/task-detail-screen";
import { AgentTerminalPanel } from "@/components/terminal";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import type { CardDetailViewLayoutState, CardDetailViewTerminalState } from "@/hooks/board/use-card-detail-view";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { getTerminalController } from "@/terminal/terminal-controller-registry";
import { TERMINAL_THEME_COLORS } from "@/terminal/theme-colors";
import type { BoardCard, CardSelection } from "@/types";

interface TaskDetailTerminalSurfaceProps {
	selection: CardSelection;
	currentProjectId: string | null;
	layoutState: Pick<CardDetailViewLayoutState, "mainRowRef">;
	terminalState: CardDetailViewTerminalState;
	sessionSummary: RuntimeTaskSessionSummary | null;
	terminalProps: TaskDetailTerminalProps;
	onStartTask?: (taskId: string) => void;
	onEditTask?: (card: BoardCard) => void;
	inlineTaskEditor?: ReactNode;
	placement?: "main" | "git";
}

export function TaskDetailTerminalSurface({
	selection,
	currentProjectId,
	layoutState,
	terminalState,
	sessionSummary,
	terminalProps,
	onStartTask,
	onEditTask,
	inlineTaskEditor,
	placement = "main",
}: TaskDetailTerminalSurfaceProps): React.ReactElement {
	const { card, column } = selection;
	const currentSummary = sessionSummary && sessionSummaryMatchesTask(card, sessionSummary) ? sessionSummary : null;
	const hasSessionEvidence = hasTaskSessionEvidence(currentSummary);
	const showTerminal = column.id !== "trash" && hasSessionEvidence;
	const canStart = column.id === "review" && !hasSessionEvidence && !terminalState.pendingSessionLabel;
	const agent = (
		<div ref={layoutState.mainRowRef} style={{ display: "flex", flex: "1 1 0", minHeight: 0, overflow: "hidden" }}>
			<div className="flex min-h-0 min-w-0 flex-1 flex-col">
				{terminalState.pendingSessionLabel || (showTerminal && terminalState.isSessionProcessless) ? (
					<div className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-surface-1 px-4 py-3">
						{terminalState.pendingSessionLabel ? (
							<div role="status" className="flex items-center gap-2 text-sm text-text-secondary">
								<Spinner size={18} />
								{terminalState.pendingSessionLabel}
							</div>
						) : (
							<>
								<p className="text-sm text-text-secondary">Chat is not running</p>
								<Button
									variant="primary"
									onClick={() => {
										// Focus the retained viewer as part of the click, not on later
										// summary updates that could steal focus from another surface.
										if (currentProjectId && currentSummary?.sessionInstanceId) {
											getTerminalController(card.id, {
												projectId: currentProjectId,
												sessionInstanceId: currentSummary.sessionInstanceId,
											})?.focus?.();
										}
										terminalState.onResumeSession();
									}}
								>
									{currentSummary?.resumeSessionId ? "Resume chat" : "Restart chat"}
								</Button>
							</>
						)}
					</div>
				) : null}
				{showTerminal ? (
					<AgentTerminalPanel
						taskId={card.id}
						projectId={currentProjectId}
						terminalEnabled={terminalState.isTaskTerminalEnabled}
						summary={currentSummary}
						onSummary={terminalState.onSessionSummary}
						showSessionToolbar={false}
						autoFocus={placement === "main"}
						panelBackgroundColor="var(--color-surface-0)"
						terminalBackgroundColor={TERMINAL_THEME_COLORS.surfacePrimary}
						taskColumnId={column.id}
					/>
				) : (
					<div className="min-h-0 flex-1 overflow-y-auto p-4">
						<div className="mx-auto max-w-3xl rounded-lg border border-border bg-surface-1 p-4">
							{canStart && inlineTaskEditor ? (
								inlineTaskEditor
							) : (
								<>
									<div className="flex flex-wrap items-center justify-between gap-3">
										<h2 className="text-sm font-semibold">Saved prompt</h2>
										{canStart ? (
											<div className="flex flex-wrap gap-2">
												{onEditTask ? <Button onClick={() => onEditTask(card)}>Edit prompt</Button> : null}
												{onStartTask ? (
													<Button variant="primary" onClick={() => onStartTask(card.id)}>
														Start task
													</Button>
												) : null}
											</div>
										) : null}
									</div>
									<p className="mt-3 whitespace-pre-wrap break-words text-sm text-text-secondary">
										{card.prompt || "No prompt saved."}
									</p>
								</>
							)}
						</div>
					</div>
				)}
			</div>
		</div>
	);
	if (!currentProjectId || column.id === "trash") return agent;
	return (
		<TaskDetailAuxiliaryTerminalSurface
			key={JSON.stringify([currentProjectId, card.id, card.createdAt])}
			currentProjectId={currentProjectId}
			taskCreatedAt={card.createdAt}
			terminalProps={terminalProps}
			onSummary={terminalState.onSessionSummary}
		>
			{agent}
		</TaskDetailAuxiliaryTerminalSurface>
	);
}
