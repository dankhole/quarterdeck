import { GitBranch } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { TruncateTooltip } from "@/components/ui/tooltip";

export function GitBranchStatusControl({
	branchLabel,
	changedFiles,
	additions,
	deletions,
	onToggleGitHistory,
	isGitHistoryOpen,
	showChangeSummary = true,
}: {
	branchLabel: string;
	changedFiles: number;
	additions: number;
	deletions: number;
	onToggleGitHistory?: () => void;
	isGitHistoryOpen?: boolean;
	/** False when the surrounding toolbar shows the change count separately (Git view). */
	showChangeSummary?: boolean;
}): React.ReactElement {
	if (onToggleGitHistory) {
		return (
			<div className="flex items-center min-w-0 overflow-hidden">
				<Button
					variant={isGitHistoryOpen ? "primary" : "default"}
					size="sm"
					icon={<GitBranch size={12} />}
					onClick={onToggleGitHistory}
					className={cn(
						"font-mono shrink min-w-0 max-w-full overflow-hidden [&>svg]:shrink-0",
						isGitHistoryOpen && "ring-1 ring-accent",
					)}
				>
					<TruncateTooltip content={branchLabel} side="bottom">
						<span className="truncate w-full text-left">{branchLabel}</span>
					</TruncateTooltip>
				</Button>
				{showChangeSummary && (
					<ChangeSummary
						className="font-mono text-xs text-text-secondary ml-1.5 shrink-0 whitespace-nowrap"
						changedFiles={changedFiles}
						additions={additions}
						deletions={deletions}
					/>
				)}
			</div>
		);
	}

	return (
		<span className="font-mono text-xs text-text-secondary mr-1 whitespace-nowrap">
			<GitBranch size={12} className="inline-block mr-1" style={{ verticalAlign: -1 }} />
			<span className="text-text-primary">{branchLabel}</span>
			<ChangeSummary className="ml-1.5" changedFiles={changedFiles} additions={additions} deletions={deletions} />
		</span>
	);
}

/** "(2 files +10 -3)", omitting zero line counts; nothing at all when no files changed. */
function ChangeSummary({
	className,
	changedFiles,
	additions,
	deletions,
}: {
	className: string;
	changedFiles: number;
	additions: number;
	deletions: number;
}): React.ReactElement | null {
	if (changedFiles === 0) return null;
	return (
		<span className={className}>
			({changedFiles} {changedFiles === 1 ? "file" : "files"}
			{additions > 0 && <span className="text-readable-status-green"> +{additions}</span>}
			{deletions > 0 && <span className="text-readable-status-red"> −{deletions}</span>})
		</span>
	);
}

/** The Git view toolbar's change count, "3 files +84 −12"; nothing when no files changed. */
export function GitChangeCount({
	changedFiles,
	additions,
	deletions,
}: {
	changedFiles: number;
	additions: number;
	deletions: number;
}): React.ReactElement | null {
	if (changedFiles === 0) return null;
	return (
		<span className="font-mono text-xs text-text-secondary whitespace-nowrap">
			{changedFiles} {changedFiles === 1 ? "file" : "files"}
			{additions > 0 && <span className="text-readable-status-green"> +{additions}</span>}
			{deletions > 0 && <span className="text-readable-status-red"> −{deletions}</span>}
		</span>
	);
}
