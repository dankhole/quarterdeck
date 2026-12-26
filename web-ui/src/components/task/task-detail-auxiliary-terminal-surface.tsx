import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ArrowDown, ArrowUp, ChevronDown, Keyboard, Maximize2, Minimize2, Plus } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { notifyError } from "@/components/app-toaster";
import { preventRepeatedActivation } from "@/components/shared/command-activation";
import type { TaskDetailTerminalProps } from "@/components/task/task-detail-screen";
import { TaskWorkspacePreviewAction } from "@/components/task/task-workspace-preview-action";
import { ShellTerminalPanel } from "@/components/terminal";
import {
	getWorkspaceTerminalStatus,
	TASK_TERMINAL_COMPACT_BUTTON,
	TASK_TERMINAL_ICON_BUTTON,
	TaskTerminalStatusRow,
	type WorkspaceTerminalStatus,
} from "@/components/terminal/task-terminal-tab-chrome";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { FloatingInput } from "@/components/ui/floating-field";
import { Tooltip } from "@/components/ui/tooltip";
import {
	LEGACY_SHELL_TAB,
	MAX_TASK_SHELL_NAME_LENGTH,
	type TaskWorkspaceTab,
	taskWorkspaceTabKey,
} from "@/hooks/terminal/task-workspace-tabs";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { TERMINAL_THEME_COLORS } from "@/terminal/theme-colors";
import { toErrorMessage } from "@/utils/to-error-message";

interface TaskDetailAuxiliaryTerminalSurfaceProps {
	currentProjectId: string;
	taskCreatedAt: number;
	terminalProps: TaskDetailTerminalProps;
	isLegacyShellStarting: boolean;
	showInputTarget: boolean;
	focusLegacyShell: boolean;
	onSummary: (projectId: string, summary: RuntimeTaskSessionSummary) => void;
	onHide: () => void;
	expand?: { expanded: boolean; toggle: () => void };
}

const exitTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function TaskDetailAuxiliaryTerminalSurface({
	currentProjectId,
	taskCreatedAt,
	terminalProps,
	isLegacyShellStarting,
	showInputTarget,
	focusLegacyShell,
	onSummary,
	onHide,
	expand,
}: TaskDetailAuxiliaryTerminalSurfaceProps): React.ReactElement {
	const { workspace } = terminalProps;
	const editorTrigger = useRef<HTMLElement | null>(null);
	const [editor, setEditor] = useState<{ id?: string; name: string } | null>(null);
	const [editorError, setEditorError] = useState<string | null>(null);
	const [focusedTab, setFocusedTab] = useState<string | null>(null);
	const railRef = useRef<HTMLDivElement>(null);
	const tabsId = useId();
	const active = workspace.tabs.find((tab) => taskWorkspaceTabKey(tab.kind, tab.id) === workspace.activeTab);
	const activeKey = active ? workspace.activeTab : LEGACY_SHELL_TAB;
	const legacySummary =
		terminalProps.bottomTerminalSummary?.taskCreatedAt === taskCreatedAt ? terminalProps.bottomTerminalSummary : null;
	const activeSummary = active ? active.summary : legacySummary;
	const legacyStatus = getWorkspaceTerminalStatus(legacySummary, isLegacyShellStarting ? "starting" : null);
	const tabs = [
		{ key: LEGACY_SHELL_TAB, name: "Shell", status: legacyStatus, summary: legacySummary },
		...workspace.tabs.map((tab) => ({
			key: taskWorkspaceTabKey(tab.kind, tab.id),
			name: tab.label,
			status: getWorkspaceTerminalStatus(tab.summary, tab.pending),
			summary: tab.summary,
		})),
	];
	const keyboardTab = tabs.some(({ key }) => key === focusedTab) ? focusedTab : activeKey;
	const activePanelId = `${tabsId}-panel`;
	const expandLabel = expand?.expanded ? "Collapse terminal" : "Expand terminal";
	const openShellEditor = (trigger: HTMLElement, id?: string, name = "") => {
		editorTrigger.current = trigger;
		setEditorError(null);
		setEditor({ id, name });
	};
	useEffect(() => {
		railRef.current
			?.querySelector('[aria-selected="true"]')
			?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
	}, [activeKey]);

	const moveTabFocus = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
		const count = tabs.length;
		const next =
			event.key === "ArrowRight"
				? (index + 1) % count
				: event.key === "ArrowLeft"
					? (index - 1 + count) % count
					: event.key === "Home"
						? 0
						: event.key === "End"
							? count - 1
							: null;
		if (next === null) return;
		event.preventDefault();
		railRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
	};

	return (
		<section
			aria-label="Task terminals"
			className="@container/workspace-terminals flex min-h-0 min-w-0 flex-1 flex-col bg-surface-0"
		>
			<div className="flex min-h-9 shrink-0 items-center gap-x-1 border-b border-border bg-chrome pr-1.5 pl-1 @max-[24rem]/workspace-terminals:flex-wrap">
				<div className="flex h-[35px] min-w-0 flex-1 items-stretch gap-0.5 @max-[24rem]/workspace-terminals:basis-full">
					<div
						ref={railRef}
						aria-label="Task terminals"
						role="tablist"
						className="flex min-w-0 gap-0.5 overflow-x-auto [scrollbar-width:none]"
						onBlur={(event) => {
							if (!event.currentTarget.contains(event.relatedTarget)) setFocusedTab(null);
						}}
					>
						{tabs.map(({ key, name, status, summary }, index) => {
							const selected = key === activeKey;
							const label = `${name} — ${status.label}`;
							return (
								<button
									key={key}
									id={`${tabsId}-${key}`}
									type="button"
									role="tab"
									aria-label={label}
									aria-controls={selected ? activePanelId : undefined}
									aria-selected={selected}
									tabIndex={key === keyboardTab ? 0 : -1}
									title={label}
									className={cn(
										"flex min-w-0 max-w-max grow shrink-0 basis-52 cursor-pointer items-center gap-[7px] border-b-2 px-2.5 text-[13px] hover:bg-surface-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent @max-[28rem]/workspace-terminals:basis-40",
										selected
											? "border-accent font-ui text-text-primary"
											: "border-transparent text-readable-gray hover:text-text-primary",
									)}
									onFocus={() => setFocusedTab(key)}
									onClick={() => workspace.selectTab(key)}
									onKeyDown={(event) => moveTabFocus(event, index)}
								>
									{summary?.pid != null || summary?.sessionInstanceId ? (
										<span
											aria-hidden="true"
											className={cn(
												"size-1.5 shrink-0 rounded-full",
												status.tone === "failed"
													? "bg-card-error-icon"
													: status.tone === "running"
														? "bg-status-green"
														: "bg-text-secondary",
											)}
										/>
									) : null}
									<span className="truncate">{name}</span>
								</button>
							);
						})}
					</div>
					<Tooltip content={workspace.canAddShell ? "New shell tab" : "Remove a stopped shell tab to add another"}>
						<span className="inline-flex self-center">
							<Button
								aria-label="New shell tab"
								size="sm"
								variant="ghost"
								className={TASK_TERMINAL_ICON_BUTTON}
								icon={<Plus size={15} />}
								disabled={!workspace.canAddShell}
								onClick={(event) => openShellEditor(event.currentTarget)}
							/>
						</span>
					</Tooltip>
				</div>
				<div className="ml-auto flex items-center gap-1 @max-[28rem]/workspace-terminals:gap-0.5 @max-[24rem]/workspace-terminals:min-h-8">
					{showInputTarget && activeSummary?.sessionInstanceId && (
						<TerminalInputTarget tabName={active?.label ?? "Shell"} />
					)}
					{(["run", "test"] as const).map((kind) => (
						<WorkspaceCommandMenu key={kind} kind={kind} workspace={workspace} />
					))}
					{workspace.configuredCommands.length > 0 ? (
						<span aria-hidden="true" className="mx-0.5 h-[18px] w-px bg-border" />
					) : null}
					{expand ? (
						<Tooltip content={expandLabel}>
							<Button
								aria-label={expandLabel}
								size="sm"
								variant="ghost"
								className={TASK_TERMINAL_ICON_BUTTON}
								icon={expand.expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
								onClick={expand.toggle}
							/>
						</Tooltip>
					) : null}
					<Tooltip content="Hide shell (keeps task terminals running)">
						<Button
							aria-label="Hide shell"
							size="sm"
							variant="ghost"
							className={TASK_TERMINAL_ICON_BUTTON}
							icon={<ChevronDown size={14} />}
							onClick={onHide}
						/>
					</Tooltip>
				</div>
			</div>
			<div
				id={activePanelId}
				data-terminal-input-pane={activeSummary?.pid != null ? "auxiliary" : undefined}
				role="tabpanel"
				aria-labelledby={`${tabsId}-${activeKey}`}
				className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
			>
				{active ? (
					<NamedTerminal
						key={active.terminalId}
						tab={active}
						projectRootPath={terminalProps.projectRootPath}
						projectId={currentProjectId}
						taskCreatedAt={taskCreatedAt}
						onSummary={onSummary}
						workspace={workspace}
						onRename={(trigger) => openShellEditor(trigger, active.id, active.label)}
					/>
				) : (
					<LegacyShell
						projectId={currentProjectId}
						taskCreatedAt={taskCreatedAt}
						terminalProps={terminalProps}
						summary={legacySummary}
						status={legacyStatus}
						starting={isLegacyShellStarting}
						autoFocus={focusLegacyShell}
						onSummary={onSummary}
					/>
				)}
			</div>
			<Dialog
				open={editor !== null}
				onOpenChange={(open) => {
					if (!open) setEditor(null);
				}}
				contentAriaDescribedBy={`${tabsId}-shell-explanation`}
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					if (editorTrigger.current?.isConnected) editorTrigger.current.focus();
					else railRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
				}}
			>
				<DialogHeader title={editor?.id ? "Rename shell tab" : "New shell tab"} />
				<form
					onSubmit={(event) => {
						event.preventDefault();
						if (!editor) return;
						const error = workspace.saveShell(editor.name, editor.id);
						setEditorError(error);
						if (!error) setEditor(null);
					}}
				>
					<DialogBody>
						<DialogDescription id={`${tabsId}-shell-explanation`} className="mb-4 text-sm text-readable-gray">
							{editor?.id
								? "Renaming does not affect the shell process."
								: "Give this shell a name. It won’t run until you start it."}
						</DialogDescription>
						<FloatingInput
							label="Shell name"
							classic={{
								wrapperClassName: "flex flex-col gap-2 text-sm font-emphasis",
								className:
									"w-full rounded-md border border-border-bright bg-surface-0 px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-accent",
							}}
							value={editor?.name ?? ""}
							maxLength={MAX_TASK_SHELL_NAME_LENGTH}
							placeholder="e.g. Database logs"
							onChange={(event) => {
								const name = event.target.value;
								setEditor((value) => (value ? { ...value, name } : null));
								setEditorError(null);
							}}
						/>
						{editorError ? (
							<p role="alert" className="mt-2 text-sm text-readable-status-red">
								{editorError}
							</p>
						) : null}
					</DialogBody>
					<DialogFooter>
						<Button onClick={() => setEditor(null)}>Cancel</Button>
						<Button variant="primary" type="submit">
							{editor?.id ? "Save name" : "Add shell"}
						</Button>
					</DialogFooter>
				</form>
			</Dialog>
		</section>
	);
}

