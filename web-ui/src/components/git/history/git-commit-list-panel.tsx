import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ArrowUp } from "lucide-react";
import { type CSSProperties, useEffect, useMemo, useRef } from "react";
import { useHotkeys } from "react-hotkeys-hook";

import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import type { RuntimeGitCommit, RuntimeGitRef } from "@/runtime/types";
import { formatRelativeTime } from "@/utils/relative-time";

function getInitials(name: string): string {
	const names = name.trim().split(/\s+/u);
	const first = names[0]?.[0];
	const last = names.length > 1 ? names.at(-1)?.[0] : undefined;
	return first ? `${first}${last ?? ""}`.toUpperCase() : "?";
}

function hashToColor(author: string): string {
	let hash = 0;
	for (let index = 0; index < author.length; index++) {
		hash = (hash << 5) - hash + author.charCodeAt(index);
	}
	return `oklch(0.65 0.12 ${Math.abs(hash) % 360})`;
}

const GRAPH_LANE_COLORS = [
	"var(--color-status-blue)",
	"var(--color-status-green)",
	"var(--color-status-orange)",
	"var(--color-status-violet)",
	"var(--color-status-rose)",
	"var(--color-status-cyan)",
	"var(--color-status-lime)",
	"var(--color-status-gold)",
].map((color) => `color-mix(in srgb, ${color} 64%, var(--color-text-primary))`);
const REMOTE_LANE_COLOR = "var(--color-readable-status-blue)";

interface GraphLane {
	hash: string;
	color: string;
}

interface GraphRow {
	commit: RuntimeGitCommit;
	commitLane: number;
	lanes: GraphLane[];
	mergeFromLanes: number[];
	convergingLanes: number[];
	splitFromLane: number | null;
	commitStartsLane: boolean;
	isFirst: boolean;
}

function buildGraph(commits: RuntimeGitCommit[]): GraphRow[] {
	const rows: GraphRow[] = [];
	let lanes: GraphLane[] = [];
	let colorIndex = 0;

	function nextColor(): string {
		const color = GRAPH_LANE_COLORS[colorIndex % GRAPH_LANE_COLORS.length] ?? GRAPH_LANE_COLORS[0]!;
		colorIndex++;
		return color;
	}

	for (let ci = 0; ci < commits.length; ci++) {
		const commit = commits[ci]!;
		let commitStartsLane = false;
		let commitLane = lanes.findIndex((l) => l.hash === commit.hash);
		if (commitLane === -1) {
			commitStartsLane = true;
			commitLane = lanes.length;
			lanes.push({
				hash: commit.hash,
				color: commit.relation === "upstream" ? REMOTE_LANE_COLOR : nextColor(),
			});
		}

		const currentLanes = lanes.map((l) => ({ ...l }));
		const mergeFromLanes: number[] = [];
		const convergingLanes = currentLanes
			.map((lane, laneIndex) => (lane.hash === commit.hash && laneIndex !== commitLane ? laneIndex : -1))
			.filter((laneIndex) => laneIndex !== -1);
		let splitFromLane: number | null = null;

		const firstParent = commit.parentHashes[0];
		const otherParents = commit.parentHashes.slice(1);
		const firstParentLane = firstParent ? currentLanes.findIndex((lane) => lane.hash === firstParent) : -1;
		if (commitLane === currentLanes.length - 1 && firstParentLane !== -1 && firstParentLane !== commitLane) {
			splitFromLane = firstParentLane;
		}

		if (firstParent) {
			lanes[commitLane] = { hash: firstParent, color: currentLanes[commitLane]?.color ?? nextColor() };
		} else {
			lanes = lanes.filter((_, i) => i !== commitLane);
		}

		for (const parentHash of otherParents) {
			const existingLane = lanes.findIndex((l) => l.hash === parentHash);
			if (existingLane !== -1) {
				mergeFromLanes.push(existingLane);
			} else {
				const newLane = lanes.length;
				lanes.push({ hash: parentHash, color: nextColor() });
				mergeFromLanes.push(newLane);
			}
		}

		lanes = lanes.filter((lane, laneIndex, currentLanesAfterUpdate) => {
			return currentLanesAfterUpdate.findIndex((candidate) => candidate.hash === lane.hash) === laneIndex;
		});

		rows.push({
			commit,
			commitLane,
			lanes: currentLanes,
			mergeFromLanes,
			convergingLanes,
			splitFromLane,
			commitStartsLane,
			isFirst: ci === 0,
		});
	}

	return rows;
}

