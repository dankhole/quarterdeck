import {
	Activity,
	ChevronsDownUp,
	ChevronsUpDown,
	Download,
	PanelBottom,
	PanelRight,
	RefreshCw,
	Trash2,
	X,
} from "lucide-react";
import { type ReactElement, type MouseEvent as ReactMouseEvent, useId, useLayoutEffect, useRef, useState } from "react";
import {
	DiagnosticsCapture,
	DiagnosticsHealth,
	DiagnosticsSystem,
} from "@/components/diagnostics/diagnostics-inspection";
import { DiagnosticsTimeline } from "@/components/diagnostics/diagnostics-timeline";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import type {
	DiagnosticLevelFilter,
	DiagnosticSourceFilter,
	DiagnosticsTab,
	UseDiagnosticsResult,
} from "@/hooks/diagnostics";
import { useDiagnosticsDockLayout } from "@/hooks/diagnostics/use-diagnostics-dock-layout";
import { usePreferenceStorageEffect } from "@/hooks/settings/use-preference-storage-effect";
import { clampBetween } from "@/resize/resize-persistence";
import {
	loadResizePreference,
	persistResizePreference,
	type ResizeNumberPreference,
} from "@/resize/resize-preferences";
import type { SidebarId } from "@/resize/use-card-detail-layout";
import { useResizeDrag } from "@/resize/use-resize-drag";
import { LocalStorageKey } from "@/storage/local-storage-store";
import "@/styles/diagnostics.css";

const MIN_WIDTH = 380;
const MAX_WIDTH = 900;
const DEFAULT_WIDTH = 420;
const RESIZE_STEP = 24;

const WIDTH_PREFERENCE: ResizeNumberPreference = {
	key: LocalStorageKey.DiagnosticsPanelWidth,
	defaultValue: DEFAULT_WIDTH,
	normalize: (value) => clampBetween(value, MIN_WIDTH, MAX_WIDTH, true),
};

const TABS: Array<{ id: DiagnosticsTab; label: string }> = [
	{ id: "timeline", label: "Timeline" },
	{ id: "health", label: "Health" },
	{ id: "system", label: "System" },
	{ id: "capture", label: "Capture" },
];

interface DiagnosticsPanelProps {
	diagnostics: UseDiagnosticsResult;
	sidebar: SidebarId | null;
	embedded?: boolean;
}

const filterClass = "kb-toolbar-picker rounded border border-border bg-surface-2 px-1 py-0.5 text-xs text-text-primary";

export function DiagnosticsPanel({ diagnostics, sidebar, embedded = false }: DiagnosticsPanelProps): ReactElement {
	if (!embedded) return <DiagnosticsDrawer diagnostics={diagnostics} sidebar={sidebar} />;
	return (
		<div
			className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-dialog"
			data-testid="diagnostics-panel"
			data-diagnostics-embedded
		>
			<DiagnosticsContent diagnostics={diagnostics} />
		</div>
	);
}