function TerminalInputTarget({ tabName }: { tabName: string }): React.ReactElement {
	return (
		<span
			className="kb-terminal-input-target mr-1.5 inline-flex w-32 shrink-0 items-center justify-end gap-1.5 border-r border-border-bright pr-3 text-xs font-ui"
			aria-live="polite"
			aria-atomic="true"
		>
			<Keyboard size={15} className="shrink-0" aria-hidden />
			<span className="sr-only">Keyboard input: </span>
			<span data-input-target="none">No input</span>
			<span data-input-target="agent" className="items-center gap-1">
				Agent chat <ArrowUp size={14} aria-hidden />
			</span>
			<span data-input-target="auxiliary" className="min-w-0 items-center gap-1" title={tabName}>
				<span className="truncate">{tabName}</span>
				<ArrowDown size={14} className="shrink-0" aria-hidden />
			</span>
		</span>
	);
}

function WorkspaceCommandMenu({
	kind,
	workspace,
}: {
	kind: "run" | "test";
	workspace: TaskDetailTerminalProps["workspace"];
}): React.ReactElement | null {
	const commands = workspace.configuredCommands.filter((command) => command.kind === kind);
	if (!commands.length) return null;
	return (
		<DropdownMenu.Root>
			<DropdownMenu.Trigger asChild onKeyDownCapture={preventRepeatedActivation}>
				<Button
					size="sm"
					variant="ghost"
					className={TASK_TERMINAL_COMPACT_BUTTON}
					iconRight={<ChevronDown size={14} />}
				>
					{kind === "run" ? "Run" : "Test"}
				</Button>
			</DropdownMenu.Trigger>
			<DropdownMenu.Portal>
				<DropdownMenu.Content
					onKeyDownCapture={preventRepeatedActivation}
					align="end"
					sideOffset={4}
					className="z-20 max-h-[min(16rem,var(--radix-dropdown-menu-content-available-height))] min-w-36 max-w-[min(24rem,var(--radix-dropdown-menu-content-available-width))] overflow-y-auto rounded-md border border-border-bright bg-surface-2 p-1 text-[13px] shadow-lg"
				>
					{commands.map(({ id, label, commandPreview }) => (
						<DropdownMenu.Item
							key={id}
							className="cursor-pointer rounded-sm px-2 py-1.5 outline-none focus:bg-surface-3"
							textValue={label}
							title={commandPreview === undefined ? label : `${label}\n${commandPreview}`}
							onSelect={() => {
								void workspace.runShortcut(id).catch((error: unknown) => notifyError(toErrorMessage(error)));
							}}
						>
							<bdi className={cn("block", commandPreview === undefined ? "truncate" : "wrap-anywhere")}>
								{label}
							</bdi>
							{commandPreview !== undefined ? (
								<code dir="ltr" className="block wrap-anywhere whitespace-pre-wrap text-xs kb-meta-text">
									{commandPreview}
								</code>
							) : null}
						</DropdownMenu.Item>
					))}
				</DropdownMenu.Content>
			</DropdownMenu.Portal>
		</DropdownMenu.Root>
	);
}

