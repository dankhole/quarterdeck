import { useCallback, useLayoutEffect, useRef } from "react";

import type { DiffScrollPreserver } from "@/components/git/panels/diff-scroll-preserver";
import { type DiffViewportSection, getDiffViewportPaths } from "@/components/git/panels/diff-viewer-geometry";
import { type FileDiffGroup, getSectionTopWithinScrollContainer } from "@/components/git/panels/diff-viewer-utils";

const VISIBLE_DIFF_PATH_OVERSCAN_PX = 360;

export interface UseDiffScrollSyncOptions {
	scopeKey: string;
	groupedByPath: FileDiffGroup[];
	selectedPath: string | null;
	onSelectedPathChange: (path: string) => void;
	onVisiblePathsChange?: (paths: string[]) => void;
}

export interface UseDiffScrollSyncResult {
	scrollPreserverRef: React.RefObject<DiffScrollPreserver | null>;
	scrollContainerRef: React.RefObject<HTMLDivElement | null>;
	sectionElementsRef: React.RefObject<Map<string, HTMLElement>>;
	getOrderedSections: (groups: FileDiffGroup[]) => readonly DiffViewportSection[];
	handleDiffScroll: () => void;
	reportDiffLayoutChange: () => void;
	suppressScrollSyncUntilRef: React.RefObject<number>;
}

export function useDiffScrollSync({
	scopeKey,
	groupedByPath,
	selectedPath,
	onSelectedPathChange,
	onVisiblePathsChange,
}: UseDiffScrollSyncOptions): UseDiffScrollSyncResult {
	const scrollPreserverRef = useRef<DiffScrollPreserver>(null);
	const scrollContainerRef = useRef<HTMLDivElement>(null);
	const sectionElementsRef = useRef(new Map<string, HTMLElement>());
	const sectionIndexRef = useRef<{ groups: FileDiffGroup[]; sections: DiffViewportSection[] } | null>(null);
	const handledSelectionRef = useRef<string | null>(null);
	const scrollSyncSelectionRef = useRef<{ path: string; at: number } | null>(null);
	const suppressScrollSyncUntilRef = useRef(0);
	const programmaticScrollUntilRef = useRef(0);
	const lastReportedVisiblePathsRef = useRef<string[]>([]);
	const frameRef = useRef<number | null>(null);
	const selectionRequestedRef = useRef(false);
	const readViewportRef = useRef<((trackSelection: boolean) => void) | null>(null);

	const canSyncSelection = useCallback(() => {
		const now = Date.now();
		return now >= programmaticScrollUntilRef.current && now >= suppressScrollSyncUntilRef.current;
	}, []);

	const reportDiffLayoutChange = useCallback(() => {
		if (frameRef.current !== null || !readViewportRef.current) return;
		frameRef.current = window.requestAnimationFrame(() => {
			frameRef.current = null;
			const trackSelection = selectionRequestedRef.current && canSyncSelection();
			selectionRequestedRef.current = false;
			readViewportRef.current?.(trackSelection);
		});
	}, [canSyncSelection]);

	const handleDiffScroll = useCallback(() => {
		if (canSyncSelection()) selectionRequestedRef.current = true;
		reportDiffLayoutChange();
	}, [canSyncSelection, reportDiffLayoutChange]);

	const getOrderedSections = useCallback((groups: FileDiffGroup[]) => {
		if (sectionIndexRef.current?.groups !== groups) {
			// File groups and section topology have the same lifetime. This can
			// also be read by the preserver before commit using the old groups.
			const sections = groups.flatMap((group) => {
				const element = sectionElementsRef.current.get(group.path);
				return element ? [{ group, element }] : [];
			});
			sectionIndexRef.current = { groups, sections };
		}
		return sectionIndexRef.current.sections;
	}, []);

	useLayoutEffect(() => {
		readViewportRef.current = (trackSelection) => {
			const container = scrollContainerRef.current;
			if (!container || (!trackSelection && !onVisiblePathsChange)) return;
			const { activePath, visiblePaths } = getDiffViewportPaths(
				container,
				getOrderedSections(groupedByPath),
				trackSelection,
				onVisiblePathsChange ? VISIBLE_DIFF_PATH_OVERSCAN_PX : undefined,
			);
			if (activePath && activePath !== selectedPath) {
				scrollSyncSelectionRef.current = { path: activePath, at: Date.now() };
				onSelectedPathChange(activePath);
			}
			const previous = lastReportedVisiblePathsRef.current;
			if (
				onVisiblePathsChange &&
				(previous.length !== visiblePaths.length || previous.some((path, index) => path !== visiblePaths[index]))
			) {
				lastReportedVisiblePathsRef.current = visiblePaths;
				onVisiblePathsChange(visiblePaths);
			}
		};
	}, [getOrderedSections, groupedByPath, onSelectedPathChange, onVisiblePathsChange, selectedPath]);

	useLayoutEffect(() => {
		const container = scrollContainerRef.current;
		// Section layout and anchor restoration arrive via DiffScrollPreserver.
		// Watch the viewport itself too, since resizing need not change any section.
		const observer =
			container && typeof ResizeObserver !== "undefined" ? new ResizeObserver(reportDiffLayoutChange) : null;
		if (container) observer?.observe(container);
		return () => {
			observer?.disconnect();
			if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
			frameRef.current = null;
			selectionRequestedRef.current = false;
			sectionIndexRef.current = null;
			readViewportRef.current = null;
			programmaticScrollUntilRef.current = 0;
		};
	}, [reportDiffLayoutChange]);

	useLayoutEffect(() => {
		// Keep the pending frame for visibility, but never apply another review's scroll intent.
		selectionRequestedRef.current = false;
		scrollSyncSelectionRef.current = null;
		programmaticScrollUntilRef.current = 0;
		suppressScrollSyncUntilRef.current = 0;
	}, [scopeKey]);

	useLayoutEffect(() => {
		// A refresh or effect reconnection must not replay completed navigation.
		if (handledSelectionRef.current === selectedPath) return;
		const syncSelection = scrollSyncSelectionRef.current;
		scrollSyncSelectionRef.current = null;
		if (syncSelection && syncSelection.path === selectedPath && Date.now() - syncSelection.at < 150) {
			handledSelectionRef.current = selectedPath;
			return;
		}

		// The remembered selection can arrive before the first group list.
		handledSelectionRef.current = null;
		selectionRequestedRef.current = false;
		if (!selectedPath) return;
		const container = scrollContainerRef.current;
		const section = sectionElementsRef.current.get(selectedPath);
		if (!container || !section) return;
		handledSelectionRef.current = selectedPath;
		programmaticScrollUntilRef.current = Date.now() + 320;
		const marginTop = Number.parseFloat(window.getComputedStyle(section).marginTop) || 0;
		container.scrollTop = Math.max(0, getSectionTopWithinScrollContainer(container, section) - marginTop);
		scrollPreserverRef.current?.captureScrollPosition();
	}, [groupedByPath, selectedPath]);

	useLayoutEffect(() => {
		reportDiffLayoutChange();
	}, [groupedByPath, onVisiblePathsChange, reportDiffLayoutChange, selectedPath]);

	return {
		scrollPreserverRef,
		scrollContainerRef,
		sectionElementsRef,
		getOrderedSections,
		handleDiffScroll,
		reportDiffLayoutChange,
		suppressScrollSyncUntilRef,
	};
}
