import * as RadixCheckbox from "@radix-ui/react-checkbox";
import { ArrowRight, Check, CornerDownLeft } from "lucide-react";
import { type ReactNode, useId, useState } from "react";

import { topBarControlFillClass } from "@/components/app/top-bar-control-styles";
import { BranchPillTrigger, BranchSelectorPopover } from "@/components/git/panels/branch-selector-popover";
import { REPOSITORY_ICON_BUTTON_CLASS } from "@/components/git/repository-toolbar-styles";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { RuntimeGitRef } from "@/runtime/types";
import { useClassicStyle } from "@/theme/classic-style";

const COMPARE_REF_PILL_CLASS = `${topBarControlFillClass} h-6! min-w-16 max-w-max grow basis-36 gap-[5px]! rounded-md! border-border! px-2! font-medium text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus`;

export interface CompareBarProps {
	sourceRef: string | null;
	targetRef: string | null;
	isBrowsing: boolean;
	hasOverride: boolean;
	branches: RuntimeGitRef[] | null;
	worktreeBranches: Map<string, string>;
	includeUncommitted: boolean;
	threeDotDiff: boolean;
	onSourceRefChange: (ref: string) => void;
	onTargetRefChange: (ref: string) => void;
	onResetToDefaults: () => void;
	onIncludeUncommittedChange: (value: boolean) => void;
	onThreeDotDiffChange: (value: boolean) => void;
	pinnedBranches?: string[];
	groupBranchesByFolder?: boolean;
	onTogglePinBranch?: (branchName: string) => void;
	leadingControls?: ReactNode;
	trailingControls?: ReactNode;
}

function CompareOption({
	label,
	checked,
	onChange,
	classic,
}: {
	label: string;
	checked: boolean;
	onChange: (checked: boolean) => void;
	classic: boolean;
}): React.ReactElement {
	const id = useId();
	return (
		<label
			htmlFor={id}
			className={cn(
				"flex cursor-pointer select-none items-center gap-1.5 text-xs",
				classic ? "text-text-secondary" : "kb-meta-text min-h-6",
			)}
		>
			<RadixCheckbox.Root
				id={id}
				checked={checked}
				onCheckedChange={(value) => onChange(value === true)}
				className={cn(
					"flex size-3.5 shrink-0 translate-y-px cursor-pointer items-center justify-center rounded-sm border bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus",
					classic
						? "border-border data-[state=checked]:border-accent data-[state=checked]:bg-accent"
						: "border-file-row-icon data-[state=checked]:border-readable-action data-[state=checked]:bg-readable-action",
				)}
			>
				<RadixCheckbox.Indicator className="flex items-center justify-center">
					<Check size={10} aria-hidden className="block text-accent-foreground" />
				</RadixCheckbox.Indicator>
			</RadixCheckbox.Root>
			{label}
		</label>
	);
}

