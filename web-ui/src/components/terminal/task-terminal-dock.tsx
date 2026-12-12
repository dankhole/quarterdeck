import { type ReactNode, type RefObject, useEffect } from "react";
import { cn } from "@/components/ui/cn";
import { MIN_BOTTOM_TERMINAL_PANE_HEIGHT } from "@/hooks/terminal/terminal-panels";
import { useResizeDrag } from "@/resize/use-resize-drag";

const DEFAULT_HEIGHT = 280;
const MAX_HEIGHT_RATIO = 0.65;
const RESIZE_STEP = 24;

/** The same viewer subtree fills the Git pin or docks below the agent; only its sizing changes. */
export function TaskTerminalDock({
	children,
	dockRef,
	pinned,
	expanded,
	preferredHeight,
	onHeightChange,
}: {
	children: ReactNode;
	dockRef: RefObject<HTMLDivElement | null>;
	pinned: boolean;
	expanded: boolean;
	preferredHeight?: number;
	onHeightChange: (height: number) => void;
}): React.ReactElement {
	const { isDragging, startDrag, stopDrag } = useResizeDrag();
	const resizable = !pinned && !expanded;
	const height = Math.max(MIN_BOTTOM_TERMINAL_PANE_HEIGHT, preferredHeight ?? DEFAULT_HEIGHT);
	useEffect(() => {
		if (!resizable && isDragging) stopDrag();
	}, [isDragging, resizable, stopDrag]);
	const resize = (requestedHeight: number) => {
		const available = dockRef.current?.parentElement?.clientHeight;
		if (!available) return;
		const max = Math.round(available * MAX_HEIGHT_RATIO);
		onHeightChange(Math.max(MIN_BOTTOM_TERMINAL_PANE_HEIGHT, Math.min(max, requestedHeight)));
	};

	return (
		<div
			ref={dockRef}
			className={cn(
				"flex min-h-0 min-w-0 flex-col",
				pinned
					? "flex-1"
					: expanded
						? "absolute inset-0 z-10"
						: "relative max-h-[65%] shrink-0 shadow-[0_-8px_24px_var(--color-divider)] shadow-divider/60",
				resizable && preferredHeight === undefined && "basis-[280px] max-[1000px]:basis-[250px]",
			)}
			style={resizable && preferredHeight !== undefined ? { flexBasis: height } : undefined}
		>
			{resizable ? (
				<div
					role="separator"
					aria-orientation="horizontal"
					aria-label="Resize terminal pane"
					aria-valuemin={MIN_BOTTOM_TERMINAL_PANE_HEIGHT}
					aria-valuemax={Math.max(height, typeof window === "undefined" ? height : window.innerHeight)}
					aria-valuenow={height}
					aria-valuetext={`${height} pixels preferred height`}
					tabIndex={0}
					className={cn(
						"relative z-10 h-px shrink-0 cursor-ns-resize bg-border-bright after:absolute after:inset-x-0 after:-inset-y-0.5 hover:bg-border-focus focus-visible:outline-2 focus-visible:outline-accent",
						isDragging && "bg-border-focus",
					)}
					onMouseDown={(event) => {
						const startY = event.clientY;
						const startHeight = dockRef.current?.offsetHeight ?? height;
						startDrag(event, {
							axis: "y",
							cursor: "ns-resize",
							onMove: (y) => resize(startHeight + startY - y),
						});
					}}
					onDoubleClick={() => resize(DEFAULT_HEIGHT)}
					onKeyDown={(event) => {
						if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
						event.preventDefault();
						const visibleHeight = dockRef.current?.offsetHeight || height;
						resize(visibleHeight + (event.key === "ArrowUp" ? RESIZE_STEP : -RESIZE_STEP));
					}}
				/>
			) : null}
			{children}
		</div>
	);
}
