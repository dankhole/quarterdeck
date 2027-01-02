import * as Popover from "@radix-ui/react-popover";
import { Activity, ClipboardCopy, Command, Copy, Settings, Terminal, Wrench } from "lucide-react";
import { useRef } from "react";
import { DesktopUpdateControl } from "@/components/app/desktop-update-control";
import type { TaskUsageControlProps } from "@/components/app/task-usage-control";
import { topBarIconClass, topBarMoreActionClass } from "@/components/app/top-bar-control-styles";
import { TopBarMoreActions } from "@/components/app/top-bar-more-actions";
import { TopBarOpenProjectControl } from "@/components/app/top-bar-open-project-control";
import { TopBarProjectShortcutControl } from "@/components/app/top-bar-project-shortcut-control";
import { TopBarPromptShortcutControl } from "@/components/app/top-bar-prompt-shortcut-control";
import { TopBarScopeSection } from "@/components/app/top-bar-scope-section";
import { copyToClipboard } from "@/components/git/panels/context-menu-utils";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import type { ProjectShortcutSelection, ProjectShortcutTarget } from "@/hooks/settings/shortcut-actions";
import type { PromptShortcut, RuntimeProjectShortcut } from "@/runtime/types";
import { useCardListDisplay } from "@/theme/card-list-display";
import type { OpenTargetId, OpenTargetOption } from "@/utils/open-targets";
import { isMacPlatform } from "@/utils/platform";
import { useMeasure } from "@/utils/react-use";

const TOP_BAR_COMPACT_WIDTH = 1000;
// At this width a resized sidebar can leave less space than the fixed controls need.
const TOP_BAR_MINIMAL_WIDTH = 560;
// Only an extremely wide resized sidebar pushes the separate Git controls into overflow.
const TOP_BAR_REPOSITORY_MIN_WIDTH = 400;

type SettingsSection = "shortcuts" | "runtime-environment";
type CreateShortcutResult = { ok: boolean; message?: string };

interface TopBarRepositoryActions {
	branch: React.ReactNode;
	baseRef?: React.ReactNode;
	sync?: React.ReactNode;
}

export { GitBranchStatusControl } from "@/components/app/git-branch-status-control";

