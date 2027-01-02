import * as RadixSwitch from "@radix-ui/react-switch";
import { AlertTriangle, GitBranch, PencilLine, Play, Sparkles } from "lucide-react";
import type { Dispatch, ReactElement, SetStateAction } from "react";
import { useId, useRef, useState } from "react";

import type { BranchSelectOption } from "@/components/git/branch-select-dropdown";
import { BranchSelectDropdown } from "@/components/git/branch-select-dropdown";
import { TaskAgentSelector } from "@/components/task/task-agent-selector";
import { TaskClaudeOptions } from "@/components/task/task-claude-options";
import { TaskCodexOptions } from "@/components/task/task-codex-options";
import { ButtonShortcut, DIALOG_STYLE } from "@/components/task/task-create-dialog-utils";
import {
	TaskCreateProjectPicker,
	type TaskCreateProjectPickerProps,
} from "@/components/task/task-create-project-picker";
import { TaskPiOptions } from "@/components/task/task-pi-options";
import { TaskPromptComposer } from "@/components/task/task-prompt-composer";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { DIALOG_FIELD_LABEL_CLASS, DIALOG_SELECT_TRIGGER_CLASS } from "@/components/ui/dialog-form-styles";
import { FloatingLabel } from "@/components/ui/floating-field";
import { Kbd } from "@/components/ui/kbd";
import { Spinner } from "@/components/ui/spinner";
import { useTaskCreateDialog } from "@/hooks/board/use-task-create-dialog";
import { useRememberedTaskAgentId } from "@/hooks/settings/use-remembered-task-agent";
import type {
	RuntimeAgentDefinition,
	RuntimeAgentId,
	RuntimeClaudeOptions,
	RuntimeCodexOptions,
	RuntimePiOptions,
} from "@/runtime/types";
import { useClassicStyle } from "@/theme/classic-style";
import type { TaskImage } from "@/types";
import { isMacPlatform, pasteShortcutLabel } from "@/utils/platform";
import { getTaskAgentShortLabel } from "@/utils/task-agent-display";

const CLASSIC_GROUP = "min-w-0 shrink-0 space-y-2 rounded-[10px] border border-border bg-dialog-section px-3.5 py-3";
const CLASSIC_FIELD_LABEL = cn(DIALOG_FIELD_LABEL_CLASS, "mb-1");
const SWITCH_CLASS =
	"relative h-[18px] w-8 shrink-0 cursor-pointer rounded-full bg-surface-4 data-[state=checked]:bg-action-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus disabled:cursor-default";
const SWITCH_THUMB =
	"block size-3.5 translate-x-0.5 rounded-full bg-text-secondary transition-transform data-[state=checked]:translate-x-4 data-[state=checked]:bg-accent-foreground";

const COMPOSER_KEY_CLASS = "h-[17px] min-w-0 border-border-bright px-[5px]";
const DESTINATION_MESSAGE_CLASS = "flex min-w-0 shrink-0 items-center gap-2 px-4 py-1 text-xs wrap-anywhere";

type SingleTaskCreateAction = (options?: { keepDialogOpen?: boolean }) => string | null | Promise<string | null>;

function TaskSwitch({
	label,
	checked,
	onCheckedChange,
	disabled,
	className,
}: {
	label: string;
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	disabled?: boolean;
	className?: string;
}) {
	const id = useId();
	return (
		<label
			htmlFor={id}
			className={cn(
				"flex items-center gap-2.5 text-[13.5px] text-text-primary select-none",
				disabled ? "cursor-default opacity-40" : "cursor-pointer",
				className,
			)}
		>
			<RadixSwitch.Root
				id={id}
				checked={checked}
				onCheckedChange={onCheckedChange}
				disabled={disabled}
				className={SWITCH_CLASS}
			>
				<RadixSwitch.Thumb className={SWITCH_THUMB} />
			</RadixSwitch.Root>
			<span>{label}</span>
		</label>
	);
}