const ROW_HEIGHT = 56;
const COMMIT_ROW_OVERSCAN = 8;
const LANE_WIDTH = 12;
const NODE_RADIUS = 4.75;
const GRAPH_LEFT_PAD = 14;

function laneX(lane: number): number {
	return GRAPH_LEFT_PAD + lane * LANE_WIDTH + LANE_WIDTH / 2;
}

function graphContentLeft(row: GraphRow): number {
	let rightmostLane = row.commitLane;
	for (let i = 0; i < row.lanes.length; i++) {
		if (i > rightmostLane) rightmostLane = i;
	}
	for (const ml of row.mergeFromLanes) {
		if (ml > rightmostLane) rightmostLane = ml;
	}
	return GRAPH_LEFT_PAD + (rightmostLane + 1) * LANE_WIDTH + 4;
}

function GraphSvg({ row, maxLanes }: { row: GraphRow; maxLanes: number }): React.ReactElement {
	const width = GRAPH_LEFT_PAD + maxLanes * LANE_WIDTH + LANE_WIDTH;
	const centerY = ROW_HEIGHT / 2;
	const commitX = laneX(row.commitLane);
	const commitColor = row.lanes[row.commitLane]?.color ?? GRAPH_LANE_COLORS[0]!;
	const isUpstreamCommit = row.commit.relation === "upstream";

	return (
		<svg width={width} height={ROW_HEIGHT} style={{ position: "absolute", left: 0, top: 0, pointerEvents: "none" }}>
			{row.lanes.map((lane, i) => {
				const x = laneX(i);
				const isConvergingLane = row.convergingLanes.includes(i);
				const isSplitCommitLane = row.splitFromLane !== null && i === row.commitLane;
				const isCommitStartLane = row.commitStartsLane && i === row.commitLane;
				const y1 = row.isFirst || (isCommitStartLane && !isSplitCommitLane) ? centerY : 0;
				const y2 = isConvergingLane || isSplitCommitLane ? centerY : ROW_HEIGHT;
				return <line key={`pass-${i}`} x1={x} y1={y1} x2={x} y2={y2} stroke={lane.color} strokeWidth={2} />;
			})}
			{row.splitFromLane !== null ? (
				<path
					key={`split-${row.splitFromLane}`}
					d={`M ${laneX(row.splitFromLane)} ${ROW_HEIGHT} C ${laneX(row.splitFromLane)} ${ROW_HEIGHT - 10}, ${commitX} ${centerY + 10}, ${commitX} ${centerY}`}
					fill="none"
					stroke={row.lanes[row.splitFromLane]?.color ?? commitColor}
					strokeWidth={2.5}
				/>
			) : null}
			{row.mergeFromLanes.map((fromLane) => (
				<path
					key={`merge-${fromLane}`}
					d={`M ${commitX} ${centerY} C ${commitX} ${centerY + 14}, ${laneX(fromLane)} ${centerY + 6}, ${laneX(fromLane)} ${ROW_HEIGHT}`}
					fill="none"
					stroke={row.lanes[fromLane]?.color ?? commitColor}
					strokeWidth={2.5}
				/>
			))}
			{row.convergingLanes.map((fromLane) => (
				<path
					key={`converge-${fromLane}`}
					d={`M ${laneX(fromLane)} ${centerY} C ${laneX(fromLane)} ${centerY + 8}, ${commitX} ${centerY + 8}, ${commitX} ${centerY}`}
					fill="none"
					stroke={row.lanes[fromLane]?.color ?? commitColor}
					strokeWidth={2.5}
				/>
			))}
			<circle
				cx={commitX}
				cy={centerY}
				r={isUpstreamCommit ? NODE_RADIUS + 0.5 : NODE_RADIUS}
				fill={isUpstreamCommit ? "var(--color-surface-0)" : commitColor}
				stroke={commitColor}
				strokeWidth={2}
			/>
		</svg>
	);
}

function getRefDisplayOrder(ref: RuntimeGitRef): number {
	if (ref.isHead) {
		return 0;
	}
	if (ref.type === "detached") {
		return 1;
	}
	if (ref.type === "branch") {
		return 2;
	}
	return 3;
}

