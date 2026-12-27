import { ChevronDown } from "lucide-react";
import type { DiffViewMode } from "./diff-viewer-utils";

const LAYOUT_LABELS: Record<DiffViewMode, string> = {
	unified: "Unified",
	split: "Split",
	resulting: "Resulting file",
};

/** Layout is presentation only; selecting it never changes the comparison. */
export function DiffLayoutSelector({
	viewMode,
	onViewModeChange,
	labelClassName,
}: {
	viewMode: DiffViewMode;
	onViewModeChange: (mode: DiffViewMode) => void;
	labelClassName?: string;
}): React.ReactElement {
	return (
		<label className="inline-flex shrink-0 items-center gap-2 text-xs text-muted-label">
			<span className={labelClassName}>View</span>
			<span className="kb-toolbar-picker relative inline-flex h-7 items-center rounded-md border border-border-bright bg-surface-2 pr-[27px] pl-2 text-[13px] text-text-primary focus-within:outline-2 focus-within:outline-border-focus">
				<span aria-hidden="true">{LAYOUT_LABELS[viewMode]}</span>
				<ChevronDown size={13} className="pointer-events-none absolute right-2 text-text-tertiary" aria-hidden />
				<select
					aria-label="Diff layout"
					className="absolute inset-0 size-full cursor-pointer opacity-0"
					value={viewMode}
					onChange={(event) => {
						const mode = event.target.value;
						if (mode === "unified" || mode === "split" || mode === "resulting") onViewModeChange(mode);
					}}
				>
					<option value="unified">Unified</option>
					<option value="split">Split</option>
					<option value="resulting">Resulting file</option>
				</select>
			</span>
		</label>
	);
}
