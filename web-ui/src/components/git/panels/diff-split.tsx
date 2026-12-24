import { memo, useMemo } from "react";
import { createSourceLineCache } from "@/components/editor/source-line-highlighting";
import { quarterdeckHighlightStyle } from "@/components/editor/source-presentation";
import { DeferredDiffRows } from "@/components/shared/deferred-diff-rows";
import { DIFF_CODE_ROW_CLASS, DiffChangeMarker } from "@/components/shared/diff-change-marker";
import { DiffContextRows } from "@/components/shared/diff-context-rows";
import {
	buildDiffDisplayGroups,
	CollapsedBlockControls,
	DiffRowText,
	type UnifiedDiffRow,
	useIncrementalExpand,
} from "@/components/shared/diff-renderer";
import { getDiffScrollLines } from "@/components/shared/diff-scroll-target";
import { DiffSymbolScope } from "@/components/shared/diff-symbol-highlighting";
import { useSourceLanguage } from "@/hooks/editor/use-source-language";
import { AgentDiffHunkAction } from "./agent-diff-hunk-action";

import {
	commentKey,
	createDiffAnchorLookup,
	type DiffCommentCallbacks,
	type DiffLineComment,
	DiffLineGutter,
	InlineComment,
	indexAnchoredComments,
} from "./diff-viewer-utils";

interface SplitDiffRowPair {
	key: string;
	left: UnifiedDiffRow | null;
	right: UnifiedDiffRow | null;
}

function pairRowsForSplit(rows: UnifiedDiffRow[]): SplitDiffRowPair[] {
	const pairs: SplitDiffRowPair[] = [];
	let index = 0;
	while (index < rows.length) {
		const row = rows[index];
		if (!row) {
			index += 1;
			continue;
		}

		if (row.variant === "removed") {
			// Collect contiguous removed block
			const removedStart = index;
			while (index < rows.length && rows[index]!.variant === "removed") {
				index += 1;
			}
			const removedBlock = rows.slice(removedStart, index);

			// Collect contiguous added block immediately following
			const addedStart = index;
			while (index < rows.length && rows[index]!.variant === "added") {
				index += 1;
			}
			const addedBlock = rows.slice(addedStart, index);

			// Pair positionally
			const pairCount = Math.max(removedBlock.length, addedBlock.length);
			for (let pi = 0; pi < pairCount; pi += 1) {
				const left = removedBlock[pi] ?? null;
				const right = addedBlock[pi] ?? null;
				const key =
					left && right
						? `pair-${left.key}-${right.key}`
						: left
							? `pair-left-${left.key}`
							: `pair-right-${right!.key}`;
				pairs.push({ key, left, right });
			}
			continue;
		}

		if (row.variant === "added") {
			pairs.push({
				key: `pair-right-${row.key}`,
				left: null,
				right: row,
			});
			index += 1;
			continue;
		}

		pairs.push({
			key: `pair-context-${row.key}`,
			left: row,
			right: row,
		});
		index += 1;
	}

	return pairs;
}

/** A header action must capture the same visible group as its in-diff counterpart. */
export function getSingleSplitHunkRows(rows: readonly UnifiedDiffRow[]): UnifiedDiffRow[] | undefined {
	const groups = buildDiffDisplayGroups(rows);
	let hunkRows: UnifiedDiffRow[] | undefined;
	for (const group of groups) {
		if (group.type !== "rows" || !group.rows.some((row) => row.variant !== "context")) continue;
		if (hunkRows) return undefined;
		hunkRows = group.rows;
	}
	return hunkRows;
}

function isCommentableOnSplitSide(row: UnifiedDiffRow, side: "left" | "right"): boolean {
	if (row.variant === "removed") {
		return side === "left";
	}
	if (row.variant === "added") {
		return side === "right";
	}
	return side === "right";
}