function RefBadge({ label, head = false, remote = false }: { label: string; head?: boolean; remote?: boolean }) {
	return (
		<span
			className={cn(
				"h-[18px] min-w-0 truncate rounded-sm border bg-transparent px-1.5 font-mono text-[10.5px] leading-[16px] font-medium",
				head
					? "shrink-0 border-accent/60 text-accent-hover"
					: remote
						? "border-status-blue/40 text-readable-status-blue"
						: "border-border-bright kb-meta-text",
			)}
			title={label}
		>
			{label}
		</span>
	);
}

function CommitRow({
	commit,
	index,
	selectedCommitHash,
	refsByHash,
	graphRows,
	maxLanes,
	onSelectCommit,
}: {
	commit: RuntimeGitCommit;
	index: number;
	selectedCommitHash: string | null;
	refsByHash: Map<string, RuntimeGitRef[]>;
	graphRows: GraphRow[];
	maxLanes: number;
	onSelectCommit: (commit: RuntimeGitCommit) => void;
}): React.ReactElement {
	const isSelected = commit.hash === selectedCommitHash;
	const commitRefs = refsByHash.get(commit.hash);
	const graphRow = graphRows[index];
	const sortedCommitRefs = commitRefs
		? [...commitRefs].sort((left, right) => {
				const orderDifference = getRefDisplayOrder(left) - getRefDisplayOrder(right);
				return orderDifference !== 0 ? orderDifference : left.name.localeCompare(right.name);
			})
		: null;

	return (
		<button
			type="button"
			onClick={() => onSelectCommit(commit)}
			aria-current={isSelected || undefined}
			data-git-commit-row=""
			className={cn(
				"relative flex w-full items-center border-b border-border/60 pr-3 text-left hover:bg-surface-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus",
				isSelected && "kb-selection-marker",
			)}
			style={{ height: ROW_HEIGHT, paddingLeft: graphRow ? graphContentLeft(graphRow) : GRAPH_LEFT_PAD }}
		>
			{graphRow ? <GraphSvg row={graphRow} maxLanes={maxLanes} /> : null}
			<span
				aria-hidden="true"
				className="mr-2 grid size-7 shrink-0 place-items-center rounded-full text-xs font-semibold text-black"
				style={{ backgroundColor: hashToColor(commit.authorEmail || commit.authorName) }}
			>
				{getInitials(commit.authorName)}
			</span>
			<div className="@container/history-commit min-w-0 flex-1">
				<div className="grid grid-cols-[fit-content(55%)_minmax(0,1fr)] grid-rows-[20px_18px] items-center gap-x-1.5 gap-y-1 @min-[20rem]/history-commit:grid-cols-[fit-content(70%)_minmax(0,1fr)]">
					<div
						className={cn(
							"col-span-2 row-start-1 flex min-w-0 items-center gap-[5px] text-[13px]",
							sortedCommitRefs?.length ? "@min-[20rem]/history-commit:col-span-1" : undefined,
						)}
					>
						{commit.relation === "selected" ? (
							<ArrowUp size={12} className="shrink-0" aria-hidden />
						) : commit.relation === "upstream" ? (
							<ArrowDown size={12} className="shrink-0" aria-hidden />
						) : null}
						<span className="min-w-0 truncate" title={commit.message}>
							{commit.message}
						</span>
					</div>
					{sortedCommitRefs?.length ? (
						<div className="col-start-2 row-start-2 flex min-w-0 items-center gap-1 overflow-hidden @min-[20rem]/history-commit:row-start-1">
							{sortedCommitRefs.some((ref) => ref.isHead || ref.type === "detached") && (
								<RefBadge label="HEAD" head />
							)}
							{sortedCommitRefs
								.filter((ref) => ref.type !== "detached")
								.map((ref) => (
									<RefBadge key={ref.name} label={ref.name} remote={ref.type === "remote"} />
								))}
						</div>
					) : null}
					<div
						className={cn(
							"kb-meta-text col-start-1 row-start-2 truncate font-mono text-[11.5px]",
							sortedCommitRefs?.length ? "@min-[20rem]/history-commit:col-span-2" : "col-span-2",
						)}
					>
						{commit.authorName} · {formatRelativeTime(commit.date)} · {commit.shortHash}
					</div>
				</div>
			</div>
		</button>
	);
}

