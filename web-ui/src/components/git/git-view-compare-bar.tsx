import * as RadixCheckbox from "@radix-ui/react-checkbox";
import { ArrowRight, Check, CornerDownLeft } from "lucide-react";
import { type ReactNode, useState } from "react";

import { topBarControlFillClass } from "@/components/app/top-bar-control-styles";
import { BranchPillTrigger, BranchSelectorPopover } from "@/components/git/panels/branch-selector-popover";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import type { RuntimeGitRef } from "@/runtime/types";

const COMPARE_REF_PILL_CLASS = `${topBarControlFillClass} h-6! max-w-[min(32vw,18rem)] gap-[5px]! rounded-md! border-border! px-2! font-medium text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus`;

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
	const [sourcePopoverOpen, setSourcePopoverOpen] = useState(false);
	const [targetPopoverOpen, setTargetPopoverOpen] = useState(false);

	return (
		<div
			className={cn(
				"flex min-h-10 min-w-0 flex-wrap items-center gap-x-2 gap-y-1",
				!leadingControls && !trailingControls && "shrink-0 border-b border-border bg-chrome px-3 py-1",
			)}
		>
			{leadingControls}
			{isBrowsing && <span className="text-[11px] font-medium text-status-purple">Browsing</span>}

			<BranchSelectorPopover
				groupBranchesByFolder={groupBranchesByFolder}
				isOpen={sourcePopoverOpen}
				onOpenChange={setSourcePopoverOpen}
				branches={branches}
				currentBranch={sourceRef}
				worktreeBranches={worktreeBranches}
				pinnedBranches={pinnedBranches}
				onTogglePinBranch={onTogglePinBranch}
				disableContextMenu
				onSelectBranchView={(ref) => {
					onSourceRefChange(ref);
					setSourcePopoverOpen(false);
				}}
				trigger={<BranchPillTrigger label={sourceRef ?? "select branch"} className={COMPARE_REF_PILL_CLASS} />}
			/>

			<ArrowRight size={12} className="text-text-tertiary shrink-0" />

			<BranchSelectorPopover
				groupBranchesByFolder={groupBranchesByFolder}
				isOpen={targetPopoverOpen}
				onOpenChange={setTargetPopoverOpen}
				branches={branches}
				currentBranch={targetRef}
				worktreeBranches={worktreeBranches}
				pinnedBranches={pinnedBranches}
				onTogglePinBranch={onTogglePinBranch}
				disableContextMenu
				onSelectBranchView={(ref) => {
					onTargetRefChange(ref);
					setTargetPopoverOpen(false);
				}}
				trigger={<BranchPillTrigger label={targetRef ?? "select branch"} className={COMPARE_REF_PILL_CLASS} />}
			/>

			{hasOverride && (
				<Tooltip content="Return to context">
					<button
						type="button"
						aria-label="Return to context"
						onClick={onResetToDefaults}
						className="flex items-center justify-center w-6 h-6 rounded-md border-0 cursor-pointer bg-transparent text-text-tertiary hover:text-text-secondary hover:bg-surface-2"
					>
						<CornerDownLeft size={13} />
					</button>
				</Tooltip>
			)}

			<div className="ml-auto flex flex-wrap items-center gap-x-2 gap-y-1">
				<label
					htmlFor="compare-three-dot-diff"
					className="flex items-center gap-1.5 text-[12px] text-text-secondary cursor-pointer select-none"
				>
					<RadixCheckbox.Root
						id="compare-three-dot-diff"
						checked={threeDotDiff}
						onCheckedChange={(checked) => onThreeDotDiffChange(checked === true)}
						className="flex h-3.5 w-3.5 shrink-0 translate-y-px cursor-pointer items-center justify-center rounded-sm border border-border bg-surface-2 data-[state=checked]:bg-accent data-[state=checked]:border-accent"
					>
						<RadixCheckbox.Indicator className="flex items-center justify-center">
							<Check size={10} className="block text-accent-foreground" />
						</RadixCheckbox.Indicator>
					</RadixCheckbox.Root>
					Only branch changes
				</label>

				<label
					htmlFor="compare-include-uncommitted"
					className="flex items-center gap-1.5 text-[12px] text-text-secondary cursor-pointer select-none"
				>
					<RadixCheckbox.Root
						id="compare-include-uncommitted"
						checked={includeUncommitted}
						onCheckedChange={(checked) => onIncludeUncommittedChange(checked === true)}
						className="flex h-3.5 w-3.5 shrink-0 translate-y-px cursor-pointer items-center justify-center rounded-sm border border-border bg-surface-2 data-[state=checked]:bg-accent data-[state=checked]:border-accent"
					>
						<RadixCheckbox.Indicator className="flex items-center justify-center">
							<Check size={10} className="block text-accent-foreground" />
						</RadixCheckbox.Indicator>
					</RadixCheckbox.Root>
					Include uncommitted work
				</label>
			</div>
			{trailingControls}
		</div>
	);
}
