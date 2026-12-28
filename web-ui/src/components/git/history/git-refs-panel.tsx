import * as ContextMenu from "@radix-ui/react-context-menu";
import { Fzf } from "fzf";
import {
	AlertCircle,
	ArrowDown,
	ArrowUp,
	ClipboardCopy,
	Cloud,
	FileText,
	GitBranch,
	GitBranchPlus,
	Locate,
	LogIn,
	Pencil,
	RotateCcw,
} from "lucide-react";
import { useMemo, useState } from "react";

import { CONTEXT_MENU_ITEM_CLASS, copyToClipboard } from "@/components/git/panels/context-menu-utils";
import { REPOSITORY_TREE_ROW_CLASS } from "@/components/git/repository-toolbar-styles";
import { renderFuzzyHighlightedText } from "@/components/shared/render-fuzzy-highlighted-text";
import { cn } from "@/components/ui/cn";
import type { RuntimeGitRef } from "@/runtime/types";

const ROW_HEIGHT = 26;
const MATCHED_TEXT_STYLE = {
	color: "var(--color-status-blue)",
	fontWeight: "var(--font-weight-ui)",
} as const;
const HEAD_BADGE_BACKGROUND = "color-mix(in srgb, var(--color-status-blue) 15%, transparent)";

function AheadBehindIndicator({ ahead, behind }: { ahead?: number; behind?: number }): React.ReactElement | null {
	if (!ahead && !behind) {
		return null;
	}
	return (
		<span
			style={{
				display: "inline-flex",
				alignItems: "center",
				gap: 3,
				fontSize: 10,
				color: "color-mix(in srgb, var(--color-text-secondary) 80%, var(--color-text-primary))",
				flexShrink: 0,
			}}
		>
			{ahead ? (
				<span style={{ display: "inline-flex", alignItems: "center", gap: 1 }}>
					<ArrowUp size={9} />
					{ahead}
				</span>
			) : null}
			{behind ? (
				<span style={{ display: "inline-flex", alignItems: "center", gap: 1 }}>
					<ArrowDown size={9} />
					{behind}
				</span>
			) : null}
		</span>
	);
}

