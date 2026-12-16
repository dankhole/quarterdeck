import { getRuntimeAgentCatalogEntry, RECOMMENDED_PI_VERSION } from "@runtime-agent-catalog";
import { hasTaskSessionEvidence, resolveRuntimeTaskBaseRefState, sessionSummaryMatchesTask } from "@runtime-contract";
import { Copy, Pencil, Play, Terminal } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { copyToClipboard } from "@/components/git/panels/context-menu-utils";
import { MarkdownPreview } from "@/components/shared/markdown-preview";
import { TaskDetailAuxiliaryTerminalSurface } from "@/components/task/task-detail-auxiliary-terminal-surface";
import type { TaskDetailTerminalProps } from "@/components/task/task-detail-screen";
import { AgentTerminalPanel } from "@/components/terminal";
import { TaskTerminalDock } from "@/components/terminal/task-terminal-dock";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import type { CardDetailViewLayoutState, CardDetailViewTerminalState } from "@/hooks/board/use-card-detail-view";
import { useTaskTerminalOpenFocus } from "@/hooks/terminal/task-terminal-open-focus";
import { LEGACY_SHELL_TAB } from "@/hooks/terminal/task-workspace-tabs";
import { useProjectRuntimeContext } from "@/providers/project-runtime-provider";
import { useTerminalContext } from "@/providers/terminal-provider";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { getTerminalController } from "@/terminal/terminal-controller-registry";
import { TERMINAL_THEME_COLORS } from "@/terminal/theme-colors";
import type { BoardCard, CardSelection } from "@/types";
import { getTaskAgentShortLabel } from "@/utils/task-agent-display";
import { taskStatusLabel } from "@/utils/task-status-presentation";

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
	const terminal = useTerminalContext();
	const { card, column } = selection;
	const currentSummary = sessionSummary && sessionSummaryMatchesTask(card, sessionSummary) ? sessionSummary : null;
	const hasSessionEvidence = hasTaskSessionEvidence(currentSummary);
	const showAgentTerminal = column.id !== "trash" && hasSessionEvidence;
	const canStart = column.id === "review" && !hasSessionEvidence && !terminalState.pendingSessionLabel;
	const showAuxiliary = currentProjectId !== null && column.id !== "trash" && terminalProps.bottomTerminalOpen;
	const pinned = placement === "git";
	const overlayAgent = showAuxiliary && !pinned && terminal.isDetailTerminalExpanded;
	const scopeKey = JSON.stringify([currentProjectId, card.id, card.createdAt]);
	const auxiliaryTab = showAuxiliary ? terminalProps.workspace.activeTab : null;
	const openFocus = useTaskTerminalOpenFocus(scopeKey, showAuxiliary);
	const [activation, setActivation] = useState(() => ({
		scopeKey,
		auxiliaryTab,
		focusLegacyShell: openFocus === "shell" && auxiliaryTab === LEGACY_SHELL_TAB,
		suppressAgentFocus: openFocus !== null,
	}));
	if (activation.scopeKey !== scopeKey || activation.auxiliaryTab !== auxiliaryTab) {
		// Opening the panel in the current chat is distinct from attaching its
		// existing viewers as part of task/view navigation.
		setActivation({
			scopeKey,
			auxiliaryTab,
			focusLegacyShell:
				auxiliaryTab === LEGACY_SHELL_TAB &&
				(openFocus === "shell" ||
					(openFocus === null && activation.scopeKey === scopeKey && activation.auxiliaryTab === null)),
			suppressAgentFocus: openFocus !== null,
		});
	}
	const focusLegacyShell = !pinned && activation.focusLegacyShell;
	const agentRef = useRef<HTMLDivElement>(null);
	const dockRef = useRef<HTMLDivElement>(null);
	const openButton = useRef<HTMLButtonElement>(null);
	const focusAfterToggle = useRef<"agent" | "tabs" | null>(null);
	useLayoutEffect(() => {
		const target = focusAfterToggle.current;
		focusAfterToggle.current = null;
		if (showAuxiliary && target === "tabs") {
			dockRef.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus();
		} else if (!showAuxiliary && target === "agent") {
			(openButton.current ?? agentRef.current)?.focus();
		}
	}, [showAuxiliary]);

	return (
		<div
			ref={layoutState.mainRowRef}
			className="kb-task-terminal-stack relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
		>
			{pinned && !showAuxiliary ? (
				<div className="flex h-9 shrink-0 items-center justify-end border-b border-border bg-chrome px-1.5">
					<Button
						ref={openButton}
						variant="ghost"
						size="sm"
						className="h-[26px] text-[12.5px]"
						icon={<Terminal size={14} />}
						onClick={() => {
							focusAfterToggle.current = "tabs";
							terminal.handleToggleDetailTerminal();
						}}
					>
						Show task terminals
					</Button>
				</div>
			) : null}
			{!pinned || !showAuxiliary ? (
				<div
					key={`agent:${scopeKey}`}
					ref={agentRef}
					role="region"
					aria-label="Agent terminal"
					data-terminal-input-pane={currentSummary?.pid != null ? "agent" : undefined}
					inert={overlayAgent}
					tabIndex={-1}
					className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
				>
					{showAgentTerminal ? (
						<>
							{terminalState.pendingSessionLabel ? (
								<div className="shrink-0 px-4 py-2">
									<LaunchProgress label={terminalState.pendingSessionLabel} />
								</div>
							) : terminalState.isSessionProcessless ? (
								<div className="flex max-h-full shrink-0 flex-wrap items-center gap-x-3 gap-y-1 overflow-y-auto px-2 py-2 sm:px-4">
									<StoppedChatStatus agentId={currentSummary?.agentId ?? card.agentId} />
									<Button
										variant="primary"
										size="sm"
										className="h-auto min-h-7 bg-readable-action px-2.5 py-0.5 text-[13px] font-medium hover:bg-readable-action-hover"
										onClick={() => {
											// Focus the retained viewer on the click, not on later summary updates.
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
								</div>
							) : null}
							<AgentTerminalPanel
								taskId={card.id}
								projectId={currentProjectId}
								terminalEnabled={terminalState.isTaskTerminalEnabled}
								summary={currentSummary}
								onSummary={terminalState.onSessionSummary}
								autoFocus={
									!pinned &&
									!overlayAgent &&
									!focusLegacyShell &&
									!activation.suppressAgentFocus &&
									terminalProps.autoFocusAgent !== false
								}
								panelBackgroundColor="var(--color-surface-0)"
								terminalBackgroundColor={TERMINAL_THEME_COLORS.surfacePrimary}
								taskColumnId={column.id}
							/>
						</>
					) : (
						<div className="min-h-0 flex-1 overflow-y-auto px-8 py-14">
							<div className="mx-auto flex max-w-[640px] flex-col">
								{canStart && inlineTaskEditor ? (
									inlineTaskEditor
								) : (
									<SavedTaskPrompt
										card={card}
										pendingLabel={terminalState.pendingSessionLabel}
										onStart={canStart && onStartTask ? () => onStartTask(card.id) : undefined}
										onEdit={canStart && onEditTask ? () => onEditTask(card) : undefined}
									/>
								)}
							</div>
						</div>
					)}
				</div>
			) : null}
			{showAuxiliary ? (
				<TaskTerminalDock
					key={`auxiliary:${scopeKey}`}
					dockRef={dockRef}
					pinned={pinned}
					expanded={terminal.isDetailTerminalExpanded}
					preferredHeight={terminal.detailTerminalPaneHeight}
					onHeightChange={terminal.setDetailTerminalPaneHeight}
				>
					<TaskDetailAuxiliaryTerminalSurface
						currentProjectId={currentProjectId}
						taskCreatedAt={card.createdAt}
						terminalProps={terminalProps}
						isLegacyShellStarting={terminal.isDetailTerminalStarting}
						showInputTarget={showAgentTerminal && !pinned && !overlayAgent}
						focusLegacyShell={focusLegacyShell}
						onSummary={terminalState.onSessionSummary}
						onHide={() => {
							focusAfterToggle.current = "agent";
							terminalProps.onBottomTerminalClose();
						}}
						expand={
							pinned
								? undefined
								: {
										expanded: terminal.isDetailTerminalExpanded,
										toggle: terminal.handleToggleExpandDetailTerminal,
									}
						}
					/>
				</TaskTerminalDock>
			) : null}
		</div>
	);
}

function StoppedChatStatus({ agentId }: { agentId: BoardCard["agentId"] | null }): React.ReactElement {
	const { runtimeProjectConfig: config } = useProjectRuntimeContext();
	const agent = config?.agents.find((entry) => entry.id === (agentId ?? config.selectedAgentId));
	if (agent?.id !== "pi" || agent.status !== "upgrade_required") {
		return <p className="font-mono text-xs/[1.5] text-text-secondary">Chat is not running</p>;
	}

	// This is guidance, not launch authority: Resume must still recheck a changed installation.
	const command = getRuntimeAgentCatalogEntry("pi")?.installCommand;
	return (
		<div role="status" className="min-w-0 basis-full select-text wrap-anywhere text-[13px]/[1.5]">
			<p className="font-medium text-text-primary">
				{agent.detectedVersion
					? `This Quarterdeck release doesn’t support Pi ${agent.detectedVersion}.`
					: "Quarterdeck couldn’t verify the installed Pi version."}
			</p>
			<p className="text-text-secondary">
				Check for a Quarterdeck update or switch to Pi {RECOMMENDED_PI_VERSION}, then try again.
			</p>
			{command ? (
				<div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
					<span className="text-text-secondary">For npm installs:</span>
					<code className="min-w-0 text-xs text-text-primary">{command}</code>
					<Button
						variant="ghost"
						size="sm"
						className="h-auto min-h-7 py-0.5"
						icon={<Copy size={14} />}
						onClick={() => copyToClipboard(command, "Install command")}
					>
						Copy command
					</Button>
				</div>
			) : null}
		</div>
	);
}

function LaunchProgress({ label }: { label: string }): React.ReactElement {
	return (
		<div role="status" className="flex items-center gap-2 font-mono text-[11.5px]/[1.5] text-text-secondary">
			<Spinner size={14} />
			{label}
		</div>
	);
}

function SavedTaskPrompt({
	card,
	pendingLabel,
	onStart,
	onEdit,
}: {
	card: BoardCard;
	pendingLabel: string | null;
	onStart?: () => void;
	onEdit?: () => void;
}): React.ReactElement {
	const { runtimeProjectConfig } = useProjectRuntimeContext();
	const base = resolveRuntimeTaskBaseRefState(card);
	const agentId = card.agentId ?? runtimeProjectConfig?.selectedAgentId;
	const agentLabel = agentId ? getTaskAgentShortLabel(agentId) : "Default agent";
	const metadata = `${agentLabel}${base.isResolved ? ` · from ${base.baseRef}` : ""}`;
	return (
		<>
			{pendingLabel ? (
				<LaunchProgress label={pendingLabel} />
			) : (
				<p className="wrap-anywhere text-sm/[1.5]">
					<span className="font-mono text-[11.5px]/[1.5] text-text-secondary">
						{taskStatusLabel("not_started")} · {metadata}
					</span>
				</p>
			)}
			<h2 className="mt-1 wrap-anywhere text-xl/[1.3] font-semibold text-text-primary">
				{card.title?.trim() || "Untitled task"}
			</h2>
			<div className="kb-markdown-rendered mt-3.5 min-w-0 wrap-anywhere leading-[1.65]! [&>p:has(+ul,+ol)]:mb-1.5! [&>:last-child]:mb-0! [&_li]:mb-0! [&_ol]:pl-5! [&_ul]:pl-5!">
				<MarkdownPreview content={card.prompt || "No prompt saved."} scope="standalone" />
			</div>
			{onStart || onEdit ? (
				<div className="mt-[18px] flex flex-wrap items-center gap-2">
					{onStart ? (
						<Button
							variant="primary"
							className="h-7 gap-1.5 bg-readable-action px-2.5 font-medium hover:bg-readable-action-hover"
							onClick={onStart}
							icon={<Play size={14} />}
						>
							Start task
						</Button>
					) : null}
					{onEdit ? (
						<Button variant="ghost" className="h-7 gap-1.5 px-2.5" onClick={onEdit} icon={<Pencil size={14} />}>
							Edit prompt
						</Button>
					) : null}
				</div>
			) : null}
		</>
	);
}
