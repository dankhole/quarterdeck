import { useCallback, useEffect, useRef } from "react";

import { type FileDiffGroup, getSectionTopWithinScrollContainer } from "@/components/git/panels/diff-viewer-utils";

export interface UseDiffScrollSyncOptions {
	groupedByPath: FileDiffGroup[];
	selectedPath: string | null;
	onSelectedPathChange: (path: string) => void;
}

export interface UseDiffScrollSyncResult {
	scrollContainerRef: React.RefObject<HTMLDivElement | null>;
	sectionElementsRef: React.MutableRefObject<Record<string, HTMLElement | null>>;
	handleDiffScroll: () => void;
	suppressScrollSyncUntilRef: React.MutableRefObject<number>;
}

export function useDiffScrollSync({
	groupedByPath,
	selectedPath,
	onSelectedPathChange,
}: UseDiffScrollSyncOptions): UseDiffScrollSyncResult {
	const scrollContainerRef = useRef<HTMLDivElement>(null);
	const sectionElementsRef = useRef<Record<string, HTMLElement | null>>({});
	const previousSelectedPath = useRef<string | null>(null);
	const scrollSyncSelectionRef = useRef<{ path: string; at: number } | null>(null);
	const suppressScrollSyncUntilRef = useRef(0);
	const programmaticScrollUntilRef = useRef(0);
	const programmaticScrollClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const resolveActivePath = useCallback((): string | null => {
		const container = scrollContainerRef.current;
		if (!container || groupedByPath.length === 0) {
			return null;
		}

		const probeOffset = container.scrollTop + 80;
		let activePath = groupedByPath[0]?.path ?? null;
		for (const group of groupedByPath) {
			const section = sectionElementsRef.current[group.path];
			if (!section) {
				continue;
			}
			if (getSectionTopWithinScrollContainer(container, section) <= probeOffset) {
				activePath = group.path;
				continue;
			}
			break;
		}

		return activePath;
	}, [groupedByPath]);

	const handleDiffScroll = useCallback(() => {
		if (Date.now() < programmaticScrollUntilRef.current) {
			return;
		}
		if (Date.now() < suppressScrollSyncUntilRef.current) {
			return;
		}
		const activePath = resolveActivePath();
		if (!activePath || activePath === selectedPath) {
			return;
		}

		scrollSyncSelectionRef.current = {
			path: activePath,
			at: Date.now(),
		};
		onSelectedPathChange(activePath);
	}, [onSelectedPathChange, resolveActivePath, selectedPath]);

	const scrollToPath = useCallback((path: string) => {
		const container = scrollContainerRef.current;
		const section = sectionElementsRef.current[path];
		if (!container || !section) {
			return;
		}
		programmaticScrollUntilRef.current = Date.now() + 320;
		if (programmaticScrollClearTimerRef.current) {
			clearTimeout(programmaticScrollClearTimerRef.current);
		}
		programmaticScrollClearTimerRef.current = setTimeout(() => {
			programmaticScrollUntilRef.current = 0;
			programmaticScrollClearTimerRef.current = null;
		}, 320);
		const sectionStyle = window.getComputedStyle(section);
		const marginTop = Number.parseFloat(sectionStyle.marginTop) || 0;
		const targetScrollTop = Math.max(0, getSectionTopWithinScrollContainer(container, section) - marginTop);
		container.scrollTop = targetScrollTop;
	}, []);

	useEffect(() => {
		return () => {
			if (programmaticScrollClearTimerRef.current) {
				clearTimeout(programmaticScrollClearTimerRef.current);
				programmaticScrollClearTimerRef.current = null;
			}
			programmaticScrollUntilRef.current = 0;
		};
	}, []);

	useEffect(() => {
		// Effect reconnection is not file navigation: keep the user's precise
		// position in the file when the retained review is shown again.
		if (previousSelectedPath.current === selectedPath) return;
		previousSelectedPath.current = selectedPath;
		if (!selectedPath) return;

		const syncSelection = scrollSyncSelectionRef.current;
		if (syncSelection && syncSelection.path === selectedPath && Date.now() - syncSelection.at < 150) {
			scrollSyncSelectionRef.current = null;
			return;
		}
		scrollSyncSelectionRef.current = null;
		scrollToPath(selectedPath);
	}, [scrollToPath, selectedPath]);

	return {
		scrollContainerRef,
		sectionElementsRef,
		handleDiffScroll,
		suppressScrollSyncUntilRef,
	};
}
