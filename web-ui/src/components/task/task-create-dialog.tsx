import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as RadixSwitch from "@radix-ui/react-switch";
import {
	AlertTriangle,
	ArrowBigUp,
	ChevronDown,
	Command,
	CornerDownLeft,
	GitBranch,
	List,
	PencilLine,
	Play,
	Sparkles,
} from "lucide-react";
import type { Dispatch, ReactElement, SetStateAction } from "react";
import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";

import type { BranchSelectOption } from "@/components/git/branch-select-dropdown";
import { BranchSelectDropdown } from "@/components/git/branch-select-dropdown";
import { TaskAgentSelector } from "@/components/task/task-agent-selector";
import { TaskClaudeOptions } from "@/components/task/task-claude-options";
import { TaskCodexOptions } from "@/components/task/task-codex-options";
import { ButtonShortcut, DIALOG_STYLE } from "@/components/task/task-create-dialog-utils";
import { TaskCreateMultiList } from "@/components/task/task-create-multi-list";
import {
	TaskCreateProjectPicker,
	type TaskCreateProjectPickerProps,
} from "@/components/task/task-create-project-picker";
import { TaskPiOptions } from "@/components/task/task-pi-options";
import { TaskPromptComposer } from "@/components/task/task-prompt-composer";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { DIALOG_FIELD_LABEL_CLASS, DIALOG_SELECT_BUTTON_CLASS } from "@/components/ui/dialog-form-styles";
import { Kbd } from "@/components/ui/kbd";
import { Spinner } from "@/components/ui/spinner";
import { useTaskCreateDialog } from "@/hooks/board/use-task-create-dialog";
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

const CLASSIC_GROUP = "min-w-0 shrink-0 space-y-2 rounded-[10px] border border-border bg-dialog-section px-3.5 py-3";
const FIELD_LABEL = cn(DIALOG_FIELD_LABEL_CLASS, "mb-1 font-medium");
const SWITCH_CLASS =
	"relative h-[18px] w-8 shrink-0 cursor-pointer rounded-full bg-surface-4 data-[state=checked]:bg-action-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus disabled:cursor-default";
const SWITCH_THUMB =
	"block size-3.5 translate-x-0.5 rounded-full bg-text-secondary transition-transform data-[state=checked]:translate-x-4 data-[state=checked]:bg-accent-foreground";

const COMPOSER_KEY_CLASS = "h-[17px] min-w-0 border-border-bright px-[5px]";
const DESTINATION_MESSAGE_CLASS =
	"flex min-w-0 shrink-0 items-center gap-2 px-3 py-1 text-xs wrap-anywhere sm:px-[18px]";