export function TaskCreateDialog({
	open,
	onOpenChange,
	prompt,
	onPromptChange,
	images,
	onImagesChange,
	agentOptions,
	agentId,
	onAgentIdChange,
	codexOptions,
	piOptions,
	onCodexOptionsChange,
	onPiOptionsChange,
	claudeOptions,
	onClaudeOptionsChange,
	onCreateAndStart,
	onCreateStartAndOpen,
	useWorktree,
	folderOnly = false,
	onUseWorktreeChange,
	createFeatureBranch,
	onCreateFeatureBranchChange,
	branchName,
	onBranchNameEdit,
	onGenerateBranchName,
	isGeneratingBranchName,
	isLlmGenerationDisabled = false,
	projectId,
	projectPicker,
	submissionDisabled = false,
	submitting = false,
	currentBranch,
	branchRef,
	branchOptions,
	groupBranchesByFolder = false,
	onBranchRefChange,
	defaultBaseRef,
	onSetDefaultBaseRef,
	baseRefWarning,
	requireExplicitBaseRef = false,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	prompt: string;
	onPromptChange: (value: string) => void;
	images: TaskImage[];
	onImagesChange: Dispatch<SetStateAction<TaskImage[]>>;
	agentOptions: RuntimeAgentDefinition[];
	agentId: RuntimeAgentId;
	onAgentIdChange: (value: RuntimeAgentId) => void;
	codexOptions?: RuntimeCodexOptions;
	piOptions?: RuntimePiOptions;
	onCodexOptionsChange?: (value: RuntimeCodexOptions | undefined) => void;
	onPiOptionsChange?: (value: RuntimePiOptions | undefined) => void;
	claudeOptions?: RuntimeClaudeOptions;
	onClaudeOptionsChange?: (value: RuntimeClaudeOptions | undefined) => void;
	onCreateAndStart?: SingleTaskCreateAction;
	onCreateStartAndOpen?: SingleTaskCreateAction;
	useWorktree: boolean;
	folderOnly?: boolean;
	onUseWorktreeChange: (value: boolean) => void;
	createFeatureBranch: boolean;
	onCreateFeatureBranchChange: (value: boolean) => void;
	branchName: string;
	onBranchNameEdit: (value: string) => void;
	onGenerateBranchName: () => void;
	isGeneratingBranchName: boolean;
	isLlmGenerationDisabled?: boolean;
	projectId: string | null;
	projectPicker?: TaskCreateProjectPickerProps;
	submissionDisabled?: boolean;
	submitting?: boolean;
	currentBranch: string | null;
	branchRef: string;
	branchOptions: BranchSelectOption[];
	groupBranchesByFolder?: boolean;
	onBranchRefChange: (value: string) => void;
	defaultBaseRef?: string;
	onSetDefaultBaseRef?: (value: string | null) => void;
	baseRefWarning?: string;
	requireExplicitBaseRef?: boolean;
}): ReactElement {
	const classic = useClassicStyle();
	const savedAgentId = useRememberedTaskAgentId();
	const showingAlternative =
		savedAgentId &&
		savedAgentId !== agentId &&
		agentOptions.some((agent) => agent.id === savedAgentId && !agent.installed) &&
		agentOptions.some((agent) => agent.id === agentId && agent.installed);
	const pickerClass = classic ? undefined : "kb-floating-field kb-floating-picker relative min-w-0";
	const labelClass = classic ? CLASSIC_FIELD_LABEL : "kb-floating-label";
	const groupClass = classic ? CLASSIC_GROUP : "kb-task-options grid min-w-0 shrink-0 gap-x-2 gap-y-4";
	const headingClass = classic ? "kb-meta-text text-[11.5px] font-emphasis uppercase tracking-[0.04em]" : "sr-only";
	const [imageReadsPending, setImageReadsPending] = useState(false);
	const canStart =
		!!prompt.trim() &&
		!imageReadsPending &&
		!submissionDisabled &&
		!submitting &&
		!((useWorktree || requireExplicitBaseRef) && !branchRef);
	const baseRefId = useId();
	const agentHeadingId = useId();
	const workspaceHeadingId = useId();
	const branchNameId = useId();
	const openerRef = useRef<HTMLElement | null>(null);
	const [dropdownPortalContainer, setDropdownPortalContainer] = useState<HTMLDivElement | null>(null);
	const {
		createMore,
		setCreateMore,
		composerResetKey,
		primaryStartAction,
		primaryStartLabel,
		primaryStartIncludesShift,
		secondaryStartAction,
		secondaryStartLabel,
		secondaryStartIncludesShift,
		handleRunSingleStartAction,
	} = useTaskCreateDialog({
		open,
		onPromptChange,
		onImagesChange,
		onCreateAndStart,
		onCreateStartAndOpen,
		canSubmit: canStart,
	});
	const projectStatus = projectPicker?.status ?? (submitting ? "Creating task…" : null);
	const showBranchName = useWorktree && createFeatureBranch;
	const workspaceSwitches = (
		<>
			<TaskSwitch label="Use isolated worktree" checked={useWorktree} onCheckedChange={onUseWorktreeChange} />
			<TaskSwitch
				label="Create feature branch"
				checked={createFeatureBranch}
				onCheckedChange={onCreateFeatureBranchChange}
				disabled={!useWorktree}
			/>
		</>
	);

	return (
		<Dialog
			open={open}
			onOpenChange={(nextOpen) => {
				if (nextOpen || !submitting) onOpenChange(nextOpen);
			}}
			onOpenAutoFocus={() => {
				const active = document.activeElement;
				openerRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
			}}
			onCloseAutoFocus={(event) => {
				// Keyboard shortcuts have no Radix trigger. Restore the previous input
				// only if nothing else (such as a newly opened chat) has claimed focus.
				const opener = openerRef.current;
				openerRef.current = null;
				if (opener?.isConnected && document.activeElement === document.body) {
					event.preventDefault();
					opener.focus({ preventScroll: true });
				}
			}}
			contentClassName={cn("resize overflow-hidden rounded-xl", !classic && "kb-task-create-dialog")}
			contentStyle={DIALOG_STYLE}
		>
			<fieldset disabled={submitting} className="contents">
				<div className="flex min-h-0 min-w-0 flex-auto flex-col">
					<DialogHeader title="New task" icon={<PencilLine size={14} />} variant={classic ? "divided" : "plain"}>
						{projectPicker ? (
							<TaskCreateProjectPicker
								projects={projectPicker.projects}
								projectId={projectId}
								onSelect={projectPicker.onSelect}
								disabled={projectPicker.disabled || submitting}
								portalContainer={dropdownPortalContainer}
							/>
						) : null}
					</DialogHeader>
					{/* Keep the body container in the same layout slot while the destination loads. */}
					<div className="shrink-0 empty:hidden">
						{projectPicker?.error ? (
							<p role="alert" className={cn(DESTINATION_MESSAGE_CLASS, "text-readable-status-red")}>
								{projectPicker.error}
							</p>
						) : projectStatus ? (
							<p role="status" className={cn(DESTINATION_MESSAGE_CLASS, "kb-meta-text")}>
								{submitting ? <Spinner size={12} className="shrink-0" /> : null}
								{projectStatus}
							</p>
						) : null}
					</div>
					<DialogBody
						className={cn(
							"flex flex-col pb-1.5",
							classic ? "gap-3 px-3 pt-4 sm:px-[18px]" : "@container/task-create gap-3 pt-3",
						)}
					>
						<div className="flex flex-auto flex-col min-[1000px]:basis-[290px]">
							<TaskPromptComposer
								key={composerResetKey}
								value={prompt}
								onValueChange={onPromptChange}
								images={images}
								onImagesChange={onImagesChange}
								onImageReadsPendingChange={setImageReadsPending}
								disabled={submitting}
								enabled={open && !submitting}
								onSubmit={() => handleRunSingleStartAction("start")}
								placeholder="Describe the task..."
								floatingLabel={classic ? undefined : "Instructions"}
								autoFocus
								fillHeight
								projectId={projectId}
								toolbarContent={
									<div className="kb-meta-text flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
										<p className="m-0 min-w-0">
											<span className="whitespace-nowrap">
												<Kbd className={COMPOSER_KEY_CLASS}>@</Kbd> mention a file
											</span>
											{" · "}
											<span className="whitespace-nowrap">
												<Kbd className={COMPOSER_KEY_CLASS}>
													{isMacPlatform ? "⌘V" : pasteShortcutLabel}
												</Kbd>{" "}
												paste images
											</span>
										</p>
									</div>
								}
							/>
						</div>

						<section
							aria-labelledby={agentHeadingId}
							className={cn(groupClass, !classic && "@[640px]/task-create:grid-cols-[1fr_3fr]")}
						>
							<h3 id={agentHeadingId} className={headingClass}>
								Agent
							</h3>
							<div className={pickerClass}>
								<span className={labelClass}>Harness</span>
								<TaskAgentSelector
									agents={agentOptions}
									value={agentId}
									onValueChange={onAgentIdChange}
									portalContainer={dropdownPortalContainer}
								/>
							</div>
							{open && agentId === "codex" && onCodexOptionsChange ? (
								<TaskCodexOptions
									key={projectId}
									projectId={projectId}
									value={codexOptions}
									onValueChange={onCodexOptionsChange}
									portalContainer={dropdownPortalContainer}
								/>
							) : null}
							{open && agentId === "pi" && onPiOptionsChange ? (
								<TaskPiOptions
									key={projectId}
									projectId={projectId}
									value={piOptions}
									onValueChange={onPiOptionsChange}
									portalContainer={dropdownPortalContainer}
								/>
							) : null}
							{open && agentId === "claude" && onClaudeOptionsChange ? (
								<TaskClaudeOptions
									value={claudeOptions}
									onValueChange={onClaudeOptionsChange}
									portalContainer={dropdownPortalContainer}
								/>
							) : null}
							{showingAlternative ? (
								<p role="status" className="col-span-full m-0 text-sm text-readable-status-orange">
									{getTaskAgentShortLabel(savedAgentId)} is unavailable. This task will use{" "}
									{getTaskAgentShortLabel(agentId)}. Your saved choice hasn’t changed.
								</p>
							) : null}
						</section>
						{!folderOnly && (
							<section aria-labelledby={workspaceHeadingId} className={groupClass}>
								<h3 id={workspaceHeadingId} className={headingClass}>
									Workspace
								</h3>
								{baseRefWarning && (
									<p role="status" className="text-sm text-readable-status-orange">
										{baseRefWarning}
										{requireExplicitBaseRef ? " Choose a base ref to continue." : ""}
									</p>
								)}
								<div
									className={cn(
										classic ? "space-y-2" : "grid min-w-0 gap-x-2 gap-y-4",
										!classic && showBranchName && "@min-[560px]/task-create:grid-cols-2",
									)}
								>
									<div className={pickerClass}>
										<label htmlFor={baseRefId} className={labelClass}>
											Base ref
										</label>
										<BranchSelectDropdown
											id={baseRefId}
											options={branchOptions}
											groupBranchesByFolder={groupBranchesByFolder}
											selectedValue={branchRef}
											showSelectedIndicator={!classic}
											onSelect={onBranchRefChange}
											disabled={!useWorktree && !requireExplicitBaseRef}
											fill
											size="sm"
											buttonClassName={DIALOG_SELECT_TRIGGER_CLASS}
											iconSize={12}
											emptyText={branchOptions.length ? "Choose a base ref" : "No branches detected"}
											defaultValue={defaultBaseRef || null}
											onSetDefault={onSetDefaultBaseRef}
											portalContainer={dropdownPortalContainer}
										/>
									</div>
									<div
										className={
											classic ? "flex min-w-0 flex-wrap items-center gap-x-5 gap-y-4 pt-0.5" : "contents"
										}
									>
										{classic && workspaceSwitches}
										{showBranchName ? (
											<div
												className={cn(
													"max-w-full flex-1 shrink-0 basis-[252px]",
													!classic && "kb-floating-field [--label-inset:31px]",
												)}
											>
												{classic ? (
													<label className="sr-only" htmlFor={branchNameId}>
														Feature branch name
													</label>
												) : (
													<FloatingLabel htmlFor={branchNameId}>Feature branch name</FloatingLabel>
												)}
												<div className="flex min-w-0 items-center gap-1.5">
													<div
														className={cn(
															"relative flex min-w-0 flex-1 items-center text-text-secondary",
															classic &&
																"h-[30px] gap-1.5 rounded-md border border-border bg-field px-2 focus-within:border-border-focus focus-within:ring-1 focus-within:ring-border-focus",
														)}
													>
														<GitBranch
															size={12}
															aria-hidden
															className={classic ? "shrink-0" : "pointer-events-none absolute left-3.5"}
														/>
														<input
															id={branchNameId}
															name="feature-branch-name"
															type="text"
															value={branchName}
															onChange={(e) => onBranchNameEdit(e.currentTarget.value)}
															placeholder="quarterdeck/branch-name"
															title={branchName || undefined}
															className={cn(
																"font-mono text-xs",
																classic
																	? "h-full min-w-0 flex-1 bg-transparent text-text-primary kb-meta-placeholder focus:outline-none"
																	: "kb-floating-control",
															)}
														/>
													</div>
													<button
														type="button"
														onClick={onGenerateBranchName}
														disabled={!prompt.trim() || isGeneratingBranchName || isLlmGenerationDisabled}
														aria-label="Generate branch name from prompt"
														title={
															isLlmGenerationDisabled
																? "Install Codex or configure an LLM gateway to generate branch names"
																: "Generate branch name from prompt"
														}
														className="grid size-[30px] shrink-0 cursor-pointer place-items-center rounded-md border border-border-bright bg-field text-text-secondary enabled:hover:bg-surface-3 enabled:hover:text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus disabled:cursor-default disabled:opacity-40"
													>
														{isGeneratingBranchName ? <Spinner size={12} /> : <Sparkles size={12} />}
													</button>
												</div>
											</div>
										) : null}
									</div>
								</div>
								{!useWorktree && (
									<div className="mt-1.5 flex items-start gap-1.5 rounded-md bg-status-orange/10 border border-status-orange/20 px-2 py-1.5 text-[11px] text-status-orange leading-snug">
										<AlertTriangle size={12} className="mt-0.5 shrink-0" />
										<span>
											Without isolation, the task runs directly on{" "}
											<code className="rounded bg-status-orange/15 px-1 py-px font-mono text-[11px]">
												{currentBranch ?? "detached HEAD"}
											</code>{" "}
											in your main checkout. Running multiple tasks at once may cause file conflicts.
										</span>
									</div>
								)}
							</section>
						)}
					</DialogBody>
					{/* Portalled menu items aren't all native controls covered by the disabled fieldset. */}
					<div ref={setDropdownPortalContainer} inert={submitting} />
					<DialogFooter className={classic ? "px-3 sm:px-[18px]" : undefined}>
						<div
							className={cn(
								classic && !folderOnly
									? "contents"
									: "mr-auto flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2",
								folderOnly && "grow basis-[min(100%,360px)]",
							)}
						>
							{!classic && !folderOnly && workspaceSwitches}
							<TaskSwitch
								label="Create more"
								checked={createMore}
								onCheckedChange={setCreateMore}
								className={classic && !folderOnly ? "mr-auto max-[419px]:basis-full" : undefined}
							/>
							{folderOnly && (
								<p className="kb-meta-text min-w-0 grow basis-48 text-xs">
									Folder project: tasks run directly in this folder without Git or isolated worktrees.
								</p>
							)}
						</div>
						<div className={classic && !folderOnly ? "contents" : "flex max-w-full flex-wrap justify-end gap-2"}>
							{onCreateAndStart && onCreateStartAndOpen ? (
								<Button
									variant="ghost"
									size="dialog"
									disabled={!canStart}
									className={cn(classic && "h-[30px]")}
									onClick={() => handleRunSingleStartAction(secondaryStartAction)}
								>
									{secondaryStartLabel}
									<ButtonShortcut includeShift={secondaryStartIncludesShift} />
								</Button>
							) : null}
							{onCreateAndStart ? (
								<Button
									variant="primary"
									size="dialog"
									icon={<Play size={13} />}
									disabled={!canStart}
									className={cn(classic && "h-[30px]")}
									onClick={() => handleRunSingleStartAction(primaryStartAction)}
								>
									{primaryStartLabel}
									<ButtonShortcut includeShift={primaryStartIncludesShift} />
								</Button>
							) : null}
						</div>
					</DialogFooter>
				</div>
			</fieldset>
		</Dialog>
	);
}