function CommitListFooter({
	commitsLength,
	isLoadingMore,
	canLoadMore,
	errorMessage,
	onLoadMore,
}: {
	commitsLength: number;
	isLoadingMore: boolean;
	canLoadMore: boolean;
	errorMessage?: string | null;
	onLoadMore?: () => void;
}): React.ReactElement | null {
	if (isLoadingMore) {
		return (
			<div
				style={{
					display: "flex",
					alignItems: "center",
					justifyContent: "center",
					gap: 8,
					padding: "10px 12px",
					color: "var(--color-text-secondary)",
				}}
			>
				<Spinner size={16} />
				<span style={{ fontSize: 12 }}>Loading more commits...</span>
			</div>
		);
	}
	if (errorMessage && commitsLength > 0) {
		return (
			<div
				style={{
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: 8,
					padding: "10px 12px",
					color: "var(--color-text-secondary)",
				}}
			>
				<span
					style={{
						fontSize: 12,
						color: "var(--color-readable-status-red)",
					}}
				>
					{errorMessage}
				</span>
				{canLoadMore ? (
					<Button size="sm" variant="ghost" onClick={() => onLoadMore?.()}>
						Retry
					</Button>
				) : null}
			</div>
		);
	}
	if (!canLoadMore) {
		return (
			<div
				style={{
					padding: "10px 12px",
					textAlign: "left",
					color: "var(--color-text-secondary)",
					fontSize: 12,
				}}
			>
				End of history
			</div>
		);
	}
	return null;
}