export function TopBar({
	onBack,
	projectPath,
	isProjectPathLoading = false,
	projectHint,
	runtimeHint,
	onToggleTerminal,
	isTerminalOpen,
	isTerminalLoading,
	onCopyConversation,
	isCopyingConversation,
	taskUsage,
	onOpenSettings,
	onOpenDiagnostics,
	showDebugButton,
	onOpenDebugDialog,
	shortcutProjectId,
	shortcutTaskCreatedAt,
	shortcuts,
	shortcutSelection,
	onSelectShortcut,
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
	projectPath?: string;
	isProjectPathLoading?: boolean;
	projectHint?: string;
	runtimeHint?: string;
	onToggleTerminal?: () => void;
	isTerminalOpen?: boolean;
	isTerminalLoading?: boolean;
	onCopyConversation?: () => void;
	isCopyingConversation?: boolean;
	taskUsage?: TaskUsageControlProps;
	onOpenSettings?: (section?: SettingsSection) => void;
	onOpenDiagnostics?: () => void;
	showDebugButton?: boolean;
	onOpenDebugDialog?: () => void;
	shortcutProjectId?: string | null;
	shortcutTaskCreatedAt?: number | null;
	shortcuts?: RuntimeProjectShortcut[];
	shortcutSelection?: ProjectShortcutSelection;
	onSelectShortcut?: (id: string) => void;
	runningShortcutLabel?: string | null;
	onRunShortcut?: (target: ProjectShortcutTarget) => void;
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

	const moreTrigger = useRef<HTMLButtonElement>(null);
	const [topBarRef, { width }] = useMeasure<HTMLElement>();
	// Start in the smallest layout until the first measurement arrives.
	const { showDiagnosticsButton, showUsageButton } = useCardListDisplay();
	const compact = width < TOP_BAR_COMPACT_WIDTH;
	const minimal = width < TOP_BAR_MINIMAL_WIDTH;
	const repositoryInMoreActions = width < TOP_BAR_REPOSITORY_MIN_WIDTH;
	const repository = hideProjectDependentActions ? undefined : repositoryActions;
	const repositoryControls = repository ? (
		<>
			{repository.branch}
			{repository.baseRef}
			{repository.sync}
		</>
	) : null;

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
			key={JSON.stringify([shortcutProjectId, selectedTaskId, shortcutTaskCreatedAt])}
			shortcuts={shortcuts}
			selection={shortcutSelection}
			inOverflow={minimal}
			onSelectShortcut={onSelectShortcut}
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
				overflowTrigger={compact ? moreTrigger : undefined}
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
				className={compact ? topBarMoreActionClass : topBarIconClass}
			>
				{compact && "Copy full conversation"}
			</Button>
		</Tooltip>
	) : null;
	const diagnosticsAction =
		showDiagnosticsButton && onOpenDiagnostics ? (
			<Popover.Close asChild>
				<Button
					variant="ghost"
					size="sm"
					icon={<Activity size={16} aria-hidden="true" />}
					onClick={onOpenDiagnostics}
					aria-label="Open diagnostics"
					data-testid="open-diagnostics-button"
					className={topBarMoreActionClass}
				>
					Diagnostics
				</Button>
			</Popover.Close>
		) : null;
	const copyPathAction =
		!hideProjectDependentActions && projectPath && !isProjectPathLoading ? (
			<Button
				variant="ghost"
				size="sm"
				icon={<ClipboardCopy size={16} aria-hidden="true" />}
				onClick={() => copyToClipboard(projectPath, "Folder path")}
				title={projectPath}
				className={topBarMoreActionClass}
			>
				Copy folder path
			</Button>
		) : null;
	const debugInMenu = minimal || (compact && scopeType === "task");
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
					className={debugInMenu ? topBarMoreActionClass : topBarIconClass}
				>
					{debugInMenu && "Developer tools"}
				</Button>
			</Tooltip>
		) : null;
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
			onClick={() => {
				if (minimal) moreTrigger.current?.focus({ preventScroll: true });
				onOpenSettings?.();
			}}
			aria-label="Settings"
			title="Settings"
			data-testid="open-settings-button"
			className={minimal ? topBarMoreActionClass : topBarIconClass}
		>
			{minimal && "Settings"}
		</Button>
	);
	const usageAction = showUsageButton && !hideProjectDependentActions && selectedTaskId ? taskUsage : null;

	return (
		<nav
			ref={topBarRef}
			className={cn(
				"kb-top-bar @container/top-bar flex h-(--workspace-header-height) min-w-0 shrink-0 items-center border-b border-border bg-chrome pr-1 pl-2",
				// Padding must not depend on the measured mode: the measurement is the
				// content box, so mode-dependent padding would flip the mode back and forth.
				compact ? "gap-0.5" : "gap-1",
			)}
		>
			<TopBarScopeSection
				onBack={onBack}
				scopeType={scopeType}
				taskTitle={taskTitle}
				projectHint={minimal || hideProjectDependentActions ? undefined : projectHint}
				runtimeHint={minimal || hideProjectDependentActions ? undefined : runtimeHint}
				onOpenSettings={onOpenSettings ? () => onOpenSettings("runtime-environment") : undefined}
				repositorySlot={repositoryInMoreActions ? null : repositoryControls}
			/>
			{!minimal && openProjectAction}
			{!minimal && runShortcutAction}
			<div className={cn("flex shrink-0 items-center gap-0.5", compact && !minimal && runShortcutAction && "ml-1")}>
				{!compact && promptShortcutAction}
				{!compact && (openProjectAction || runShortcutAction || promptShortcutAction) ? (
					<span aria-hidden="true" className="mx-1 h-[18px] w-px shrink-0 bg-border" />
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
					{!compact && copyConversationAction}
					{!debugInMenu && debugAction}
					{!minimal && desktopUpdateAction}
					{minimal ||
					copyPathAction ||
					usageAction ||
					diagnosticsAction ||
					(compact && (promptShortcutAction || copyConversationAction || (debugInMenu && debugAction))) ? (
						<TopBarMoreActions usage={usageAction} triggerRef={moreTrigger}>
							{minimal && !hideProjectDependentActions ? (
								<>
									{projectHint ? <p className="basis-full text-xs text-readable-gray">{projectHint}</p> : null}
									{runtimeHint ? (
										<Button
											size="sm"
											variant="ghost"
											className="text-status-orange"
											disabled={!onOpenSettings}
											onClick={() => onOpenSettings?.("runtime-environment")}
										>
											{runtimeHint}
										</Button>
									) : null}
								</>
							) : null}
							{repositoryInMoreActions && repositoryControls}
							{minimal && openProjectAction}
							{minimal && runShortcutAction}
							{compact && promptShortcutAction}
							{compact && copyConversationAction}
							{copyPathAction}
							{diagnosticsAction}
							{debugInMenu && debugAction}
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
