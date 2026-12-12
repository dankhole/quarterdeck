import { Activity, Command, Copy, Settings, Terminal, Wrench } from "lucide-react";
import { DesktopUpdateControl } from "@/components/app/desktop-update-control";
import { topBarIconClass } from "@/components/app/top-bar-control-styles";
import { TopBarMoreActions } from "@/components/app/top-bar-more-actions";
import { TopBarOpenProjectControl } from "@/components/app/top-bar-open-project-control";
import { TopBarProjectShortcutControl } from "@/components/app/top-bar-project-shortcut-control";
import { TopBarPromptShortcutControl } from "@/components/app/top-bar-prompt-shortcut-control";
import { TopBarScopeSection } from "@/components/app/top-bar-scope-section";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import type { PromptShortcut, RuntimeProjectShortcut } from "@/runtime/types";
import { useCardListDisplay } from "@/theme/card-list-display";
import type { OpenTargetId, OpenTargetOption } from "@/utils/open-targets";
import { isMacPlatform } from "@/utils/platform";
import { useMeasure } from "@/utils/react-use";

const TOP_BAR_COMPACT_WIDTH = 1000;
// Drop supplementary context before the project and base labels shrink to fragments.
const TOP_BAR_FULL_CONTEXT_WIDTH = 1180;
// At this width a resized sidebar can leave less space than the fixed controls need.
const TOP_BAR_MINIMAL_WIDTH = 560;

type SettingsSection = "shortcuts";
type CreateShortcutResult = { ok: boolean; message?: string };

interface TopBarRepositoryActions {
	branch: React.ReactNode;
	baseRef?: { control: React.ReactNode; description: string };
	sync?: React.ReactNode;
}

export { GitBranchStatusControl } from "@/components/app/git-branch-status-control";