export function GitCommitListPanel({
	commits,
	totalCount,
	selectedCommitHash,
	isLoading,
	isLoadingMore,
	canLoadMore,
	errorMessage,
	refs,
	panelWidth,
	onSelectCommit,
	onLoadMore,
}: {
	commits: RuntimeGitCommit[];
	totalCount: number;
	selectedCommitHash: string | null;
	isLoading: boolean;
	isLoadingMore: boolean;
	canLoadMore: boolean;
	errorMessage?: string | null;
	refs: RuntimeGitRef[];
	panelWidth: number;
	onSelectCommit: (commit: RuntimeGitCommit) => void;
	onLoadMore?: () => void;
}): React.ReactElement {
	const refsByHash = useMemo(() => {
		const map = new Map<string, RuntimeGitRef[]>();
		for (const ref of refs) {
			const existing = map.get(ref.hash) ?? [];
			existing.push(ref);
			map.set(ref.hash, existing);
		}
		return map;
	}, [refs]);

	const graphRows = useMemo(() => buildGraph(commits), [commits]);
	const maxLanes = useMemo(() => {
		let max = 0;
		for (const row of graphRows) {
			if (row.lanes.length > max) max = row.lanes.length;
			for (const ml of row.mergeFromLanes) {
				if (ml + 1 > max) max = ml + 1;
			}
		}
		return Math.max(max, 1);
	}, [graphRows]);

	const commitListRef = useRef<HTMLDivElement | null>(null);
	const rowVirtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
		count: commits.length,
		getScrollElement: () => commitListRef.current,
		estimateSize: () => ROW_HEIGHT,
		initialRect: { width: 0, height: ROW_HEIGHT },
		overscan: COMMIT_ROW_OVERSCAN,
		getItemKey: (index) => commits[index]?.hash ?? index,
	});
	const virtualItems = rowVirtualizer.getVirtualItems();
	const lastVirtualIndex = virtualItems.length > 0 ? virtualItems[virtualItems.length - 1]!.index : -1;

	useEffect(() => {
		if (isLoading || !canLoadMore || isLoadingMore || errorMessage || lastVirtualIndex < commits.length - 1) {
			return;
		}
		onLoadMore?.();
	}, [canLoadMore, commits.length, errorMessage, isLoading, isLoadingMore, lastVirtualIndex, onLoadMore]);

	useHotkeys(
		"up,down",
		(event) => {
			const currentIndex = commits.findIndex((c) => c.hash === selectedCommitHash);
			if (currentIndex === -1) {
				return;
			}
			const nextIndex =
				event.key === "ArrowUp" ? Math.max(0, currentIndex - 1) : Math.min(commits.length - 1, currentIndex + 1);
			const nextCommit = commits[nextIndex];
			if (nextCommit) {
				onSelectCommit(nextCommit);
			}
		},
		{
			ignoreEventWhen: (event) => {
				const currentTarget = commitListRef.current;
				if (!currentTarget || !(event.target instanceof Node)) {
					return true;
				}
				return !currentTarget.contains(event.target);
			},
			preventDefault: true,
		},
		[commits, onSelectCommit, selectedCommitHash],
	);

	return (
		<div
			className="flex w-(--history-commits-width) min-w-[260px] shrink-0 flex-col overflow-hidden bg-editor @max-[881px]/git-history:min-h-0 @max-[881px]/git-history:w-full @max-[881px]/git-history:min-w-0 @max-[881px]/git-history:max-h-[40%]"
			style={{ "--history-commits-width": `${panelWidth}px` } as CSSProperties}
		>
			<div
				style={{
					padding: "10px 12px 6px",
					fontSize: 10,
					fontWeight: 600,
					textTransform: "uppercase",
					letterSpacing: "0.05em",
					color: "var(--color-text-secondary)",
				}}
			>
				Commits
				{totalCount > 0 ? (
					<span style={{ fontWeight: 400, marginLeft: 6, textTransform: "none", letterSpacing: 0 }}>
						({commits.length}
						{totalCount > commits.length ? ` of ${totalCount}` : ""})
					</span>
				) : null}
			</div>

			<div
				ref={commitListRef}
				tabIndex={0}
				className="min-h-0 flex-auto"
				style={{
					overflowY: "auto",
					overscrollBehavior: "contain",
					outline: "none",
				}}
			>
				{isLoading ? (
					<div style={{ padding: "8px 12px" }}>
						{Array.from({ length: 8 }, (_, i) => (
							<div key={i} style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 0" }}>
								<div className="animate-pulse rounded-full bg-surface-3" style={{ width: 28, height: 28 }} />
								<div style={{ flex: 1 }}>
									<div
										className="animate-pulse rounded bg-surface-3"
										style={{ height: 13, width: `${65 + (i % 3) * 10}%`, marginBottom: 4 }}
									/>
									<div className="animate-pulse rounded bg-surface-3" style={{ height: 11, width: "40%" }} />
								</div>
							</div>
						))}
					</div>
				) : errorMessage && commits.length === 0 ? (
					<div
						style={{
							display: "flex",
							alignItems: "center",
							justifyContent: "center",
							height: "100%",
							padding: 16,
						}}
					>
						<div
							style={{
								textAlign: "center",
								color: "var(--color-text-secondary)",
								fontSize: 12,
							}}
						>
							<div style={{ color: "var(--color-readable-status-red)", marginBottom: 6 }}>
								Could not load commits
							</div>
							<div>{errorMessage}</div>
						</div>
					</div>
				) : commits.length === 0 ? (
					<div
						style={{
							display: "flex",
							alignItems: "center",
							justifyContent: "center",
							height: "100%",
							color: "var(--color-text-secondary)",
							fontSize: 12,
						}}
					>
						No commits
					</div>
				) : (
					<>
						<div className="relative w-full" style={{ height: rowVirtualizer.getTotalSize() }}>
							{virtualItems.map((virtualItem) => {
								const commit = commits[virtualItem.index];
								if (!commit) {
									return null;
								}
								return (
									<div
										key={commit.hash}
										data-index={virtualItem.index}
										className="absolute top-0 left-0 w-full"
										style={{ height: ROW_HEIGHT, transform: `translateY(${virtualItem.start}px)` }}
									>
										<CommitRow
											commit={commit}
											index={virtualItem.index}
											selectedCommitHash={selectedCommitHash}
											refsByHash={refsByHash}
											graphRows={graphRows}
											maxLanes={maxLanes}
											onSelectCommit={onSelectCommit}
										/>
									</div>
								);
							})}
						</div>
						<CommitListFooter
							commitsLength={commits.length}
							isLoadingMore={isLoadingMore}
							canLoadMore={canLoadMore}
							errorMessage={errorMessage}
							onLoadMore={onLoadMore}
						/>
					</>
				)}
			</div>
		</div>
	);
}