type SingleTaskCreateAction = (options?: { keepDialogOpen?: boolean }) => string | null | Promise<string | null>;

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
	onCreate,
	onCreateAndStart,
	onCreateMultiple,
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
	onCreate: SingleTaskCreateAction;
	onCreateAndStart?: SingleTaskCreateAction;
	onCreateMultiple: (prompts: string[], options?: { keepDialogOpen?: boolean }) => string[] | Promise<string[]>;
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
	const groupClass = classic ? CLASSIC_GROUP : "kb-task-options grid min-w-0 shrink-0 gap-x-2 gap-y-3";
	const headingClass = classic
		? "kb-meta-text text-[11.5px] font-medium uppercase tracking-[0.04em]"
		: "col-span-full text-sm font-semibold text-text-primary";
	const canSubmit = !submissionDisabled && !submitting && !((useWorktree || requireExplicitBaseRef) && !branchRef);
	const useWorktreeId = useId();
	const baseRefId = useId();
	const agentHeadingId = useId();
	const workspaceHeadingId = useId();
	const createFeatureBranchId = useId();
	const createMoreId = useId();
	const openerRef = useRef<HTMLElement | null>(null);
	const submittingRef = useRef(submitting);
	useLayoutEffect(() => {
		submittingRef.current = submitting;
	}, [submitting]);
	const handleComposerImagesChange = useCallback(
		(nextImages: TaskImage[]) => {
			// Attachment reads may finish after submission has begun.
			if (!submittingRef.current) onImagesChange(nextImages);
		},
		[onImagesChange],
	);
	const [dropdownPortalContainer, setDropdownPortalContainer] = useState<HTMLDivElement | null>(null);
	const {
		mode,
		createMore,
		setCreateMore,
		composerResetKey,
		taskPrompts,
		setTaskPrompts,
		detectedItems,
		validTaskCount,
		dialogTitle,
		taskCountLabel,
		primaryStartAction,
		primaryStartLabel,
		primaryStartIncludesShift,
		secondaryStartAction,
		secondaryStartLabel,
		secondaryStartIncludesShift,
		handleSplitIntoTasks,
		handleBackToSingle,
		handleCreateSingle,
		handleRunSingleStartAction,
		handleCreateAll,
	} = useTaskCreateDialog({
		open,
		prompt,
		onPromptChange,
		onImagesChange,
		onCreate,
		onCreateAndStart,
		onCreateMultiple,
		onCreateStartAndOpen,
		canSubmit,
	});
	const canCreateSingle = canSubmit && !!prompt.trim();
	const canCreateAll = canSubmit && validTaskCount > 0;
	const pendingLabel = mode === "single" ? "Creating task…" : "Creating tasks…";
	const projectStatus = projectPicker?.status ?? (submitting ? pendingLabel : null);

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
			contentClassName="resize overflow-hidden rounded-xl"
			contentStyle={DIALOG_STYLE}
		>
			<fieldset disabled={submitting} className="contents">
				<div className="flex min-h-0 min-w-0 flex-auto flex-col">
					<DialogHeader
						title={dialogTitle}
						icon={<PencilLine size={14} />}
						variant={classic ? "divided" : "plain"}
						className={classic ? undefined : "px-3 pt-4 sm:px-[18px]"}
					>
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
							"flex flex-col px-3 sm:px-[18px]",
							classic ? "gap-3 pt-4 pb-1.5" : "@container/task-create gap-6 pt-2 pb-6",
						)}
					>
						{mode === "single" ? (
							<div className="flex flex-auto flex-col min-[1000px]:basis-[290px]">
								<TaskPromptComposer
									key={composerResetKey}
									value={prompt}
									onValueChange={onPromptChange}
									images={images}
									onImagesChange={handleComposerImagesChange}
									disabled={submitting}
									enabled={!submitting}
									onSubmit={handleCreateSingle}
									onSubmitAndStart={() => handleRunSingleStartAction("start")}
									placeholder="Describe the task..."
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
												{" · paste a list to create several tasks"}
											</p>
											{detectedItems.length >= 2 ? (
												<Button
													variant="ghost"
													size="sm"
													icon={<List size={14} />}
													onClick={handleSplitIntoTasks}
												>
													Split into {detectedItems.length} tasks
												</Button>
											) : null}
										</div>
									}
								/>
							</div>
						) : (
							<TaskCreateMultiList
								taskPrompts={taskPrompts}
								onTaskPromptsChange={setTaskPrompts}
								onBackToSingle={handleBackToSingle}
								onCreateAll={handleCreateAll}
							/>
						)}

						<section
							aria-labelledby={agentHeadingId}
							className={cn(groupClass, !classic && "@[640px]/task-create:grid-cols-[1fr_3fr]")}
						>
							<h3 id={agentHeadingId} className={headingClass}>
								Agent
							</h3>
							<div>
								<span className={FIELD_LABEL}>Harness</span>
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
						</section>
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
							{folderOnly ? (
								<p className="kb-meta-text text-xs">
									Folder project: tasks run directly in this folder without Git or isolated worktrees.
								</p>
							) : (
								<>
									<div>
										<label htmlFor={baseRefId} className={FIELD_LABEL}>
											Base ref
										</label>
										<BranchSelectDropdown
											id={baseRefId}
											options={branchOptions}
											groupBranchesByFolder={groupBranchesByFolder}
											selectedValue={branchRef}
											onSelect={onBranchRefChange}
											disabled={!useWorktree && !requireExplicitBaseRef}
											fill
											size="sm"
											buttonClassName={cn(DIALOG_SELECT_BUTTON_CLASS, "font-medium")}
											iconSize={12}
											emptyText={branchOptions.length ? "Choose a base ref" : "No branches detected"}
											defaultValue={defaultBaseRef || null}
											onSetDefault={onSetDefaultBaseRef}
											portalContainer={dropdownPortalContainer}
										/>
									</div>
									<div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2 pt-0.5">
										<label
											htmlFor={useWorktreeId}
											className="flex cursor-pointer items-center gap-2.5 text-[13.5px] text-text-primary select-none"
										>
											<RadixSwitch.Root
												id={useWorktreeId}
												checked={useWorktree}
												onCheckedChange={onUseWorktreeChange}
												className={SWITCH_CLASS}
											>
												<RadixSwitch.Thumb className={SWITCH_THUMB} />
											</RadixSwitch.Root>
											Use isolated worktree
										</label>
										<label
											htmlFor={createFeatureBranchId}
											className={cn(
												"flex items-center gap-2.5 text-[13.5px] text-text-primary select-none",
												useWorktree ? "cursor-pointer" : "cursor-default opacity-40",
											)}
										>
											<RadixSwitch.Root
												id={createFeatureBranchId}
												checked={createFeatureBranch}
												onCheckedChange={onCreateFeatureBranchChange}
												disabled={!useWorktree}
												className={SWITCH_CLASS}
											>
												<RadixSwitch.Thumb className={SWITCH_THUMB} />
											</RadixSwitch.Root>
											Create feature branch
										</label>
										{useWorktree && createFeatureBranch ? (
											<div className="flex w-[252px] max-w-full items-center gap-1.5">
												<label className="flex h-[22px] min-w-0 flex-1 items-center gap-1.5 rounded-md border border-border bg-field px-2 text-text-secondary focus-within:border-border-focus focus-within:ring-1 focus-within:ring-border-focus">
													<GitBranch size={12} aria-hidden className="shrink-0" />
													<span className="sr-only">Feature branch name</span>
													<input
														name="feature-branch-name"
														type="text"
														value={branchName}
														onChange={(e) => onBranchNameEdit(e.currentTarget.value)}
														placeholder="quarterdeck/branch-name"
														title={branchName || undefined}
														className="h-full min-w-0 flex-1 bg-transparent font-mono text-xs kb-meta-text kb-meta-placeholder focus:outline-none"
													/>
												</label>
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
													className="grid size-[25px] shrink-0 cursor-pointer place-items-center rounded-md border border-border-bright bg-field text-text-secondary hover:bg-surface-3 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus disabled:cursor-default disabled:opacity-40"
												>
													{isGeneratingBranchName ? <Spinner size={12} /> : <Sparkles size={12} />}
												</button>
											</div>
										) : null}
									</div>
								</>
							)}
							{!useWorktree && !folderOnly ? (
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
							) : null}
						</section>
					</DialogBody>
					{/* Portalled menu items aren't all native controls covered by the disabled fieldset. */}
					<div ref={setDropdownPortalContainer} inert={submitting} />
					<DialogFooter className={cn("px-3 sm:px-[18px]", !classic && "py-4")}>
						<label
							htmlFor={createMoreId}
							className="mr-auto flex items-center gap-2.5 text-[13.5px] text-text-primary cursor-pointer select-none max-[419px]:basis-full"
						>
							<RadixSwitch.Root
								id={createMoreId}
								checked={createMore}
								onCheckedChange={setCreateMore}
								className={SWITCH_CLASS}
							>
								<RadixSwitch.Thumb className={SWITCH_THUMB} />
							</RadixSwitch.Root>
							<span>Create more</span>
						</label>
						{mode === "single" ? (
							<>
								<Button size="dialog" onClick={handleCreateSingle} disabled={!canCreateSingle}>
									<span className="inline-flex items-center">
										Create
										<ButtonShortcut includeAlt />
									</span>
								</Button>
								{onCreateAndStart ? (
									<DropdownMenu.Root modal={false}>
										<div className="inline-flex items-center">
											<Button
												variant="primary"
												size="dialog"
												icon={<Play size={13} />}
												onClick={() => handleRunSingleStartAction(primaryStartAction)}
												disabled={!canCreateSingle}
												className={cn("h-[30px]", onCreateStartAndOpen && "rounded-r-none")}
											>
												<span className="inline-flex items-center">
													{primaryStartLabel}
													<ButtonShortcut includeShift={primaryStartIncludesShift} />
												</span>
											</Button>
											{onCreateStartAndOpen ? (
												<DropdownMenu.Trigger asChild>
													<Button
														variant="primary"
														size="dialog"
														disabled={!canCreateSingle}
														className="h-[30px] w-7 rounded-l-none border-l border-accent-foreground/40! px-0 text-accent-foreground"
														aria-label="More start options"
														title="More start options"
														icon={<ChevronDown size={14} strokeWidth={2.25} aria-hidden />}
													/>
												</DropdownMenu.Trigger>
											) : null}
										</div>
										<DropdownMenu.Portal container={dropdownPortalContainer}>
											<DropdownMenu.Content
												side="bottom"
												align="end"
												sideOffset={4}
												className="z-50 rounded-md border border-border-bright bg-surface-1 p-1 shadow-lg"
												onCloseAutoFocus={(event) => event.preventDefault()}
											>
												<DropdownMenu.Item
													disabled={!canCreateSingle}
													className="flex items-center justify-between gap-2 rounded-sm px-2 py-1 text-[12px] text-text-primary cursor-pointer outline-none data-[highlighted]:bg-surface-3 whitespace-nowrap"
													onSelect={() => handleRunSingleStartAction(secondaryStartAction)}
												>
													{secondaryStartLabel}
													<span
														className="inline-flex items-center gap-0.5 text-text-tertiary"
														aria-hidden
													>
														<Command size={10} />
														{secondaryStartIncludesShift ? <ArrowBigUp size={10} /> : null}
														<CornerDownLeft size={10} />
													</span>
												</DropdownMenu.Item>
											</DropdownMenu.Content>
										</DropdownMenu.Portal>
									</DropdownMenu.Root>
								) : null}
							</>
						) : (
							<>
								<Button size="dialog" onClick={handleCreateAll} disabled={!canCreateAll}>
									<span className="inline-flex items-center">
										Create {validTaskCount} {taskCountLabel}
										<ButtonShortcut />
									</span>
								</Button>
							</>
						)}
					</DialogFooter>
				</div>
			</fieldset>
		</Dialog>
	);
}
