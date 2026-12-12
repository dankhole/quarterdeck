import type { UnifiedDiffRow } from "./diff-parser";

export const DIFF_CODE_ROW_CLASS = "grid-cols-[36px_16px_minmax(0,1fr)]! gap-0! py-0! leading-[1.7]!";

/** A visible sign for each change, without adding a second gutter control. */
export function DiffChangeMarker({ variant }: { variant: UnifiedDiffRow["variant"] }): React.ReactElement {
	if (variant === "context") return <span aria-hidden="true" />;
	const added = variant === "added";
	return (
		<span
			role="img"
			aria-label={added ? "Added" : "Removed"}
			className={
				added
					? "kb-diff-addition-text select-none pl-1 before:content-['+']"
					: "kb-git-removal-text select-none pl-1 before:content-['−']"
			}
		/>
	);
}
