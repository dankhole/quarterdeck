import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import type {
	RuntimeProjectSummary,
	WorkItem,
	WorkListTab,
	WorkNotificationTarget,
	WorkPullRequestQueue,
	WorkStateResponse,
} from "@runtime-contract";
import { ArrowLeft, Check, Ellipsis, ListFilter, Pause, RefreshCw, Settings } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { topBarControlFillClass } from "@/components/app/top-bar-control-styles";
import {
	REPOSITORY_ICON_BUTTON_CLASS,
	REPOSITORY_MENU_CLASS,
	REPOSITORY_MENU_ITEM_CLASS,
	REPOSITORY_PANEL_HEADER_CLASS,
	REPOSITORY_TAB_CLASS,
} from "@/components/git/repository-toolbar-styles";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { FloatingInput, FloatingSelect } from "@/components/ui/floating-field";
import { useDocumentVisibility } from "@/hooks/notifications/use-document-visibility";
import { useNarrowWorkLayout } from "@/hooks/work/use-narrow-work-layout";
import {
	getWorkApi,
	useWorkDailySummary,
	useWorkItem,
	useWorkItems,
	useWorkProfile,
	useWorkVisibility,
} from "@/hooks/work/work-queries";
import { getWorkSourceTabs } from "@/hooks/work/work-source-tabs";
import type { WorkTaskTarget } from "@/hooks/work/work-task-handoff";
import type { LinkedWorkTaskLabel } from "@/hooks/work/work-task-label";
import { useResizeDrag } from "@/resize/use-resize-drag";
import { WorkItemDetail } from "./work-item-detail";
import {
	sourceHealthMayHaveGaps,
	TAB_LABEL,
	WorkItemList,
	WorkJiraBoard,
	WorkSourceHealthList,
} from "./work-item-list";
import { NewWaitingDialog, WorkActionHistory, WorkCostFooter, WorkDailySummary } from "./work-profile-tools";
import { getWorkRepositoryOptions, PR_QUEUES } from "./work-pull-request";

const FIELD_TOOLBAR = cn(
	REPOSITORY_PANEL_HEADER_CLASS,
	"kb-field-row has-[.kb-floating-field]:py-1.5 [--qd-field-surround:var(--color-chrome)]",
);
const TOOLBAR_PICKER = "w-56 max-w-full";

export interface WorkViewProps {
	state: WorkStateResponse;
	initialTarget?: WorkNotificationTarget;
	onState: (state: WorkStateResponse) => void;
	onChanged: () => void;
	onOpenSettings: (profileId?: string) => void;
	currentProjectId: string | null;
	projects: readonly RuntimeProjectSummary[];
	onOpenTask: (target: WorkTaskTarget) => void;
	onSelectProject: (projectId: string) => void;
	taskLabel: (target: WorkTaskTarget) => LinkedWorkTaskLabel | null;
}

