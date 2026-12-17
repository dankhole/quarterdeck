import { useMemo } from "react";
import { DiffCodeNavigationMenu } from "@/components/git/panels/diff-code-navigation-menu";
import { ResultingFileDiff } from "@/components/git/panels/diff-resulting-file";
import { SplitDiff } from "@/components/git/panels/diff-split";
import { UnifiedDiff } from "@/components/git/panels/diff-unified";
import type { DiffCommentCallbacks, DiffLineComment, DiffViewMode } from "@/components/git/panels/diff-viewer-utils";
import { buildUnifiedDiffRows, parsePatchToRows, ReadOnlyUnifiedDiff } from "@/components/shared/diff-renderer";
import type { ReviewDocument } from "@/hooks/git/review-document";
import type { DiffCodeNavigationOptions } from "@/hooks/git/use-diff-code-navigation";
import type { CodeNavigationLocation } from "@/runtime/types";

export interface ReviewInteractions extends DiffCommentCallbacks {
	comments: Map<string, DiffLineComment>;
	readOnlyReview?: boolean;
	agentContextSource?: string;
	/** Focused presentation hints; they do not grant editing capabilities. */
	currentHunkRows?: ReadonlySet<string>;
	fullContext?: boolean;
	splitHunkActionInHeader?: boolean;
}

const readOnlyInteractions: ReviewInteractions = {
	comments: new Map(),
	readOnlyReview: true,
	onAddComment: () => {},
	onUpdateComment: () => {},
	onDeleteComment: () => {},
};

/** Owns patch versus full-content admission; a patch is never treated as a complete editable file. */
export function ReviewDocumentDiff({
	document,
	viewMode = "unified",
	interactions,
	codeNavigation,
}: {
	document: ReviewDocument;
	viewMode?: DiffViewMode;
	interactions?: ReviewInteractions;
	codeNavigation?: { options: DiffCodeNavigationOptions; onNavigate: (location: CodeNavigationLocation) => void };
}): React.ReactElement {
	const { content, path } = document;
	const patch = content.kind === "patch" ? content.patch : null;
	const oldText = content.kind === "text" ? content.oldText : null;
	const newText = content.kind === "text" && !interactions && viewMode !== "resulting" ? content.newText : null;
	const rows = useMemo(() => {
		if (patch !== null) return parsePatchToRows(patch);
		if (newText !== null) return buildUnifiedDiffRows(oldText, newText);
		return null;
	}, [patch, oldText, newText]);
	const interactiveDiff =
		content.kind === "text" && viewMode === "resulting" ? (
			<ResultingFileDiff
				isDeleted={document.newPath === null}
				key={document.key}
				path={path}
				oldText={content.oldText}
				newText={content.newText}
				{...(interactions ?? readOnlyInteractions)}
			/>
		) : content.kind === "text" && interactions ? (
			viewMode === "split" ? (
				<SplitDiff
					key={document.key}
					path={path}
					oldText={content.oldText}
					newText={content.newText}
					{...interactions}
					wholeFileChange={document.oldPath === null ? "added" : document.newPath === null ? "deleted" : undefined}
					hunkActionInHeader={interactions.splitHunkActionInHeader}
				/>
			) : (
				<UnifiedDiff
					key={document.key}
					path={path}
					oldText={content.oldText}
					newText={content.newText}
					{...interactions}
				/>
			)
		) : null;
	return (
		<div data-review-document={document.key} data-readonly="true">
			{document.oldPath && document.newPath && document.oldPath !== document.newPath ? (
				<div className="px-3 py-2 text-xs kb-meta-text">
					Renamed from <code className="kb-search-code font-mono text-text-primary">{document.oldPath}</code>
				</div>
			) : null}
			{content.kind === "binary" ? (
				<div className="p-3 text-xs kb-meta-text">Binary file</div>
			) : content.kind === "loading" ? (
				<div role="status" className="p-3 text-xs kb-meta-text">
					Loading diff…
				</div>
			) : content.kind === "unavailable" ? (
				<div role="status" className="p-3 text-xs kb-meta-text">
					{content.message ?? "No textual diff available."}
				</div>
			) : interactiveDiff ? (
				codeNavigation ? (
					<DiffCodeNavigationMenu
						document={document}
						options={codeNavigation.options}
						onNavigate={codeNavigation.onNavigate}
					>
						{interactiveDiff}
					</DiffCodeNavigationMenu>
				) : (
					interactiveDiff
				)
			) : rows?.length ? (
				<ReadOnlyUnifiedDiff key={document.key} path={path} rows={rows} />
			) : (
				<div className="p-3 text-xs kb-meta-text">No textual diff available.</div>
			)}
		</div>
	);
}