export function GitRefsPanel({
	refs,
	selectedRefName,
	isLoading,
	errorMessage,
	panelWidth,
	workingCopyChanges,
	isWorkingCopySelected,
	onSelectRef,
	onSelectWorkingCopy,
	onCheckoutRef,
	onCreateBranch,
	onPullLatest,
	onRebaseBranch,
	onRenameBranch,
	onResetToRef,
}: {
	refs: RuntimeGitRef[];
	selectedRefName: string | null;
	isLoading: boolean;
	errorMessage?: string | null;
	panelWidth: number;
	workingCopyChanges: number | null;
	isWorkingCopySelected?: boolean;
	onSelectRef: (ref: RuntimeGitRef) => void;
	onSelectWorkingCopy?: () => void;
	onCheckoutRef?: (branchName: string) => void;
	onCreateBranch?: (sourceRef: string) => void;
	onRebaseBranch?: (onto: string) => void;
	onRenameBranch?: (branchName: string) => void;
	onResetToRef?: (ref: string) => void;
	onPullLatest?: () => void;
}): React.ReactElement {
	const [searchQuery, setSearchQuery] = useState("");

	const detachedRef = refs.find((r) => r.type === "detached");
	const branchRefs = refs.filter((r) => r.type === "branch");
	const remoteRefs = refs.filter((r) => r.type === "remote");
	const headBranch = branchRefs.find((r) => r.isHead);
	const otherBranches = branchRefs.filter((r) => !r.isHead);
	const searchableRefs = useMemo(() => [...otherBranches, ...remoteRefs], [otherBranches, remoteRefs]);
	const branchFinder = useMemo(() => new Fzf(searchableRefs, { selector: (ref) => ref.name }), [searchableRefs]);

	const fuzzyBranchResults = useMemo(() => {
		if (!searchQuery.trim()) {
			return [] as ReturnType<Fzf<typeof searchableRefs>["find"]>;
		}
		return branchFinder.find(searchQuery);
	}, [branchFinder, searchQuery]);
	const filteredRefs = useMemo(() => {
		if (!searchQuery.trim()) {
			return searchableRefs;
		}
		return fuzzyBranchResults.map((result) => result.item);
	}, [fuzzyBranchResults, searchableRefs, searchQuery]);
	const filteredOtherBranches = useMemo(() => filteredRefs.filter((ref) => ref.type === "branch"), [filteredRefs]);
	const filteredRemoteRefs = useMemo(() => filteredRefs.filter((ref) => ref.type === "remote"), [filteredRefs]);
	const fuzzyBranchResultsByName = useMemo(
		() => new Map(fuzzyBranchResults.map((result) => [result.item.name, result])),
		[fuzzyBranchResults],
	);

	const showSearch = searchableRefs.length > 0;
	const isHeadBranchSelected =
		!isWorkingCopySelected &&
		(selectedRefName === headBranch?.name || (selectedRefName === null && headBranch?.isHead === true));

	return (
		<div
			className="flex w-(--history-refs-width) min-w-[170px] shrink-0 flex-col overflow-hidden bg-tree"
			style={{ "--history-refs-width": `${panelWidth}px` } as React.CSSProperties}
		>
			<div className="overflow-y-auto overscroll-contain px-1.5 py-2">
				{isLoading ? (
					<div style={{ padding: "4px 6px" }}>
						<div
							className="animate-pulse rounded bg-surface-3"
							style={{ height: ROW_HEIGHT - 4, width: "100%", marginBottom: 4 }}
						/>
						<div
							className="animate-pulse rounded bg-surface-3"
							style={{ height: ROW_HEIGHT - 4, width: "100%", marginBottom: 4 }}
						/>
						<div
							className="animate-pulse rounded bg-surface-3"
							style={{ height: ROW_HEIGHT - 4, width: "100%" }}
						/>
					</div>
				) : errorMessage ? (
					<div
						className="flex flex-col items-center justify-center gap-3 py-12 text-text-secondary"
						style={{ minHeight: 180, padding: 12 }}
					>
						<AlertCircle size={48} />
						<h3 className="font-ui text-text-primary">Could not load refs</h3>
						<p className="text-readable-gray">{errorMessage}</p>
					</div>
				) : (
					<>
						{showSearch && (
							<input
								name="git-ref-filter"
								className="h-7 w-full rounded-md border border-border-bright bg-surface-0 px-2 text-[12.5px] text-text-primary placeholder:text-text-secondary focus:border-(--qd-edit-border) focus:outline-none"
								placeholder="Filter refs..."
								aria-label="Filter refs"
								value={searchQuery}
								onChange={(event) => setSearchQuery(event.target.value)}
							/>
						)}
						{(workingCopyChanges !== null || detachedRef) && <SectionLabel>Working copy</SectionLabel>}
						{workingCopyChanges !== null && onSelectWorkingCopy ? (
							<RefRow isSelected={isWorkingCopySelected ?? false} onSelect={onSelectWorkingCopy}>
								<FileText size={12} style={{ color: "var(--color-status-gold)" }} />
								<span style={{ flex: 1 }}>Working Copy</span>
								<span
									className="inline-flex items-center rounded-full px-1.5 py-0.5 kb-meta-text text-xs bg-surface-3"
									style={{ fontSize: 10 }}
								>
									{workingCopyChanges > 0 ? workingCopyChanges : null}
								</span>
							</RefRow>
						) : null}

						{detachedRef ? (
							<RefRow
								isSelected={!isWorkingCopySelected && selectedRefName === detachedRef.name}
								onSelect={() => onSelectRef(detachedRef)}
							>
								<Locate size={12} />
								<span className="kb-line-clamp-1" style={{ flex: 1 }}>
									HEAD ({detachedRef.name})
								</span>
							</RefRow>
						) : null}

						{(headBranch || filteredOtherBranches.length > 0) && <SectionLabel>Local</SectionLabel>}
						{headBranch ? (
							<RefContextMenu
								refName={headBranch.name}
								isHead
								onCheckoutRef={undefined}
								onCreateBranch={onCreateBranch}
								onPullLatest={onPullLatest}
								onRebaseBranch={onRebaseBranch}
								onRenameBranch={onRenameBranch}
								onResetToRef={onResetToRef}
							>
								<RefRow isSelected={isHeadBranchSelected} onSelect={() => onSelectRef(headBranch)}>
									<GitBranch size={12} />
									<span className="kb-line-clamp-1" style={{ flex: 1 }}>
										{headBranch.name}
									</span>
									<AheadBehindIndicator ahead={headBranch.ahead} behind={headBranch.behind} />
									<span
										className="inline-flex items-center rounded-full px-1.5 py-0.5 text-xs font-ui"
										style={{
											fontSize: 10,
											backgroundColor: HEAD_BADGE_BACKGROUND,
											color: "var(--color-readable-status-blue)",
										}}
									>
										HEAD
									</span>
								</RefRow>
							</RefContextMenu>
						) : null}

						{filteredOtherBranches.map((ref) => {
							const isSelected = !isWorkingCopySelected && selectedRefName === ref.name;
							return (
								<RefContextMenu
									key={ref.name}
									refName={ref.name}
									onCheckoutRef={onCheckoutRef}
									onCreateBranch={onCreateBranch}
									onRebaseBranch={onRebaseBranch}
									onRenameBranch={onRenameBranch}
									onResetToRef={onResetToRef}
								>
									<RefRow
										isSelected={isSelected}
										onSelect={() => onSelectRef(ref)}
										onDoubleClick={onCheckoutRef ? () => onCheckoutRef(ref.name) : undefined}
									>
										<GitBranch size={12} />
										<span className="kb-line-clamp-1" style={{ flex: 1 }}>
											{renderFuzzyHighlightedText(
												ref.name,
												fuzzyBranchResultsByName.get(ref.name)?.positions,
												MATCHED_TEXT_STYLE,
											)}
										</span>
										<AheadBehindIndicator ahead={ref.ahead} behind={ref.behind} />
									</RefRow>
								</RefContextMenu>
							);
						})}

						{filteredRemoteRefs.length > 0 ? (
							<>
								<SectionLabel>Remotes</SectionLabel>
								{filteredRemoteRefs.map((ref) => {
									const isSelected = !isWorkingCopySelected && selectedRefName === ref.name;
									return (
										<RefContextMenu
											key={ref.name}
											refName={ref.name}
											onCheckoutRef={undefined}
											onCreateBranch={onCreateBranch}
											onRebaseBranch={onRebaseBranch}
											onResetToRef={onResetToRef}
										>
											<RefRow isSelected={isSelected} onSelect={() => onSelectRef(ref)}>
												<Cloud size={12} />
												<span className="kb-line-clamp-1" style={{ flex: 1 }}>
													{renderFuzzyHighlightedText(
														ref.name,
														fuzzyBranchResultsByName.get(ref.name)?.positions,
														MATCHED_TEXT_STYLE,
													)}
												</span>
											</RefRow>
										</RefContextMenu>
									);
								})}
							</>
						) : null}

						{searchQuery && filteredRefs.length === 0 ? (
							<div
								style={{
									padding: "8px 8px",
									fontSize: 12,
									color: "var(--color-text-secondary)",
									textAlign: "center",
								}}
							>
								No matching branches
							</div>
						) : null}
					</>
				)}
			</div>
		</div>
	);
}