export function WorkView({ state, initialTarget, onState, onOpenSettings, ...props }: WorkViewProps) {
	const visible = useDocumentVisibility();
	useWorkVisibility(visible);
	// An OS click selects a profile in this window without changing the shared active profile.
	const [target, setTarget] = useState(initialTarget);
	const current =
		state.profiles.find(({ id }) => id === target?.profileId) ??
		state.profiles.find(({ id }) => id === state.activeProfileId) ??
		state.profiles[0];
	const [switching, setSwitching] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const renderView = (paused: boolean, profileQuery: ReturnType<typeof useWorkProfile> | null) => (
		<main
			aria-label="Work"
			className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface-0 text-text-primary"
		>
			<header className={cn(FIELD_TOOLBAR, paused && "flex-wrap gap-y-1 py-1.5")}>
				<div
					className={cn("kb-field-row flex min-w-0 flex-1 items-center gap-2", paused && "@min-[850px]:flex-none")}
				>
					<h1 className="shrink-0 text-sm font-emphasis">Work</h1>
					{current && (
						<FloatingSelect
							label="Work profile"
							wrapperClassName={TOOLBAR_PICKER}
							disabled={switching}
							value={current.id}
							onChange={(event) => {
								setSwitching(true);
								setError(null);
								void getWorkApi()
									.setActiveProfile.mutate({ profileId: event.target.value })
									.then((next) => {
										setTarget(undefined);
										onState(next);
									})
									.catch(() => setError("Could not switch Work profiles. Try again."))
									.finally(() => setSwitching(false));
							}}
						>
							{state.profiles.map((profile) => (
								<option key={profile.id} value={profile.id}>
									{profile.name}
								</option>
							))}
						</FloatingSelect>
					)}
				</div>
				{paused && (
					<p
						role="status"
						className="order-last flex min-w-0 basis-full items-start gap-2 text-xs leading-relaxed text-readable-gray @min-[850px]:order-none @min-[850px]:min-w-72 @min-[850px]:flex-1 @min-[850px]:basis-72"
					>
						<Pause size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-readable-status-orange" />
						<span>
							<strong className="font-emphasis text-readable-status-orange">Profile paused.</strong> Resume to
							check sources, run AI, start tasks, or send actions. You can still organize items and link tasks.
						</span>
					</p>
				)}
				<Button
					size="sm"
					variant={paused ? "default" : "ghost"}
					className={cn(
						"ml-auto shrink-0 @max-[480px]:w-7 @max-[480px]:px-0 pointer-coarse:min-h-11 pointer-coarse:min-w-11",
						current && "mt-(--qd-field-overhang)",
					)}
					icon={<Settings size={14} aria-hidden="true" />}
					aria-label={paused ? "Open profile settings" : "Work settings"}
					title={paused ? "Open profile settings" : "Work settings"}
					onClick={() => onOpenSettings(current?.id)}
				>
					<span className="@max-[480px]:sr-only">{paused ? "Open profile settings" : "Work settings"}</span>
				</Button>
			</header>
			{error && (
				<p role="alert" className="px-4 py-2 text-sm text-readable-status-orange">
					{error}
				</p>
			)}
			{current && profileQuery ? (
				<WorkInbox
					key={current.id}
					profileId={current.id}
					profileQuery={profileQuery}
					initialItemId={current.id === target?.profileId ? target.itemId : undefined}
					paused={paused}
					visible={visible}
					onOpenProfileSettings={() => onOpenSettings(current.id)}
					{...props}
				/>
			) : (
				<div className="space-y-2 p-5">
					<h2 className="font-emphasis">Set up a Work profile</h2>
					<p className="text-sm text-readable-gray">
						Connect a source in Work settings to see the items you want to track.
					</p>
					<Button variant="primary" size="sm" onClick={() => onOpenSettings()}>
						Set up Work
					</Button>
				</div>
			)}
		</main>
	);
	return current ? (
		<WorkProfileScope profileId={current.id} summaryPaused={current.paused} renderView={renderView} />
	) : (
		renderView(false, null)
	);
}

function WorkProfileScope({
	profileId,
	summaryPaused,
	renderView,
}: {
	profileId: string;
	summaryPaused: boolean;
	renderView: (paused: boolean, profileQuery: ReturnType<typeof useWorkProfile>) => ReactNode;
}) {
	const query = useWorkProfile(profileId);
	const { refetch } = query;
	const profile = query.data?.profile.id === profileId ? query.data : null;
	const previous = useRef({ profileId, summaryPaused });
	useEffect(() => {
		const last = previous.current;
		previous.current = { profileId, summaryPaused };
		// A cross-window change can reach the list without a profile invalidation in this window.
		if (last.profileId === profileId && last.summaryPaused !== summaryPaused) void refetch();
	}, [profileId, summaryPaused, refetch]);
	// The list and profile reads can finish in either order. Do not re-enable operations
	// while either current response still reports a pause.
	return renderView(summaryPaused || profile?.profile.paused === true, { ...query, data: profile });
}