function DiagnosticsDrawer({
	diagnostics,
	sidebar,
}: Pick<DiagnosticsPanelProps, "diagnostics" | "sidebar">): ReactElement {
	const [placement, setPlacement] = useState<"auto" | "right" | "expanded">("auto");
	const [preferredWidth, setPreferredWidth] = useState(() => loadResizePreference(WIDTH_PREFERENCE));
	const [draftWidth, setDraftWidth] = useState<number | null>(null);
	usePreferenceStorageEffect(WIDTH_PREFERENCE.key, () => setPreferredWidth(loadResizePreference(WIDTH_PREFERENCE)));
	const asideId = useId();
	const panelRef = useRef<HTMLDivElement>(null);
	const { widthBudget, hasTerminal, hasSplitTerminal } = useDiagnosticsDockLayout(panelRef, sidebar);
	const maxWidth = Math.min(widthBudget, MAX_WIDTH);
	const canDockRight = maxWidth >= MIN_WIDTH;
	const isExpanded = placement === "expanded";
	const dock = canDockRight && !isExpanded && (!hasTerminal || placement === "right") ? "right" : "bottom";
	const panelWidth = Math.min(draftWidth ?? preferredWidth, maxWidth);
	const { isDragging, startDrag, stopDrag } = useResizeDrag();
	const currentRightLimit = useRef<number | null>(null);
	useLayoutEffect(() => {
		currentRightLimit.current = dock === "right" ? maxWidth : null;
		if (dock === "bottom" && isDragging) {
			setDraftWidth(null);
			stopDrag();
		}
		if (placement === "right" && (!canDockRight || !hasTerminal)) setPlacement("auto");
	}, [dock, maxWidth, isDragging, stopDrag, placement, canDockRight, hasTerminal]);
	const saveWidth = (width: number) => setPreferredWidth(persistResizePreference(WIDTH_PREFERENCE, width));
	const saveResize = (requestedWidth: number) => {
		const width = clampBetween(requestedWidth, MIN_WIDTH, maxWidth, true);
		// A click or an unchanged resize against the current limit is not a new preference.
		if (width !== panelWidth) saveWidth(width);
	};
	const handleResizeMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
		if (event.button !== 0) return;
		const startX = event.clientX;
		const resizeTo = (pointerX: number) => panelWidth + startX - pointerX;
		startDrag(event, {
			axis: "x",
			cursor: "ew-resize",
			onMove: (pointerX) => setDraftWidth(Math.max(MIN_WIDTH, resizeTo(pointerX))),
			onEnd: (pointerX) => {
				setDraftWidth(null);
				const limit = currentRightLimit.current;
				if (limit === null) return;
				const startWidth = Math.min(panelWidth, limit);
				const width = clampBetween(resizeTo(pointerX), MIN_WIDTH, limit, true);
				if (width !== startWidth) saveWidth(width);
			},
		});
	};
	return (
		<div
			ref={panelRef}
			className={cn("flex shrink-0", dock === "right" && "h-full")}
			data-testid="diagnostics-panel"
			data-diagnostics-dock={dock}
			data-diagnostics-expanded={isExpanded}
			data-diagnostics-split-terminal={hasSplitTerminal ? "true" : undefined}
		>
			{dock === "right" && (
				<div
					role="separator"
					aria-orientation="vertical"
					aria-label="Resize diagnostics panel"
					aria-controls={asideId}
					aria-valuemin={MIN_WIDTH}
					aria-valuemax={maxWidth}
					aria-valuenow={panelWidth}
					aria-valuetext={`${panelWidth} pixels wide`}
					tabIndex={0}
					className={cn(
						"relative z-10 w-px shrink-0 cursor-ew-resize bg-border after:absolute after:inset-y-0 after:-inset-x-1 hover:bg-border-focus focus-visible:outline-2 focus-visible:outline-accent",
						isDragging && "bg-border-focus",
					)}
					onMouseDown={handleResizeMouseDown}
					onDoubleClick={() => saveWidth(DEFAULT_WIDTH)}
					onKeyDown={(event) => {
						if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
						if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
						event.preventDefault();
						event.stopPropagation();
						saveResize(panelWidth + (event.key === "ArrowLeft" ? RESIZE_STEP : -RESIZE_STEP));
					}}
				/>
			)}
			<aside
				id={asideId}
				aria-label="Diagnostics"
				className="flex h-full min-w-0 flex-col overflow-hidden bg-panel"
				style={{ width: dock === "right" ? panelWidth : "100%" }}
			>
				<DiagnosticsContent
					diagnostics={diagnostics}
					drawer={{
						isExpanded,
						toggleExpanded: () => setPlacement(isExpanded ? "auto" : "expanded"),
						dockToggle:
							hasTerminal && canDockRight
								? { dock, toggle: () => setPlacement(dock === "right" ? "auto" : "right") }
								: undefined,
					}}
				/>
			</aside>
		</div>
	);
}