function SectionLabel({ children }: { children: React.ReactNode }): React.ReactElement {
	return <div className="px-2 pt-2.5 pb-1 text-[11.5px] font-ui text-muted-label">{children}</div>;
}

function RefContextMenu({
	refName,
	isHead,
	onCheckoutRef,
	onCreateBranch,
	onPullLatest,
	onRebaseBranch,
	onRenameBranch,
	onResetToRef,
	children,
}: {
	refName: string;
	isHead?: boolean;
	onCheckoutRef?: (branchName: string) => void;
	onCreateBranch?: (sourceRef: string) => void;
	onPullLatest?: () => void;
	onRebaseBranch?: (onto: string) => void;
	onRenameBranch?: (branchName: string) => void;
	onResetToRef?: (ref: string) => void;
	children: React.ReactNode;
}): React.ReactElement {
	const hasActions =
		onCheckoutRef || onCreateBranch || onPullLatest || onRebaseBranch || onRenameBranch || onResetToRef;
	if (!hasActions) {
		return <>{children}</>;
	}
	return (
		<ContextMenu.Root>
			<ContextMenu.Trigger asChild>{children}</ContextMenu.Trigger>
			<ContextMenu.Portal>
				<ContextMenu.Content className="z-50 min-w-[160px] rounded-md border border-border-bright bg-surface-1 p-1 shadow-lg">
					{onCheckoutRef ? (
						<ContextMenu.Item className={CONTEXT_MENU_ITEM_CLASS} onSelect={() => onCheckoutRef(refName)}>
							<LogIn size={14} className="text-text-secondary" />
							Checkout
						</ContextMenu.Item>
					) : null}
					{onPullLatest ? (
						<ContextMenu.Item className={CONTEXT_MENU_ITEM_CLASS} onSelect={onPullLatest}>
							<ArrowDown size={14} className="text-text-secondary" />
							Pull latest
						</ContextMenu.Item>
					) : null}
					{onCreateBranch ? (
						<ContextMenu.Item className={CONTEXT_MENU_ITEM_CLASS} onSelect={() => onCreateBranch(refName)}>
							<GitBranchPlus size={14} className="text-text-secondary" />
							Create branch from here
						</ContextMenu.Item>
					) : null}
					{onRebaseBranch ? (
						<ContextMenu.Item
							className={cn(CONTEXT_MENU_ITEM_CLASS, isHead && "opacity-50 cursor-not-allowed")}
							disabled={isHead}
							onSelect={() => onRebaseBranch(refName)}
						>
							<RotateCcw size={14} className="text-text-secondary" />
							Rebase onto
						</ContextMenu.Item>
					) : null}
					{onRenameBranch ? (
						<ContextMenu.Item className={CONTEXT_MENU_ITEM_CLASS} onSelect={() => onRenameBranch(refName)}>
							<Pencil size={14} className="text-text-secondary" />
							Rename branch
						</ContextMenu.Item>
					) : null}
					{onResetToRef ? (
						<ContextMenu.Item className={CONTEXT_MENU_ITEM_CLASS} onSelect={() => onResetToRef(refName)}>
							<RotateCcw size={14} className="text-status-red" />
							Reset to here
						</ContextMenu.Item>
					) : null}
					{onCheckoutRef || onCreateBranch || onPullLatest || onRebaseBranch || onRenameBranch || onResetToRef ? (
						<ContextMenu.Separator className="my-1 h-px bg-border" />
					) : null}
					<ContextMenu.Item
						className={CONTEXT_MENU_ITEM_CLASS}
						onSelect={() => copyToClipboard(refName, "Branch name")}
					>
						<ClipboardCopy size={14} className="text-text-secondary" />
						Copy branch name
					</ContextMenu.Item>
				</ContextMenu.Content>
			</ContextMenu.Portal>
		</ContextMenu.Root>
	);
}

function RefRow({
	isSelected,
	onSelect,
	onDoubleClick,
	children,
}: {
	isSelected: boolean;
	onSelect: () => void;
	onDoubleClick?: () => void;
	children: React.ReactNode;
}): React.ReactElement {
	return (
		<div>
			<button
				type="button"
				aria-current={isSelected || undefined}
				onClick={onSelect}
				onDoubleClick={onDoubleClick}
				className={cn(
					REPOSITORY_TREE_ROW_CLASS,
					"relative [&>svg]:shrink-0 [&>svg]:text-file-row-icon",
					isSelected && "kb-selection-marker",
				)}
			>
				{children}
			</button>
		</div>
	);
}