function WorkInbox({
	profileId,
	profileQuery,
	initialItemId,
	paused,
	visible,
	onChanged,
	currentProjectId,
	projects,
	onOpenTask,
	onSelectProject,
	onOpenProfileSettings,
	taskLabel,
}: Omit<WorkViewProps, "state" | "initialTarget" | "onState" | "onOpenSettings"> & {
	profileId: string;
	profileQuery: ReturnType<typeof useWorkProfile>;
	initialItemId?: string;
	paused: boolean;
	visible: boolean;
	onOpenProfileSettings: () => void;
}) {
	const [tab, setTab] = useState<WorkListTab>("needs_you");
	const [queue, setQueue] = useState<WorkPullRequestQueue>();
	const [repositoryKey, setRepositoryKey] = useState("");
	const [board, setBoard] = useState("");
	const [search, setSearch] = useState("");
	const [query, setQuery] = useState("");
	const [includeSnoozed, setIncludeSnoozed] = useState(false);
	const [selected, setSelected] = useState<string | null>(initialItemId ?? null);
	const [narrowDetail, setNarrowDetail] = useState(!!initialItemId);
	const pendingSeenItem = useRef<string | null>(null);
	const seenVersions = useRef(new Map<string, string>());
	const [startRequest, setStartRequest] = useState<string | null>(null);
	const [mode, setMode] = useState<"inbox" | "history" | "daily">("inbox");
	const [refreshing, setRefreshing] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [waiting, setWaiting] = useState(false);
	const inbox = useRef<HTMLDivElement>(null);
	const narrow = useNarrowWorkLayout(inbox);
	const listFocus = useRef<HTMLDivElement>(null);
	const detailPane = useRef<HTMLDivElement>(null);
	const [focusRequest, setFocusRequest] = useState<{ target: "row" | "detail" } | null>(null);
	const listWidth = useRef(350);
	const [width, setWidth] = useState(350);
	const { startDrag } = useResizeDrag();
	const keyHandler = useRef<((key: string) => boolean) | null>(null);
	const registerKeys = useCallback((controls: ((key: string) => boolean) | null) => {
		keyHandler.current = controls;
	}, []);
	const profile = profileQuery.data;
	const { tabs, activeTab, refreshSources, sourceScope } = getWorkSourceTabs(profile?.profile, tab);
	const prTab = activeTab === "pull_requests";
	const repositoryOptions = prTab ? getWorkRepositoryOptions(profile?.profile) : [];
	const selectedRepository = repositoryOptions.find(({ key }) => key === repositoryKey);
	const queueNav = useRef<HTMLElement>(null);
	// Keep the active queue visible in the single scrolling tab row on narrow windows.
	useEffect(() => {
		queueNav.current
			?.querySelector<HTMLElement>(`[data-work-tab="${activeTab}"]`)
			?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
	}, [activeTab, mode]);
	const list = useWorkItems(
		{
			profileId,
			tab: activeTab,
			query: query || undefined,
			prQueue: prTab ? queue : undefined,
			prRepository: selectedRepository?.repository,
			jiraBoardId: activeTab === "jira" ? board || undefined : undefined,
			includeSnoozed,
		},
		mode === "inbox",
		visible,
	);
	const daily = useWorkDailySummary(profileId, mode === "daily" && visible, list.data);
	const items = list.data?.items ?? [];
	const selectedId = selected ?? (activeTab === "jira" ? null : (items[0]?.id ?? null));
	const detailVisible = visible && mode === "inbox" && (!narrow || narrowDetail);
	const detail = useWorkItem(mode === "inbox" ? selectedId : null, detailVisible);
	const detailData = detail.data?.item.profileId === profileId ? detail.data : null;
	const detailItem = detailData?.item;

	const markSeen = useCallback((item: WorkItem) => {
		const attentionVersion = item.attentionVersion ?? item.sourceVersion;
		const seen = seenVersions.current;
		if (!item.unread || seen.get(item.id) === attentionVersion) return;
		seen.set(item.id, attentionVersion);
		void getWorkApi()
			.markSeen.mutate({ itemId: item.id, attentionVersion })
			.catch(() => {
				if (seen.get(item.id) === attentionVersion) seen.delete(item.id);
			});
	}, []);
	useEffect(() => {
		// An explicit open can precede the detail response. Spend that intent once, not on later polls.
		if (!detailVisible || pendingSeenItem.current !== selectedId) pendingSeenItem.current = null;
		if (!detailItem || pendingSeenItem.current !== detailItem.id) return;
		pendingSeenItem.current = null;
		markSeen(detailItem);
	}, [detailItem, detailVisible, markSeen, selectedId]);
	const acknowledgeDetail = () => {
		if (detailVisible && detailItem) markSeen(detailItem);
	};

	useEffect(() => {
		const timer = window.setTimeout(() => {
			setQuery(search.trim());
		}, 200);
		return () => window.clearTimeout(timer);
	}, [search]);
	useEffect(() => {
		if (selectedId) detailPane.current?.scrollTo?.(0, 0);
	}, [selectedId]);

	useLayoutEffect(() => {
		if (!focusRequest) return;
		const target =
			focusRequest.target === "detail"
				? detailPane.current
				: (listFocus.current?.querySelector<HTMLElement>("[data-work-item-row][aria-current=true]") ??
					listFocus.current);
		target?.focus({ preventScroll: true });
		target?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
		setFocusRequest(null);
	}, [focusRequest]);

	const select = (id: string, start = false) => {
		if (visible && detailItem?.id === id) {
			pendingSeenItem.current = null;
			markSeen(detailItem);
		} else {
			pendingSeenItem.current = visible ? id : null;
		}
		setSelected(id);
		setNarrowDetail(true);
		if (narrow) setFocusRequest({ target: "detail" });
		setStartRequest(start ? id : null);
	};
	const resetSelection = () => {
		pendingSeenItem.current = null;
		setSelected(null);
		setNarrowDetail(false);
		setStartRequest(null);
	};
	const showList = () => {
		pendingSeenItem.current = null;
		setNarrowDetail(false);
		setFocusRequest({ target: "row" });
	};
	const changed = () => {
		void list.refetch();
		void detail.refetch();
		void profileQuery.refetch();
		onChanged();
	};
	const perform = async (action: () => Promise<unknown>) => {
		setRefreshing(true);
		setError(null);
		try {
			await action();
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Could not complete the Work request.");
		} finally {
			setRefreshing(false);
			changed();
		}
	};
	const triageKey = (event: KeyboardEvent<HTMLDivElement>) => {
		if (
			event.altKey ||
			event.metaKey ||
			event.ctrlKey ||
			event.shiftKey ||
			event.defaultPrevented ||
			event.repeat ||
			mode !== "inbox"
		)
			return;
		if (
			!(event.target instanceof HTMLElement) ||
			event.target.closest("input, textarea, select, [contenteditable], [role=dialog]")
		)
			return;
		const row = event.target.closest<HTMLElement>("[data-work-item-row]");
		const isFromList = !!listFocus.current?.contains(event.target);
		const isFromDetail = !!detailPane.current?.contains(event.target);
		if (event.key === "j" || event.key === "k") {
			if (!isFromList && !isFromDetail) return;
			const current = items.findIndex(({ id }) => id === (row?.dataset.workItemRow ?? selectedId));
			const next = items[Math.max(0, Math.min(items.length - 1, current + (event.key === "j" ? 1 : -1)))];
			if (next) {
				event.preventDefault();
				// In the narrow list, j/k moves focus without opening an item.
				pendingSeenItem.current = detailVisible && next.id !== selectedId ? next.id : null;
				setSelected(next.id);
				setStartRequest(null);
				setFocusRequest({ target: narrow && narrowDetail ? "detail" : "row" });
			}
		} else if (
			((detailVisible && isFromDetail) || (row && row.dataset.workItemRow === selectedId)) &&
			keyHandler.current?.(event.key)
		) {
			acknowledgeDetail();
			event.preventDefault();
		}
	};
	const changeWidth = (next: number) => {
		const value = Math.min(560, Math.max(240, next));
		listWidth.current = value;
		setWidth(value);
	};
	const orderedColumns = list.data?.jiraColumns?.find(({ boardId }) => boardId === board)?.columns ?? [];

	return (
		<div
			ref={inbox}
			onKeyDown={triageKey}
			className="flex min-h-0 min-w-0 flex-1 flex-col"
			aria-label="Work queues and details"
			role="region"
		>
			<div className={cn(FIELD_TOOLBAR, mode === "inbox" && narrowDetail && selectedId && "@max-[739px]:hidden")}>
				{mode === "inbox" ? (
					<>
						<FloatingInput
							wrapperClassName="w-48 @max-[600px]:flex-1"
							label="Search work items"
							aria-label="Search work items"
							type="search"
							maxLength={500}
							value={search}
							onChange={(event) => {
								setSearch(event.target.value);
								resetSelection();
							}}
						/>
						{!paused && (
							<Button
								size="sm"
								variant="ghost"
								icon={<RefreshCw size={14} aria-hidden />}
								aria-label="Refresh"
								title="Refresh"
								className="shrink-0 @max-[600px]:w-7 @max-[600px]:px-0"
								disabled={refreshing}
								onClick={() => {
									void perform(async () => {
										const api = getWorkApi();
										if (!refreshSources) return api.refresh.mutate({ profileId });
										const results = await Promise.allSettled(
											refreshSources.map((source) => api.refresh.mutate({ profileId, source })),
										);
										const failed = results.find((result) => result.status === "rejected");
										if (failed) throw failed.reason;
									});
								}}
							>
								<span className="@max-[600px]:sr-only">Refresh</span>
							</Button>
						)}
						{activeTab === "needs_you" && (
							<DropdownMenu.Root>
								<DropdownMenu.Trigger
									aria-label="Filter work items"
									title={includeSnoozed ? "Filter work items · Showing snoozed items" : "Filter work items"}
									className={cn(
										REPOSITORY_ICON_BUTTON_CLASS,
										includeSnoozed && "bg-surface-3 text-text-primary",
									)}
								>
									<ListFilter size={15} aria-hidden="true" />
								</DropdownMenu.Trigger>
								<DropdownMenu.Portal>
									<DropdownMenu.Content className={REPOSITORY_MENU_CLASS} align="end" sideOffset={4}>
										<DropdownMenu.CheckboxItem
											className={REPOSITORY_MENU_ITEM_CLASS}
											checked={includeSnoozed}
											onCheckedChange={(checked) => {
												pendingSeenItem.current = null;
												setIncludeSnoozed(checked);
											}}
										>
											<span className="grid size-4 place-items-center">
												<DropdownMenu.ItemIndicator>
													<Check size={13} aria-hidden="true" />
												</DropdownMenu.ItemIndicator>
											</span>
											Show snoozed items
										</DropdownMenu.CheckboxItem>
									</DropdownMenu.Content>
								</DropdownMenu.Portal>
							</DropdownMenu.Root>
						)}
						{activeTab === "waiting" && (
							<Button
								size="sm"
								className={cn(topBarControlFillClass, "shrink-0")}
								onClick={() => setWaiting(true)}
							>
								Wait for a reply
							</Button>
						)}
					</>
				) : (
					<Button
						size="sm"
						variant="ghost"
						icon={<ArrowLeft size={14} aria-hidden />}
						onClick={() => setMode("inbox")}
					>
						Back to queues
					</Button>
				)}
				<div className="ml-auto hidden shrink-0 items-center gap-1 @min-[601px]:flex">
					{mode !== "daily" && (
						<Button size="sm" variant="ghost" onClick={() => setMode("daily")}>
							Daily summary
						</Button>
					)}
					{mode !== "history" && (
						<Button size="sm" variant="ghost" onClick={() => setMode("history")}>
							Action history
						</Button>
					)}
				</div>
				<DropdownMenu.Root>
					<DropdownMenu.Trigger
						className={cn(REPOSITORY_ICON_BUTTON_CLASS, "ml-auto @min-[601px]:hidden")}
						aria-label="More Work actions"
						title="More Work actions"
					>
						<Ellipsis size={16} aria-hidden="true" />
					</DropdownMenu.Trigger>
					<DropdownMenu.Portal>
						<DropdownMenu.Content className={REPOSITORY_MENU_CLASS} align="end" sideOffset={4}>
							{mode !== "daily" && (
								<DropdownMenu.Item className={REPOSITORY_MENU_ITEM_CLASS} onSelect={() => setMode("daily")}>
									Daily summary
								</DropdownMenu.Item>
							)}
							{mode !== "history" && (
								<DropdownMenu.Item className={REPOSITORY_MENU_ITEM_CLASS} onSelect={() => setMode("history")}>
									Action history
								</DropdownMenu.Item>
							)}
						</DropdownMenu.Content>
					</DropdownMenu.Portal>
				</DropdownMenu.Root>
			</div>
			{error && (
				<p role="alert" className="px-4 py-2 text-sm text-readable-status-orange">
					{error}
				</p>
			)}
			{profileQuery.isError && (
				<p role="alert" className="px-4 py-2 text-sm text-readable-status-orange">
					Could not load profile settings.{" "}
					<Button
						size="sm"
						variant="ghost"
						onClick={() => {
							void profileQuery.refetch();
						}}
					>
						Retry
					</Button>
				</p>
			)}
			{mode === "history" ? (
				<WorkActionHistory
					profileId={profileId}
					visible={visible}
					onOpenItem={(itemId) => {
						select(itemId);
						setMode("inbox");
					}}
				/>
			) : mode === "daily" ? (
				<WorkDailySummary
					profileId={profileId}
					daily={daily}
					disabled={paused || profile?.profile.ai.features.daily_summary.mode === "off"}
					onChanged={changed}
				/>
			) : (
				<>
					<nav
						ref={queueNav}
						aria-label="Work queues"
						className={cn(REPOSITORY_PANEL_HEADER_CLASS, "gap-0.5 overflow-x-auto py-1")}
					>
						{tabs.map((value) => (
							<button
								key={value}
								type="button"
								data-work-tab={value}
								aria-current={activeTab === value ? "page" : undefined}
								className={cn(
									REPOSITORY_TAB_CLASS,
									"cursor-pointer whitespace-nowrap aria-[current=page]:bg-surface-3 aria-[current=page]:text-text-primary",
								)}
								onClick={() => {
									setTab(value);
									resetSelection();
								}}
							>
								{TAB_LABEL[value]}
								{list.data?.counts[value] ? (
									<span className="ml-1.5 text-xs tabular-nums">{list.data.counts[value]}</span>
								) : null}
							</button>
						))}
					</nav>
					{(prTab || activeTab === "jira") && (
						<div className={cn(FIELD_TOOLBAR, "flex-wrap", narrowDetail && selectedId && "@max-[739px]:hidden")}>
							{prTab && (
								<>
									<FloatingSelect
										label="Pull request queue"
										wrapperClassName={TOOLBAR_PICKER}
										title="The main queue hides excluded pull requests unless they are yours."
										value={queue ?? ""}
										onChange={(event) => {
											setQueue(PR_QUEUES.find(({ value }) => value === event.target.value)?.value);
											resetSelection();
										}}
									>
										<option value="">Main queue</option>
										{PR_QUEUES.map(({ value, label }) => (
											<option key={value} value={value}>
												{label}
											</option>
										))}
									</FloatingSelect>
									{repositoryOptions.length > 0 && (
										<FloatingSelect
											label="Pull request repository"
											wrapperClassName={TOOLBAR_PICKER}
											title={selectedRepository?.label}
											value={selectedRepository?.key ?? ""}
											onChange={(event) => {
												setRepositoryKey(event.target.value);
												resetSelection();
											}}
										>
											<option value="">All repositories</option>
											{repositoryOptions.map(({ key, label }) => (
												<option key={key} value={key}>
													{label}
												</option>
											))}
										</FloatingSelect>
									)}
								</>
							)}
							{activeTab === "jira" && (
								<FloatingSelect
									label="Jira board or filter"
									wrapperClassName={TOOLBAR_PICKER}
									value={board}
									onChange={(event) => {
										setBoard(event.target.value);
										resetSelection();
									}}
								>
									<option value="">All boards and filters</option>
									{profile?.profile.watch.jira.boards.map(({ id, name }) => (
										<option key={id} value={id}>
											{name}
										</option>
									))}
								</FloatingSelect>
							)}
						</div>
					)}
					<div className="relative flex min-h-0 min-w-0 flex-1">
						<div
							ref={listFocus}
							tabIndex={0}
							role="region"
							aria-label="Work list"
							onFocus={(event) => {
								if (!narrow || narrowDetail || !(event.target instanceof HTMLElement)) return;
								const id = event.target.closest<HTMLElement>("[data-work-item-row]")?.dataset.workItemRow;
								if (id && id !== selectedId) setSelected(id);
							}}
							className={cn(
								"min-w-0 flex-1 overflow-auto bg-panel focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-border-focus",
								narrowDetail && selectedId && "hidden @min-[740px]:block",
								(activeTab !== "jira" || selectedId) &&
									"@min-[740px]:w-(--work-list-width) @min-[740px]:flex-none",
							)}
							style={{ "--work-list-width": `${width}px` } as React.CSSProperties}
						>
							{list.data && (
								<WorkSourceHealthList health={list.data.health} sources={sourceScope} showPrCoverage={prTab} />
							)}
							{list.isError && (
								<p role="alert" className="px-4 py-2 text-sm text-readable-status-orange">
									Could not refresh work items. {list.data ? "Showing the last loaded results. " : ""}
									<Button
										size="sm"
										variant="ghost"
										onClick={() => {
											void list.refetch();
										}}
									>
										Retry
									</Button>
								</p>
							)}
							{!list.data
								? !list.isError && (
										<p role="status" className="p-4 text-sm text-readable-gray">
											Loading work items…
										</p>
									)
								: items.length === 0 &&
									!list.isError && (
										<p className="p-4 text-sm text-readable-gray">
											{list.data.health.some(
												(entry) => sourceScope.has(entry.source) && sourceHealthMayHaveGaps(entry),
											)
												? "No matching items loaded. Some source results may be missing."
												: query
													? "No items match your search."
													: prTab && (selectedRepository || queue)
														? "No pull requests match these filters."
														: "No items in this queue."}
										</p>
									)}
							{activeTab === "jira" ? (
								<WorkJiraBoard
									orderedColumns={orderedColumns}
									items={items}
									selectedId={selectedId}
									onSelect={select}
									onStart={paused ? undefined : (id) => select(id, true)}
								/>
							) : (
								<WorkItemList
									items={items}
									selectedId={selectedId}
									onSelect={select}
									prioritizeOwnBlockers={activeTab === "needs_you"}
								/>
							)}
						</div>
						{(activeTab !== "jira" || selectedId) && (
							<>
								<div
									role="separator"
									aria-label="Resize work list"
									aria-orientation="vertical"
									aria-valuemin={240}
									aria-valuemax={560}
									aria-valuenow={width}
									tabIndex={0}
									className="relative z-10 hidden w-px shrink-0 cursor-ew-resize bg-border hover:bg-accent focus-visible:outline-2 focus-visible:outline-border-focus @min-[740px]:block before:absolute before:inset-y-0 before:-mx-1 before:w-2"
									onDoubleClick={() => changeWidth(350)}
									onKeyDown={(event) => {
										if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
											event.preventDefault();
											changeWidth(listWidth.current + (event.key === "ArrowLeft" ? -24 : 24));
										}
									}}
									onMouseDown={(event) => {
										const initial = event.clientX;
										const old = listWidth.current;
										startDrag(event, {
											axis: "x",
											cursor: "ew-resize",
											onMove: (x) => changeWidth(old + x - initial),
										});
									}}
								/>
								<div
									ref={detailPane}
									tabIndex={-1}
									className={cn(
										"min-w-0 flex-1 overflow-auto bg-surface-0",
										narrowDetail && selectedId ? "block" : "hidden @min-[740px]:block",
									)}
								>
									{narrowDetail && (
										<div className="px-3 pt-2 @min-[740px]:hidden">
											<Button
												size="sm"
												variant="ghost"
												icon={<ArrowLeft size={14} aria-hidden />}
												onClick={showList}
											>
												Work list
											</Button>
										</div>
									)}
									{activeTab === "jira" && selectedId && (
										<Button
											size="sm"
											variant="ghost"
											className="m-2 hidden @min-[740px]:inline-flex"
											onClick={resetSelection}
										>
											Show full board
										</Button>
									)}
									{detail.isError && (
										<p role="alert" className="p-4 text-sm text-readable-status-orange">
											Could not refresh this item's details.{" "}
											<Button
												variant="ghost"
												size="sm"
												onClick={() => {
													void detail.refetch();
												}}
											>
												Retry
											</Button>
										</p>
									)}
									{detailData ? (
										<WorkItemDetail
											key={detailData.item.id}
											detail={detailData}
											profile={profile}
											paused={paused}
											prioritizeOwnBlocker={activeTab === "needs_you"}
											projects={projects}
											currentProjectId={currentProjectId}
											changed={changed}
											refreshItem={detail.refetch}
											onOpenTask={onOpenTask}
											onOpenItem={select}
											onSelectProject={onSelectProject}
											onOpenProfileSettings={onOpenProfileSettings}
											taskLabel={taskLabel}
											registerKeys={registerKeys}
											onInteract={acknowledgeDetail}
											startRequested={startRequest === detailData.item.id}
											onStartRequestConsumed={() => setStartRequest(null)}
										/>
									) : (
										!detail.isError && (
											<p className="p-4 text-sm text-readable-gray">
												{selectedId ? "Loading work item…" : "Select a work item to see its details."}
											</p>
										)
									)}
								</div>
							</>
						)}
					</div>
				</>
			)}
			{list.data?.cost && <WorkCostFooter cost={list.data.cost} />}
			{waiting && <NewWaitingDialog profileId={profileId} onClose={() => setWaiting(false)} onCreated={changed} />}
		</div>
	);
}