function DiagnosticsContent({
	diagnostics,
	drawer,
}: {
	diagnostics: UseDiagnosticsResult;
	drawer?: {
		isExpanded: boolean;
		toggleExpanded: () => void;
		dockToggle?: { dock: "right" | "bottom"; toggle: () => void };
	};
}): ReactElement {
	const { activeTab, setActiveTab } = diagnostics;
	const status = `${diagnostics.state.connected ? "Connected" : "Offline"} · ${diagnostics.entryCount} records${
		diagnostics.state.pendingCount ? ` · ${diagnostics.state.pendingCount} pending` : ""
	}`;

	return (
		<>
			<header className="flex shrink-0 items-center gap-3 border-b border-border bg-chrome px-2 py-1">
				<div className="flex min-w-0 flex-1 items-center gap-2">
					<Activity
						size={14}
						aria-hidden
						className={cn("shrink-0", diagnostics.state.connected ? "text-status-green" : "text-status-red")}
					/>
					{drawer && <span className="text-xs font-ui text-text-primary">Diagnostics</span>}
					<span className="kb-meta-text min-w-0 truncate text-xs" title={status}>
						{status}
					</span>
				</div>
				<div className="flex shrink-0 items-center gap-0.5">
					{drawer?.dockToggle && (
						<Tooltip
							content={
								drawer.dockToggle.dock === "right"
									? "Dock below to keep the terminal wide"
									: "Dock right to give the workspace more height (narrows the terminal)"
							}
						>
							<Button
								variant="ghost"
								size="sm"
								className="pointer-coarse:h-11"
								icon={drawer.dockToggle.dock === "right" ? <PanelBottom size={14} /> : <PanelRight size={14} />}
								onClick={drawer.dockToggle.toggle}
							>
								{drawer.dockToggle.dock === "right" ? "Dock below" : "Dock right"}
							</Button>
						</Tooltip>
					)}
					{drawer && (
						<Tooltip
							content={
								drawer.isExpanded
									? "Restore compact Diagnostics"
									: "Expand below the workspace without narrowing it"
							}
						>
							<Button
								variant="ghost"
								size="sm"
								className="pointer-coarse:h-11"
								icon={drawer.isExpanded ? <ChevronsDownUp size={14} /> : <ChevronsUpDown size={14} />}
								onClick={drawer.toggleExpanded}
								aria-label={drawer.isExpanded ? "Collapse diagnostics" : "Expand diagnostics"}
							>
								{drawer.isExpanded ? "Collapse" : "Expand"}
							</Button>
						</Tooltip>
					)}
					<Tooltip content="Refresh health and subsystem snapshots">
						<Button
							variant="ghost"
							size="sm"
							icon={diagnostics.isRefreshing ? <Spinner size={13} /> : <RefreshCw size={14} />}
							disabled={!diagnostics.state.connected || diagnostics.isRefreshing}
							onClick={() => void diagnostics.refresh()}
							aria-label="Refresh diagnostics"
						/>
					</Tooltip>
					<Tooltip content="Export a diagnostic bundle">
						<Button
							variant="ghost"
							size="sm"
							icon={diagnostics.isExporting ? <Spinner size={13} /> : <Download size={14} />}
							disabled={!diagnostics.state.connected || diagnostics.isExporting}
							onClick={() => void diagnostics.exportBundle()}
							aria-label="Export diagnostics"
						/>
					</Tooltip>
					<Tooltip content="Clear this view (retained evidence is not deleted)">
						<Button
							variant="ghost"
							size="sm"
							icon={<Trash2 size={14} />}
							onClick={diagnostics.clearView}
							aria-label="Clear diagnostic view"
						/>
					</Tooltip>
					{drawer && (
						<Tooltip content="Close diagnostics">
							<Button
								variant="ghost"
								size="sm"
								icon={<X size={14} />}
								onClick={diagnostics.closePanel}
								aria-label="Close diagnostics"
							/>
						</Tooltip>
					)}
				</div>
			</header>
			<div className="flex shrink-0 items-center border-b border-border bg-surface-1/60 px-2 pt-1">
				{TABS.map((tab) => (
					<button
						key={tab.id}
						type="button"
						onClick={() => setActiveTab(tab.id)}
						className={cn(
							"border-b-2 px-2 py-1.5 text-xs transition-colors",
							activeTab === tab.id
								? "border-accent text-text-primary"
								: "border-transparent text-muted-label hover:text-text-primary",
						)}
					>
						{tab.label}
					</button>
				))}
			</div>
			{activeTab === "timeline" ? (
				<>
					<div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-surface-1/40 p-2">
						<select
							value={diagnostics.levelFilter}
							onChange={(event) => diagnostics.setLevelFilter(event.target.value as DiagnosticLevelFilter)}
							aria-label="Diagnostic level filter"
							className={filterClass}
						>
							<option value="all">All levels</option>
							<option value="debug">Debug+</option>
							<option value="info">Info+</option>
							<option value="warn">Warn+</option>
							<option value="error">Errors</option>
						</select>
						<select
							value={diagnostics.sourceFilter}
							onChange={(event) => diagnostics.setSourceFilter(event.target.value as DiagnosticSourceFilter)}
							aria-label="Diagnostic source filter"
							className={filterClass}
						>
							<option value="all">All sources</option>
							<option value="runtime">Runtime</option>
							<option value="browser">Browser</option>
							<option value="agent-lab">Agent lab</option>
						</select>
						<select
							value={diagnostics.nameFilter}
							onChange={(event) => diagnostics.setNameFilter(event.target.value)}
							aria-label="Diagnostic event filter"
							className={`${filterClass} min-w-0 max-w-44`}
						>
							<option value="">All events</option>
							{/* A clear or eviction can remove the last matching entry without changing the filter. */}
							{diagnostics.nameFilter && !diagnostics.availableNames.includes(diagnostics.nameFilter) && (
								<option value={diagnostics.nameFilter}>{diagnostics.nameFilter}</option>
							)}
							{diagnostics.availableNames.map((name) => (
								<option key={name} value={name}>
									{name}
								</option>
							))}
						</select>
						<input
							value={diagnostics.searchText}
							onChange={(event) => diagnostics.setSearchText(event.target.value)}
							placeholder="Search metadata…"
							aria-label="Search diagnostics"
							className="min-w-24 flex-1 rounded border border-border bg-surface-2 px-1.5 py-0.5 text-xs text-text-primary placeholder:text-readable-gray"
						/>
					</div>
					<DiagnosticsTimeline
						records={diagnostics.filteredEntries}
						emptyMessage={
							diagnostics.entryCount
								? "No diagnostic records match these filters."
								: "No records yet. The bounded flight recorder is always active; deeper debug events appear during a recording window."
						}
					/>
					<div className="flex shrink-0 items-center gap-2 border-t border-border bg-surface-1 px-2 py-1">
						<span className="text-[10px] text-muted-label">Console verbosity:</span>
						<select
							value={diagnostics.state.consoleLogLevel}
							onChange={(event) =>
								diagnostics.setConsoleLogLevel(
									event.target.value as UseDiagnosticsResult["state"]["consoleLogLevel"],
								)
							}
							aria-label="Console verbosity"
							className="kb-toolbar-picker rounded border border-border bg-surface-2 px-1 py-0.5 text-[11px] text-text-primary"
						>
							<option value="debug">Debug</option>
							<option value="info">Info</option>
							<option value="warn">Warn</option>
							<option value="error">Error</option>
						</select>
						<span className="text-[10px] text-readable-gray">
							This only changes terminal/browser console output.
						</span>
					</div>
				</>
			) : null}
			{activeTab === "health" ? <DiagnosticsHealth state={diagnostics.state} /> : null}
			{activeTab === "system" ? <DiagnosticsSystem state={diagnostics.state} /> : null}
			{activeTab === "capture" ? (
				<DiagnosticsCapture
					state={diagnostics.state}
					isExporting={diagnostics.isExporting}
					isChangingRecording={diagnostics.isChangingRecording}
					onExport={() => void diagnostics.exportBundle()}
					onStartRecording={() => void diagnostics.startDeepRecording()}
					onStopRecording={() => void diagnostics.stopDeepRecording()}
				/>
			) : null}
		</>
	);
}