export function CompareBar({
	sourceRef,
	targetRef,
	isBrowsing,
	hasOverride,
	branches,
	worktreeBranches,
	includeUncommitted,
	threeDotDiff,
	onSourceRefChange,
	onTargetRefChange,
	onResetToDefaults,
	onIncludeUncommittedChange,
	onThreeDotDiffChange,
	pinnedBranches,
	groupBranchesByFolder = false,
	onTogglePinBranch,
	leadingControls,
	trailingControls,
}: CompareBarProps): React.ReactElement {
	const classic = useClassicStyle();
	const [sourcePopoverOpen, setSourcePopoverOpen] = useState(false);
	const [targetPopoverOpen, setTargetPopoverOpen] = useState(false);
	const sourceLabelId = useId();
	const targetLabelId = useId();
	const rangeDescriptionId = useId();
	const pickerProps = { branches, worktreeBranches, pinnedBranches, groupBranchesByFolder, onTogglePinBranch };
	const refClassName = cn(
		COMPARE_REF_PILL_CLASS,
		!classic && "[&>svg]:text-top-bar-icon! focus-visible:-outline-offset-2",
	);
	const sourcePicker = (
		<BranchSelectorPopover
			{...pickerProps}
			currentBranch={sourceRef}
			isOpen={sourcePopoverOpen}
			onOpenChange={setSourcePopoverOpen}
			disableContextMenu
			onSelectBranchView={(ref) => {
				onSourceRefChange(ref);
				setSourcePopoverOpen(false);
			}}
			trigger={
				<BranchPillTrigger
					aria-labelledby={sourceLabelId}
					label={sourceRef ?? "select branch"}
					className={cn(refClassName, !classic && !includeUncommitted && "h-7! text-[13px] font-semibold")}
				/>
			}
		/>
	);
	const targetPicker = (
		<BranchSelectorPopover
			{...pickerProps}
			currentBranch={targetRef}
			isOpen={targetPopoverOpen}
			onOpenChange={setTargetPopoverOpen}
			disableContextMenu
			onSelectBranchView={(ref) => {
				onTargetRefChange(ref);
				setTargetPopoverOpen(false);
			}}
			trigger={
				<BranchPillTrigger
					aria-labelledby={targetLabelId}
					label={targetRef ?? "select branch"}
					className={cn(refClassName, !classic && "h-7! text-[13px] font-semibold")}
				/>
			}
		/>
	);
	const browsing = isBrowsing && (
		<span className={classic ? "text-[11px] font-medium text-status-purple" : "kb-meta-text text-xs"}>Browsing</span>
	);
	const end = includeUncommitted ? "the working copy" : (sourceRef ?? "the source branch");
	const start = threeDotDiff
		? `the merge base of ${targetRef ?? "the target branch"} and ${includeUncommitted ? "HEAD" : end}`
		: (targetRef ?? "the target branch");

	return (
		<div
			role="group"
			aria-label="Comparison controls"
			aria-describedby={rangeDescriptionId}
			className={cn(
				"flex min-h-10 min-w-0 flex-wrap items-center gap-x-2 gap-y-1",
				!leadingControls && !trailingControls && "shrink-0 border-b border-border bg-chrome px-3 py-1",
				!classic && "gap-x-3 py-1",
			)}
		>
			{leadingControls}
			<span id={targetLabelId} className="sr-only">{`Select target branch: ${targetRef ?? "none selected"}`}</span>
			<span id={sourceLabelId} className="sr-only">{`Select source branch: ${sourceRef ?? "none selected"}`}</span>
			<span id={rangeDescriptionId} className="sr-only">{`Changes from ${start} to ${end}.`}</span>
			{classic ? (
				<>
					{browsing}
					{sourcePicker}
					<ArrowRight size={12} aria-hidden className="shrink-0 text-text-tertiary" />
					{targetPicker}
				</>
			) : (
				<div className="flex min-w-0 max-w-max grow basis-80 items-center gap-2">
					{threeDotDiff && <span className="kb-meta-text shrink-0 text-xs">Merge base with</span>}
					{targetPicker}
					<ArrowRight size={16} aria-hidden className="shrink-0 text-top-bar-icon" />
					{includeUncommitted ? (
						<span className="shrink-0 whitespace-nowrap text-[13px] font-semibold text-text-primary">
							Working copy
						</span>
					) : (
						sourcePicker
					)}
				</div>
			)}
			{!classic && !includeUncommitted && browsing}
			{hasOverride && (
				<Tooltip content="Return to context">
					<button
						type="button"
						aria-label="Return to context"
						onClick={onResetToDefaults}
						className={
							classic
								? "flex size-6 cursor-pointer items-center justify-center rounded-md border-0 bg-transparent text-text-tertiary hover:bg-surface-2 hover:text-text-secondary focus-visible:outline-2 focus-visible:outline-border-focus"
								: cn(REPOSITORY_ICON_BUTTON_CLASS, "text-top-bar-icon")
						}
					>
						<CornerDownLeft size={classic ? 13 : 14} aria-hidden />
					</button>
				</Tooltip>
			)}

			<div
				className={cn(
					"ml-auto flex min-w-0 flex-wrap items-center justify-end gap-x-2 gap-y-1",
					!classic && includeUncommitted && "max-w-max grow basis-[36rem]",
				)}
			>
				{!classic && includeUncommitted && (
					<div className="flex min-w-0 max-w-max grow basis-52 items-center gap-1.5">
						<span className="kb-meta-text shrink-0 text-xs">Source branch</span>
						{sourcePicker}
						{browsing}
					</div>
				)}
				<CompareOption
					classic={classic}
					label="Only branch changes"
					checked={threeDotDiff}
					onChange={onThreeDotDiffChange}
				/>
				<CompareOption
					classic={classic}
					label="Include uncommitted work"
					checked={includeUncommitted}
					onChange={onIncludeUncommittedChange}
				/>
				{trailingControls}
			</div>
		</div>
	);
}