export const SplitDiff = memo(function SplitDiff({
	path,
	agentContextSource,
	oldText,
	newText,
	comments,
	anchorLookup,
	onAddComment,
	onUpdateComment,
	onDeleteComment,
	onSaveComment,
	onEditComment,
	onCancelEditComment,
	readOnlyReview = false,
	currentHunkRows,
	fullContext = false,
	wholeFileChange,
	hunkActionInHeader = false,
}: {
	path: string;
	agentContextSource?: string;
	readOnlyReview?: boolean;
	currentHunkRows?: ReadonlySet<string>;
	fullContext?: boolean;
	wholeFileChange?: "added" | "deleted";
	hunkActionInHeader?: boolean;
	oldText: string | null | undefined;
	newText: string;
	comments: Map<string, DiffLineComment>;
} & DiffCommentCallbacks): React.ReactElement {
	const { expandedBlocks, expandTop, expandBottom, expandAll } = useIncrementalExpand();
	const languageSupport = useSourceLanguage("", path);
	const highlightCache = useMemo(
		() => createSourceLineCache(path, languageSupport),
		[path, oldText, newText, languageSupport],
	);
	const lookup = useMemo(
		() => anchorLookup ?? createDiffAnchorLookup(oldText, newText),
		[anchorLookup, oldText, newText],
	);
	const { rows, revision: anchorRevision } = lookup;
	const anchoredComments = useMemo(() => indexAnchoredComments(path, comments, lookup), [path, comments, lookup]);
	const displayItems = useMemo(
		() =>
			(fullContext && rows.length > 0 ? [{ type: "rows" as const, rows }] : buildDiffDisplayGroups(rows)).map(
				(item) => (item.type === "rows" ? { ...item, pairs: pairRowsForSplit(item.rows) } : item),
			),
		[rows, fullContext],
	);

	const renderSide = (row: UnifiedDiffRow, side: "left" | "right"): React.ReactElement => {
		const rowLineNumber = row.lineNumber;
		if (rowLineNumber == null) {
			return <></>;
		}

		const canCommentOnSide = !readOnlyReview && isCommentableOnSplitSide(row, side);
		const rowKey = canCommentOnSide ? commentKey(path, rowLineNumber, row.variant) : null;
		const anchored = rowKey ? anchoredComments.get(rowKey) : undefined;
		const existingComment = anchored?.comment;
		const hasComment = existingComment != null;
		const baseClass =
			row.variant === "added"
				? "kb-diff-row kb-diff-row-added"
				: row.variant === "removed"
					? "kb-diff-row kb-diff-row-removed"
					: "kb-diff-row kb-diff-row-context";
		const rowClass = hasComment
			? `${baseClass} kb-diff-row-commented`
			: canCommentOnSide
				? baseClass
				: `${baseClass} kb-diff-row-noncommentable`;
		const canClickRow = canCommentOnSide && !hasComment;
		const highlightedLineHtml = row.segments ? null : highlightCache.get(row.text);

		return (
			<div className="flex min-w-0 flex-col bg-editor">
				<div
					className={`${rowClass} ${DIFF_CODE_ROW_CLASS}`}
					data-current-difference={currentHunkRows?.has(row.key) || undefined}
					data-diff-line={rowLineNumber}
					data-diff-side={row.variant === "removed" ? "removed" : "current"}
					data-code-navigation-side={side === "left" ? "old" : "new"}
					style={canClickRow ? undefined : { cursor: "default" }}
					onClick={
						canClickRow
							? (event) => {
									if (event.target instanceof Element && event.target.closest(".kb-diff-line-number")) {
										onAddComment(path, rowLineNumber, row.text, row.variant, anchorRevision);
									}
								}
							: undefined
					}
				>
					<DiffLineGutter
						lineNumber={rowLineNumber}
						hasComment={hasComment}
						canComment={canCommentOnSide}
						onDeleteComment={
							hasComment
								? () => onDeleteComment(path, rowLineNumber, row.variant, anchored?.draftKey)
								: undefined
						}
					/>
					<DiffChangeMarker variant={row.variant} />
					<DiffRowText row={row} highlightedLineHtml={highlightedLineHtml} highlightCache={highlightCache} />
				</div>
				{existingComment ? (
					<InlineComment
						comment={existingComment}
						onChange={(text) => onUpdateComment(path, rowLineNumber, row.variant, text, anchored?.draftKey)}
						onDelete={() => onDeleteComment(path, rowLineNumber, row.variant, anchored?.draftKey)}
						onSave={() => onSaveComment?.(path, rowLineNumber, row.variant, anchored?.draftKey)}
						onEdit={() => onEditComment?.(path, rowLineNumber, row.variant, anchored?.draftKey)}
						onCancel={() => onCancelEditComment?.(path, rowLineNumber, row.variant, anchored?.draftKey)}
					/>
				) : null}
			</div>
		);
	};

	const renderPair = (pair: SplitDiffRowPair): React.ReactElement => (
		<div key={pair.key} className="kb-diff-split-grid-row">
			<div
				className={`kb-diff-split-cell ${pair.left ? "kb-diff-split-cell-filled" : "kb-diff-split-cell-placeholder"}`}
			>
				{pair.left ? renderSide(pair.left, "left") : null}
			</div>
			<div
				className={`kb-diff-split-cell kb-diff-split-cell-right ${pair.right ? "kb-diff-split-cell-filled" : "kb-diff-split-cell-placeholder"}`}
			>
				{pair.right ? renderSide(pair.right, "right") : null}
			</div>
		</div>
	);

	return (
		<DiffSymbolScope
			className={`kb-diff-split-grid-shell${wholeFileChange && rows.length === 0 ? " min-h-6" : ""}`}
			identity={rows}
			path={path}
		>
			<style href="quarterdeck-editor-highlights" precedence="editor">
				{quarterdeckHighlightStyle.module?.getRules()}
			</style>
			<div className="kb-diff-split-grid-backgrounds">
				<div
					className={`kb-diff-split-grid-background-column${wholeFileChange === "added" ? " kb-diff-split-grid-background-column-empty" : ""}`}
				>
					{wholeFileChange === "added" && (
						<p className="kb-meta-text truncate px-2.5 text-xs leading-[22px]">New file</p>
					)}
				</div>
				<div
					className={`kb-diff-split-grid-background-column kb-diff-split-grid-background-column-right${wholeFileChange === "deleted" ? " kb-diff-split-grid-background-column-empty" : ""}`}
				>
					{wholeFileChange === "deleted" && (
						<p className="kb-meta-text truncate px-2.5 text-xs leading-[22px]">Deleted file</p>
					)}
				</div>
			</div>
			<div className="kb-diff-split-grid-content">
				{displayItems.map((item) =>
					item.type === "rows" ? (
						<div key={item.pairs[0]!.key}>
							{!readOnlyReview && !hunkActionInHeader ? (
								<AgentDiffHunkAction path={path} rows={item.rows} source={agentContextSource} />
							) : null}
							<DeferredDiffRows
								rows={item.pairs}
								getRowKey={(pair) => pair.key}
								getScrollLines={(pair) => [
									...(pair.left ? getDiffScrollLines(path, pair.left) : []),
									...(pair.right ? getDiffScrollLines(path, pair.right) : []),
								]}
								renderRow={renderPair}
							/>
						</div>
					) : (
						<div key={item.block.id}>
							<DiffContextRows
								block={item.block}
								state={
									!readOnlyReview &&
									item.block.rows.some(
										(row) =>
											row.lineNumber != null &&
											anchoredComments.has(commentKey(path, row.lineNumber, row.variant)),
									)
										? true
										: expandedBlocks[item.block.id]
								}
								renderRow={(row) => renderPair({ key: `pair-context-${row.key}`, left: row, right: row })}
								renderControls={(block) => (
									<div className="kb-diff-split-grid-row">
										{["left", "right"].map((side) => (
											<div
												key={side}
												className={`kb-diff-split-cell kb-diff-split-cell-filled ${side === "right" ? "kb-diff-split-cell-right" : ""}`}
											>
												<CollapsedBlockControls
													block={block}
													onExpandTop={expandTop}
													onExpandBottom={expandBottom}
													onExpandAll={expandAll}
												/>
											</div>
										))}
									</div>
								)}
							/>
						</div>
					),
				)}
			</div>
		</DiffSymbolScope>
	);
});