interface WorkspaceViewerProps {
	projectId: string;
	taskCreatedAt: number;
	onSummary: TaskDetailAuxiliaryTerminalSurfaceProps["onSummary"];
}

function LegacyShell({
	projectId,
	taskCreatedAt,
	terminalProps,
	summary,
	status,
	starting,
	autoFocus,
	onSummary,
}: WorkspaceViewerProps & {
	terminalProps: TaskDetailTerminalProps;
	summary: RuntimeTaskSessionSummary | null;
	status: WorkspaceTerminalStatus;
	starting: boolean;
	autoFocus: boolean;
}): React.ReactElement {
	const running = summary?.pid != null;
	const taskId = terminalProps.bottomTerminalTaskId;
	const renderHeader = (clearTerminal?: () => void) => (
		<TaskTerminalStatusRow
			status={status}
			busy={starting}
			workspacePath={
				taskId && (summary?.sessionInstanceId || starting)
					? (summary?.sessionLaunchPath ?? terminalProps.bottomTerminalSubtitle ?? terminalProps.projectRootPath)
					: undefined
			}
			projectRootPath={terminalProps.projectRootPath}
			details={
				!taskId || (!summary?.sessionInstanceId && !starting) ? (
					<TerminalStartHint>Start this shell to open a prompt.</TerminalStartHint>
				) : null
			}
			onStart={!running ? () => terminalProps.workspace.startTab(LEGACY_SHELL_TAB) : undefined}
			onStop={running ? terminalProps.onBottomTerminalTerminate : undefined}
			stopLabel="Terminate shell"
			actions={[
				...(running && terminalProps.bottomTerminalAgentCommand && terminalProps.onBottomTerminalSendAgentCommand
					? [
							{
								label: `Run ${terminalProps.bottomTerminalAgentCommand}`,
								run: terminalProps.onBottomTerminalSendAgentCommand,
							},
						]
					: []),
				...(clearTerminal ? [{ label: "Clear terminal", run: clearTerminal }] : []),
				...(terminalProps.onBottomTerminalRestart
					? [{ label: "Restart terminal", run: terminalProps.onBottomTerminalRestart, disabled: starting }]
					: []),
			]}
		/>
	);
	return taskId && (summary?.sessionInstanceId || starting) ? (
		<ShellTerminalPanel
			key={taskId}
			taskId={taskId}
			projectId={projectId}
			taskCreatedAt={taskCreatedAt}
			summary={summary}
			onSummary={onSummary}
			autoFocus={autoFocus}
			renderHeader={renderHeader}
			panelBackgroundColor="var(--color-surface-0)"
			terminalBackgroundColor={TERMINAL_THEME_COLORS.surfaceRaised}
			cursorColor={TERMINAL_THEME_COLORS.textPrimary}
		/>
	) : (
		renderHeader()
	);
}

