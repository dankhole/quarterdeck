import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from "lucide-react";
import {
	REPOSITORY_PANEL_HEADER_CLASS,
	REPOSITORY_SMALL_ICON_BUTTON_CLASS,
} from "@/components/git/repository-toolbar-styles";
import { cn } from "@/components/ui/cn";
import { DiffLayoutSelector } from "./diff-layout-selector";
import type { DiffViewMode } from "./diff-viewer-utils";

export function FocusedReviewToolbar({
	leadingControls,
	path,
	fileIndex,
	fileCount,
	hunkIndex,
	hunkCount,
	hunkStatus,
	viewMode,
	onViewModeChange,
	onStepFile,
	onStepHunk,
}: {
	leadingControls?: React.ReactNode;
	path: string | null;
	fileIndex: number;
	fileCount: number;
	hunkIndex: number;
	hunkCount: number | null;
	hunkStatus?: string;
	viewMode: DiffViewMode;
	onViewModeChange?: (mode: DiffViewMode) => void;
	onStepFile: (direction: -1 | 1) => void;
	onStepHunk: (direction: -1 | 1) => void;
}): React.ReactElement {
	return (
		<header className={cn(REPOSITORY_PANEL_HEADER_CLASS, "flex-wrap py-1")}>
			{leadingControls}
			<span
				className="min-w-0 flex-[1_1_8rem] truncate font-mono text-xs text-text-secondary"
				title={path ?? undefined}
			>
				{path ?? "No file selected"}
			</span>
			<nav
				aria-label="Review navigation"
				className="ml-auto flex flex-wrap items-center justify-end gap-2 font-mono text-[11.5px] text-text-secondary"
			>
				<div className="flex items-center gap-1">
					<span className="whitespace-nowrap">
						File {fileIndex + 1} of {fileCount}
					</span>
					<button
						type="button"
						className={REPOSITORY_SMALL_ICON_BUTTON_CLASS}
						aria-label="Previous file"
						aria-keyshortcuts="Alt+ArrowLeft"
						title="Previous file (Alt+Left)"
						disabled={fileIndex <= 0}
						onClick={() => onStepFile(-1)}
					>
						<ChevronLeft size={14} aria-hidden />
					</button>
					<button
						type="button"
						className={REPOSITORY_SMALL_ICON_BUTTON_CLASS}
						aria-label="Next file"
						aria-keyshortcuts="Alt+ArrowRight"
						title="Next file (Alt+Right)"
						disabled={fileIndex < 0 || fileIndex >= fileCount - 1}
						onClick={() => onStepFile(1)}
					>
						<ChevronRight size={14} aria-hidden />
					</button>
				</div>
				<div className="flex items-center gap-1 border-l border-border pl-2.5">
					<span className="whitespace-nowrap" aria-live="polite">
						{hunkCount === null
							? (hunkStatus ?? "Differences pending")
							: `Change ${hunkIndex + 1} of ${hunkCount}`}
					</span>
					<button
						type="button"
						className={REPOSITORY_SMALL_ICON_BUTTON_CLASS}
						aria-label="Previous difference"
						aria-keyshortcuts="Alt+ArrowUp"
						title="Previous difference (Alt+Up)"
						disabled={hunkIndex <= 0}
						onClick={() => onStepHunk(-1)}
					>
						<ChevronUp size={14} aria-hidden />
					</button>
					<button
						type="button"
						className={REPOSITORY_SMALL_ICON_BUTTON_CLASS}
						aria-label="Next difference"
						aria-keyshortcuts="Alt+ArrowDown"
						title="Next difference (Alt+Down)"
						disabled={hunkIndex < 0 || hunkCount === null || hunkIndex >= hunkCount - 1}
						onClick={() => onStepHunk(1)}
					>
						<ChevronDown size={14} aria-hidden />
					</button>
				</div>
			</nav>
			{onViewModeChange ? <DiffLayoutSelector viewMode={viewMode} onViewModeChange={onViewModeChange} /> : null}
		</header>
	);
}
