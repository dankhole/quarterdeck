import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ChevronDown, MoreHorizontal, Play, Plus, Square } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { notifyError } from "@/components/app-toaster";
import type { TaskDetailTerminalProps } from "@/components/task/task-detail-screen";
import { TaskWorkspacePreviewAction } from "@/components/task/task-workspace-preview-action";
import { ShellTerminalPanel } from "@/components/terminal";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Tooltip } from "@/components/ui/tooltip";
import {
	AGENT_TAB,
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
	onSummary: (projectId: string, summary: RuntimeTaskSessionSummary) => void;
	children: ReactNode;
}

function getTabStatus(tab: TaskWorkspaceTab): string {
	if (tab.pending === "starting") return "Starting…";
	if (tab.pending === "stopping") return "Stopping…";
	if (tab.summary?.pid != null) return "Running";
	if (!tab.summary?.sessionInstanceId) return "Not started";
	return tab.summary.exitCode === null ? "Stopped" : `Exited ${tab.summary.exitCode}`;
}

const exitTimeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function TaskDetailAuxiliaryTerminalSurface({
	currentProjectId,
	taskCreatedAt,
	terminalProps,
	onSummary,
	children,
}: TaskDetailAuxiliaryTerminalSurfaceProps): React.ReactElement {
	const { workspace } = terminalProps;
	const editorTrigger = useRef<HTMLElement | null>(null);
	const [editor, setEditor] = useState<{ id?: string; name: string } | null>(null);
	const [editorError, setEditorError] = useState<string | null>(null);
	const railRef = useRef<HTMLDivElement>(null);
	const tabsId = useId();
	const active = workspace.tabs.find((tab) => taskWorkspaceTabKey(tab.kind, tab.id) === workspace.activeTab);
	const legacySummary = terminalProps.bottomTerminalSummary;
	const legacyStatus =
		legacySummary?.pid != null
			? "Running"
			: legacySummary?.exitCode != null
				? `Exited ${legacySummary.exitCode}`
				: null;
	const tabs = [
		{ key: AGENT_TAB, name: "Agent", status: null },
		{ key: LEGACY_SHELL_TAB, name: "Shell", status: legacyStatus },
		...workspace.tabs.map((tab) => ({
			key: taskWorkspaceTabKey(tab.kind, tab.id),
			name: tab.label,
			status: getTabStatus(tab),
		})),
	];
	const activePanelId = `${tabsId}-panel`;
	const openShellEditor = (trigger: HTMLElement, id?: string, name = "") => {
		editorTrigger.current = trigger;
		setEditorError(null);
		setEditor({ id, name });
	};
	useEffect(() => {
		railRef.current
			?.querySelector('[aria-selected="true"]')
			?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
	}, [workspace.activeTab]);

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
		<div className="@container/workspace-terminals flex min-h-0 min-w-0 flex-1 flex-col bg-surface-1">
			<div className="flex shrink-0 items-center gap-1 border-b border-border px-2 pt-1 @max-[36rem]/workspace-terminals:flex-wrap">
				<div
					ref={railRef}
					aria-label="Task terminals"
					role="tablist"
					className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto @max-[36rem]/workspace-terminals:basis-full"
				>
					{tabs.map(({ key, name, status }, index) => {
						const selected = key === workspace.activeTab;
						return (
							<button
								key={key}
								id={`${tabsId}-${key}`}
								type="button"
								role="tab"
								aria-controls={selected ? activePanelId : undefined}
								aria-selected={selected}
								tabIndex={selected ? 0 : -1}
								title={status ? `${name} — ${status}` : name}
								className={cn(
									"flex h-8 max-w-52 shrink-0 cursor-pointer items-center gap-2 rounded-t-sm border-b-2 px-2.5 text-[13px] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent @max-[36rem]/workspace-terminals:max-w-40",
									selected
										? "border-accent font-medium text-text-primary"
										: "border-transparent text-text-secondary hover:bg-surface-2 hover:text-text-primary",
								)}
								onClick={() => workspace.selectTab(key)}
								onKeyDown={(event) => moveTabFocus(event, index)}
							>
								<span className="truncate">{name}</span>
								{status ? (
									<span
										className={cn(
											"shrink-0 text-xs",
											status === "Running" ? "text-status-green" : "text-text-secondary",
										)}
									>
										{status}
									</span>
								) : null}
							</button>
						);
					})}
				</div>
				{(["run", "test"] as const).map((kind) => (
					<WorkspaceCommandMenu key={kind} kind={kind} workspace={workspace} />
				))}
				<Tooltip content={workspace.canAddShell ? "New shell tab" : "Remove a stopped shell tab to add another"}>
					<span className="inline-flex">
						<Button
							aria-label="New shell tab"
							size="sm"
							variant="ghost"
							icon={<Plus size={15} />}
							disabled={!workspace.canAddShell}
							onClick={(event) => openShellEditor(event.currentTarget)}
						/>
					</span>
				</Tooltip>
			</div>
			<div
				id={activePanelId}
				role="tabpanel"
				aria-labelledby={`${tabsId}-${workspace.activeTab}`}
				className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
			>
				{workspace.activeTab === AGENT_TAB ? (
					children
				) : active ? (
					<NamedTerminal
						tab={active}
						projectId={currentProjectId}
						taskCreatedAt={taskCreatedAt}
						onSummary={onSummary}
						workspace={workspace}
						onRename={(trigger) => openShellEditor(trigger, active.id, active.label)}
					/>
				) : terminalProps.bottomTerminalTaskId ? (
					<div className="flex min-h-0 min-w-0 flex-1 px-3">
						<ShellTerminalPanel
							key={`detail-shell-${terminalProps.bottomTerminalTaskId}`}
							taskId={terminalProps.bottomTerminalTaskId}
							projectId={currentProjectId}
							taskCreatedAt={taskCreatedAt}
							summary={terminalProps.bottomTerminalSummary}
							onSummary={onSummary}
							autoFocus
							onClose={terminalProps.onBottomTerminalClose}
							onTerminate={terminalProps.onBottomTerminalTerminate}
							headerTitle="Shell"
							headerSubtitle={terminalProps.bottomTerminalSubtitle}
							panelBackgroundColor="var(--color-surface-1)"
							terminalBackgroundColor={TERMINAL_THEME_COLORS.surfaceRaised}
							cursorColor={TERMINAL_THEME_COLORS.textPrimary}
							launchCommand={legacySummary?.pid != null ? terminalProps.bottomTerminalAgentCommand : undefined}
							onLaunchCommand={terminalProps.onBottomTerminalSendAgentCommand}
							onRestart={terminalProps.onBottomTerminalRestart}
						/>
					</div>
				) : null}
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
						<DialogDescription id={`${tabsId}-shell-explanation`} className="mb-4 text-sm text-text-secondary">
							{editor?.id
								? "Renaming does not affect the shell process."
								: "Give this shell a name. It won’t run until you start it."}
						</DialogDescription>
						<label className="flex flex-col gap-2 text-sm font-medium">
							Shell name
							<input
								className="w-full rounded-md border border-border-bright bg-surface-0 px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-accent"
								value={editor?.name ?? ""}
								maxLength={MAX_TASK_SHELL_NAME_LENGTH}
								placeholder="e.g. Database logs"
								onChange={(event) => {
									const name = event.target.value;
									setEditor((value) => (value ? { ...value, name } : null));
									setEditorError(null);
								}}
							/>
						</label>
						{editorError ? (
							<p role="alert" className="mt-2 text-sm text-status-red">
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
		</div>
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
			<DropdownMenu.Trigger asChild>
				<Button size="sm" variant="ghost" iconRight={<ChevronDown size={12} />}>
					{kind === "run" ? "Run" : "Test"}
				</Button>
			</DropdownMenu.Trigger>
			<DropdownMenu.Portal>
				<DropdownMenu.Content
					align="end"
					sideOffset={4}
					className="z-20 max-h-64 min-w-36 max-w-72 overflow-y-auto rounded-md border border-border-bright bg-surface-2 p-1 text-[13px] shadow-lg"
				>
					{commands.map(({ id, label }) => (
						<DropdownMenu.Item
							key={id}
							className="cursor-pointer truncate rounded-sm px-2 py-1.5 outline-none focus:bg-surface-3"
							title={label}
							onSelect={() => {
								void workspace.runShortcut(id).catch((error: unknown) => notifyError(toErrorMessage(error)));
							}}
						>
							{label}
						</DropdownMenu.Item>
					))}
				</DropdownMenu.Content>
			</DropdownMenu.Portal>
		</DropdownMenu.Root>
	);
}

function NamedTerminal({
	tab,
	projectId,
	taskCreatedAt,
	onSummary,
	workspace,
	onRename,
}: {
	tab: TaskWorkspaceTab;
	projectId: string;
	taskCreatedAt: number;
	onSummary: TaskDetailAuxiliaryTerminalSurfaceProps["onSummary"];
	workspace: TaskDetailTerminalProps["workspace"];
	onRename: (trigger: HTMLElement) => void;
}): React.ReactElement {
	const { summary } = tab;
	const isRunning = summary?.pid != null;
	const instanceId = summary?.sessionInstanceId;
	const key = taskWorkspaceTabKey(tab.kind, tab.id);
	const optionsTrigger = useRef<HTMLButtonElement>(null);
	const lastRunTime =
		tab.kind === "command" && !isRunning && instanceId && summary && Number.isFinite(summary.updatedAt)
			? new Date(summary.updatedAt)
			: null;
	const canEdit = tab.kind === "shell" && !tab.orphaned;

	return (
		<>
			<div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-1.5">
				<div className="mr-auto min-w-0 text-xs">
					<span role="status" className={isRunning ? "text-status-green" : "text-text-secondary"}>
						{getTabStatus(tab)}
					</span>
					{lastRunTime && summary ? (
						<p className="mt-0.5 text-text-secondary">
							Last run: {summary.exitCode === null ? "exit code unknown" : `exit ${summary.exitCode}`} ·{" "}
							<time dateTime={lastRunTime.toISOString()}>{exitTimeFormat.format(lastRunTime)}</time>. Does not
							reflect later edits.
						</p>
					) : null}
				</div>
				{tab.kind === "command" && isRunning && instanceId ? (
					<TaskWorkspacePreviewAction
						key={JSON.stringify([projectId, tab.terminalId, instanceId])}
						projectId={projectId}
						terminalId={tab.terminalId}
						sessionInstanceId={instanceId}
					/>
				) : null}
				<div className="flex shrink-0 items-center gap-1">
					{isRunning || tab.pending === "stopping" ? (
						<Button
							size="sm"
							icon={<Square size={13} />}
							disabled={Boolean(tab.pending) || !instanceId}
							onClick={() => instanceId && workspace.stopTab(key, instanceId)}
						>
							Stop
						</Button>
					) : (
						<Button
							variant="primary"
							size="sm"
							icon={<Play size={13} />}
							disabled={Boolean(tab.pending)}
							onClick={() => workspace.startTab(key)}
						>
							Start
						</Button>
					)}
					{canEdit ? (
						<DropdownMenu.Root>
							<DropdownMenu.Trigger asChild>
								<Button
									ref={optionsTrigger}
									variant="ghost"
									size="sm"
									icon={<MoreHorizontal size={15} />}
									aria-label="Shell tab options"
								/>
							</DropdownMenu.Trigger>
							<DropdownMenu.Portal>
								<DropdownMenu.Content
									align="end"
									sideOffset={4}
									className="z-20 min-w-36 rounded-md border border-border-bright bg-surface-2 p-1 text-[13px] shadow-lg"
								>
									<DropdownMenu.Item
										className="cursor-pointer rounded-sm px-2 py-1.5 outline-none focus:bg-surface-3"
										onSelect={() => optionsTrigger.current && onRename(optionsTrigger.current)}
									>
										Rename tab
									</DropdownMenu.Item>
									<DropdownMenu.Item
										className="cursor-pointer rounded-sm px-2 py-1.5 outline-none focus:bg-surface-3 data-disabled:cursor-default data-disabled:text-text-secondary"
										disabled={isRunning || Boolean(tab.pending)}
										onSelect={() => workspace.removeShell(tab.id)}
									>
										Remove tab
									</DropdownMenu.Item>
								</DropdownMenu.Content>
							</DropdownMenu.Portal>
						</DropdownMenu.Root>
					) : null}
				</div>
			</div>
			{tab.error ? (
				<p role="alert" className="shrink-0 border-b border-border px-3 py-2 text-xs text-status-red">
					{tab.error}
				</p>
			) : null}
			{summary?.sessionInstanceId ? (
				<ShellTerminalPanel
					key={tab.terminalId}
					taskId={tab.terminalId}
					projectId={projectId}
					taskCreatedAt={taskCreatedAt}
					summary={summary}
					onSummary={onSummary}
					panelBackgroundColor="var(--color-surface-1)"
					terminalBackgroundColor={TERMINAL_THEME_COLORS.surfaceRaised}
				/>
			) : (
				<p className="px-3 py-4 text-sm text-text-secondary">
					{tab.kind === "shell"
						? "Start this shell to open a prompt."
						: "Start this saved command to see its output."}
				</p>
			)}
		</>
	);
}