function NamedTerminal({
	tab,
	projectRootPath,
	projectId,
	taskCreatedAt,
	onSummary,
	workspace,
	onRename,
}: WorkspaceViewerProps & {
	tab: TaskWorkspaceTab;
	projectRootPath?: string | null;
	workspace: TaskDetailTerminalProps["workspace"];
	onRename: (trigger: HTMLElement) => void;
}): React.ReactElement {
	const { summary } = tab;
	const running = summary?.pid != null;
	const instanceId = summary?.sessionInstanceId;
	const key = taskWorkspaceTabKey(tab.kind, tab.id);
	const lastRunTime =
		tab.kind === "command" && !running && instanceId && summary && Number.isFinite(summary.updatedAt)
			? new Date(summary.updatedAt)
			: null;
	const error = tab.error ? (
		<p role="alert" className="shrink-0 border-b border-border px-3 py-2 text-xs text-readable-status-red">
			{tab.error}
		</p>
	) : null;
	const renderHeader = (clearTerminal?: () => void) => (
		<>
			<TaskTerminalStatusRow
				status={getWorkspaceTerminalStatus(summary, tab.pending)}
				busy={Boolean(tab.pending)}
				command={tab.shortcut?.command}
				workspacePath={instanceId ? summary?.sessionLaunchPath : undefined}
				projectRootPath={projectRootPath}
				details={
					lastRunTime ? (
						<span className="min-w-0 shrink-[0.5] truncate" title="Last run does not reflect later edits.">
							Last run: <time dateTime={lastRunTime.toISOString()}>{exitTimeFormat.format(lastRunTime)}</time> ·
							Does not reflect later edits
						</span>
					) : !instanceId ? (
						<TerminalStartHint>
							{tab.kind === "shell"
								? "Start this shell to open a prompt."
								: "Start this saved command to see its output."}
						</TerminalStartHint>
					) : null
				}
				preview={
					tab.kind === "command" && running && instanceId ? (
						<TaskWorkspacePreviewAction
							key={JSON.stringify([projectId, tab.terminalId, instanceId])}
							projectId={projectId}
							terminalId={tab.terminalId}
							sessionInstanceId={instanceId}
						/>
					) : null
				}
				onStart={!running && !tab.orphaned ? () => workspace.startTab(key) : undefined}
				onStop={running && instanceId ? () => workspace.stopTab(key, instanceId) : undefined}
				actions={[
					...(clearTerminal ? [{ label: "Clear terminal", run: clearTerminal }] : []),
					...(tab.kind === "shell" && !tab.orphaned
						? [
								{ label: "Rename tab", run: onRename },
								{
									label: "Remove tab",
									run: () => workspace.removeShell(tab.id),
									disabled: running || Boolean(tab.pending),
								},
							]
						: []),
				]}
			/>
			{error}
		</>
	);
	return instanceId ? (
		<ShellTerminalPanel
			taskId={tab.terminalId}
			projectId={projectId}
			taskCreatedAt={taskCreatedAt}
			summary={summary}
			onSummary={onSummary}
			renderHeader={renderHeader}
			panelBackgroundColor="var(--color-surface-0)"
			terminalBackgroundColor={TERMINAL_THEME_COLORS.surfaceRaised}
		/>
	) : (
		renderHeader()
	);
}

function TerminalStartHint({ children }: { children: string }): React.ReactElement {
	return (
		<span className="truncate" title={children}>
			{children}
		</span>
	);
}