export function TopBar({
	onBack,
	projectName,
	projectPath,
	isProjectPathLoading = false,
	projectHint,
	runtimeHint,
	onToggleTerminal,
	isTerminalOpen,
	isTerminalLoading,
	onCopyConversation,
	isCopyingConversation,
	taskUsageSlot,
	onOpenSettings,
	onOpenDiagnostics,
	showDebugButton,
	onOpenDebugDialog,
	shortcuts,
	selectedShortcutLabel,
	onSelectShortcutLabel,
	runningShortcutLabel,
	onRunShortcut,
	onCreateFirstShortcut,
	promptShortcuts,
	activePromptShortcut,
	onSelectPromptShortcutLabel,
	isPromptShortcutRunning,
	onRunPromptShortcut,
	onManagePromptShortcuts,
	openTargetOptions,
	selectedOpenTargetId,
	onSelectOpenTarget,
	onOpenProject,
	canOpenProject,
	isOpeningProject,
	selectedTaskId,
	hideProjectDependentActions = false,
	repositoryActions,
	scopeType: rawScopeType,
	taskTitle,
}: {
	onBack?: () => void;
	projectName?: string;
	projectPath?: string;
	isProjectPathLoading?: boolean;
	projectHint?: string;
	runtimeHint?: string;
	onToggleTerminal?: () => void;
	isTerminalOpen?: boolean;
	isTerminalLoading?: boolean;
	onCopyConversation?: () => void;
	isCopyingConversation?: boolean;
	taskUsageSlot?: React.ReactNode;
	onOpenSettings?: (section?: SettingsSection) => void;
	onOpenDiagnostics?: () => void;
	showDebugButton?: boolean;
	onOpenDebugDialog?: () => void;
	shortcuts?: RuntimeProjectShortcut[];
	selectedShortcutLabel?: string | null;
	onSelectShortcutLabel?: (shortcutLabel: string) => void;
	runningShortcutLabel?: string | null;
	onRunShortcut?: (shortcutLabel: string) => void;
	onCreateFirstShortcut?: (shortcut: RuntimeProjectShortcut) => Promise<CreateShortcutResult>;
	promptShortcuts?: PromptShortcut[];
	activePromptShortcut?: PromptShortcut | null;
	onSelectPromptShortcutLabel?: (label: string) => void;
	isPromptShortcutRunning?: boolean;
	onRunPromptShortcut?: (taskId: string, shortcutLabel: string) => void;
	onManagePromptShortcuts?: () => void;
	openTargetOptions?: readonly OpenTargetOption[];
	selectedOpenTargetId?: OpenTargetId;
	onSelectOpenTarget?: (targetId: OpenTargetId) => void;
	onOpenProject?: () => void;
	canOpenProject?: boolean;
	isOpeningProject?: boolean;
	selectedTaskId?: string | null;
	hideProjectDependentActions?: boolean;
	repositoryActions?: TopBarRepositoryActions;
	scopeType?: "home" | "task" | "branch_view";
	taskTitle?: string | null;
}): React.ReactElement {
	const terminalActionLabel = isTerminalOpen ? "Hide shell" : "Open terminal";
	const scopeType = rawScopeType ?? "home";

	const [topBarRef, { width }] = useMeasure<HTMLElement>();
	// Start in the smallest layout until the first measurement arrives.
	const { showDiagnosticsButton, showUsageButton } = useCardListDisplay();
	const compact = width < TOP_BAR_COMPACT_WIDTH;
	const minimal = width < TOP_BAR_MINIMAL_WIDTH;
	const repository = hideProjectDependentActions ? undefined : repositoryActions;
	const condenseContext = width < TOP_BAR_FULL_CONTEXT_WIDTH;
	const baseRefInMenu = condenseContext ? repository?.baseRef : undefined;

	const openProjectAction =
		!hideProjectDependentActions &&
		projectPath &&
		openTargetOptions &&
		selectedOpenTargetId &&
		onSelectOpenTarget &&
		onOpenProject ? (
			<TopBarOpenProjectControl
				options={openTargetOptions}
				selectedOptionId={selectedOpenTargetId}
				disabled={!canOpenProject || Boolean(isOpeningProject) || isProjectPathLoading}
				loading={Boolean(isOpeningProject)}
				onOpen={onOpenProject}
				onSelectOption={onSelectOpenTarget}
			/>
		) : null;
	const runShortcutAction = !hideProjectDependentActions ? (
		<TopBarProjectShortcutControl
			shortcuts={shortcuts}
			selectedShortcutLabel={selectedShortcutLabel}
			onSelectShortcutLabel={onSelectShortcutLabel}
			runningShortcutLabel={runningShortcutLabel}
			onRunShortcut={onRunShortcut}
			onCreateFirstShortcut={onCreateFirstShortcut}
			onOpenSettings={onOpenSettings}
		/>
	) : null;
	const promptShortcutAction =
		!hideProjectDependentActions && selectedTaskId && activePromptShortcut && onRunPromptShortcut ? (
			<TopBarPromptShortcutControl
				selectedTaskId={selectedTaskId}
				promptShortcuts={promptShortcuts}
				activePromptShortcut={activePromptShortcut}
				onSelectPromptShortcutLabel={onSelectPromptShortcutLabel}
				isPromptShortcutRunning={isPromptShortcutRunning}
				onRunPromptShortcut={onRunPromptShortcut}
				onManagePromptShortcuts={onManagePromptShortcuts}
			/>
		) : null;
	const copyConversationAction = onCopyConversation ? (
		<Tooltip side="bottom" content="Copy full conversation">
			<Button
				variant="ghost"
				size="sm"
				icon={isCopyingConversation ? <Spinner size={16} /> : <Copy size={16} />}
				onClick={onCopyConversation}
				disabled={isCopyingConversation}
				aria-label="Copy full conversation"
				className={topBarIconClass}
			/>
		</Tooltip>
	) : null;
	const diagnosticsAction =
		showDiagnosticsButton && onOpenDiagnostics ? (
			<Tooltip side="bottom" content="Diagnostics">
				<Button
					variant="ghost"
					size="sm"
					icon={<Activity size={16} />}
					onClick={onOpenDiagnostics}
					aria-label="Open diagnostics"
					data-testid="open-diagnostics-button"
					className={topBarIconClass}
				/>
			</Tooltip>
		) : null;
	const debugAction =
		showDebugButton && onOpenDebugDialog ? (
			<Tooltip side="bottom" content="Developer tools">
				<Button
					variant="ghost"
					size="sm"
					icon={<Wrench size={16} />}
					onClick={onOpenDebugDialog}
					aria-label="Developer tools"
					data-testid="open-debug-dialog-button"
					className={topBarIconClass}
				/>
			</Tooltip>
		) : null;
	// Keep the task title readable in a narrow bar, including when developer tools are enabled.
	const debugInMoreActions = compact && scopeType === "task" ? debugAction : null;
	const desktopUpdateAction = (
		<div
			className="contents @max-[74rem]/top-bar:[&>button]:ml-0 @max-[74rem]/top-bar:[&>button]:size-7 @max-[74rem]/top-bar:[&>button]:gap-0 @max-[74rem]/top-bar:[&>button]:px-0 @max-[74rem]/top-bar:[&>button]:text-[0px]"
			title="Desktop update available"
		>
			<DesktopUpdateControl />
		</div>
	);
	const settingsAction = (
		<Button
			variant="ghost"
			size="sm"
			icon={<Settings size={16} />}
			onClick={() => onOpenSettings?.()}
			aria-label="Settings"
			title="Settings"
			data-testid="open-settings-button"
			className={topBarIconClass}
		/>
	);
	const usageAction = showUsageButton && !hideProjectDependentActions && selectedTaskId ? taskUsageSlot : null;

	return (
		<nav
			ref={topBarRef}
			className={cn(
				"kb-top-bar @container/top-bar flex h-[42px] min-w-0 shrink-0 items-center border-b border-border bg-chrome pr-1 pl-2",
				// Padding must not depend on the measured mode: the measurement is the
				// content box, so mode-dependent padding would flip the mode back and forth.
				compact ? "gap-0.5" : "gap-1",
			)}
		>
			<TopBarScopeSection
				onBack={onBack}
				scopeType={scopeType}
				taskTitle={taskTitle}
				projectName={projectName}
				projectPath={projectPath}
				isProjectPathLoading={isProjectPathLoading}
				projectHint={minimal ? undefined : projectHint}
				runtimeHint={minimal ? undefined : runtimeHint}
				onOpenSettings={onOpenSettings ? () => onOpenSettings() : undefined}
				hideProjectDependentActions={hideProjectDependentActions}
				condenseContext={condenseContext}
				minimal={minimal}
				baseRefDescription={repository?.baseRef?.description}
				repositorySlot={
					!minimal && repository ? (
						<>
							{repository.branch}
							{!condenseContext && repository.baseRef?.control}
							{repository.sync}
						</>
					) : null
				}
			/>
			<div className="flex shrink-0 items-center gap-0.5">
				{!minimal && openProjectAction}
				{!minimal && runShortcutAction}
				{!compact && promptShortcutAction}
				{!compact && (openProjectAction || runShortcutAction || promptShortcutAction) ? (
					<span aria-hidden="true" className="h-[18px] w-px shrink-0 bg-border" />
				) : null}
				<div className={cn("flex shrink-0 items-center", compact ? "gap-0.5" : "gap-1")}>
					{onToggleTerminal ? (
						<Tooltip
							side="bottom"
							content={
								<span className="inline-flex items-center gap-1.5 whitespace-nowrap">
									<span>{terminalActionLabel}</span>
									<span className="inline-flex items-center gap-0.5 whitespace-nowrap">
										<span>(</span>
										{isMacPlatform ? <Command size={11} /> : <span>Ctrl</span>}
										<span>+ J)</span>
									</span>
								</span>
							}
						>
							<Button
								variant="ghost"
								size="sm"
								icon={<Terminal size={16} />}
								onClick={onToggleTerminal}
								disabled={Boolean(isTerminalLoading)}
								aria-label={terminalActionLabel}
								aria-pressed={isTerminalOpen}
								className={cn(
									topBarIconClass,
									"aria-pressed:shadow-[inset_0_-2px_var(--color-accent)] aria-pressed:text-accent-hover",
								)}
							/>
						</Tooltip>
					) : null}
					{!minimal && usageAction}
					{!compact && copyConversationAction}
					{!minimal && diagnosticsAction}
					{!minimal && !debugInMoreActions && debugAction}
					{!minimal && desktopUpdateAction}
					{baseRefInMenu ||
					(compact && (minimal || promptShortcutAction || copyConversationAction || debugInMoreActions)) ? (
						<TopBarMoreActions>
							{minimal && !hideProjectDependentActions ? (
								<>
									{projectHint ? (
										<p className="basis-full text-xs text-text-secondary">{projectHint}</p>
									) : null}
									{runtimeHint ? <p className="basis-full text-xs text-status-orange">{runtimeHint}</p> : null}
								</>
							) : null}
							{minimal && repository?.branch}
							{baseRefInMenu?.control}
							{minimal && repository?.sync}
							{minimal && openProjectAction}
							{minimal && runShortcutAction}
							{compact && promptShortcutAction}
							{minimal && usageAction}
							{compact && copyConversationAction}
							{minimal && diagnosticsAction}
							{minimal ? debugAction : debugInMoreActions}
							{minimal && desktopUpdateAction}
							{minimal && settingsAction}
						</TopBarMoreActions>
					) : null}
					{!minimal && settingsAction}
				</div>
			</div>
		</nav>
	);
}
