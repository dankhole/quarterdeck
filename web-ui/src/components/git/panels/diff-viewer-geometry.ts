import type { DiffViewMode, FileDiffGroup } from "./diff-viewer-utils";

export interface DiffViewportSection {
	group: FileDiffGroup;
	element: HTMLElement;
}

function findFirstMatchingIndex(length: number, matches: (index: number) => boolean, start = 0): number {
	let low = start;
	let high = length;
	while (low < high) {
		const mid = low + Math.floor((high - low) / 2);
		if (matches(mid)) high = mid;
		else low = mid + 1;
	}
	return low;
}

export function readDiffSectionGeometry(sections: readonly DiffViewportSection[]) {
	const measured = new Map<number, DOMRect>();
	function rectAt(index: number): DOMRect {
		let rect = measured.get(index);
		if (!rect) {
			rect = sections[index]!.element.getBoundingClientRect();
			measured.set(index, rect);
		}
		return rect;
	}

	// Search ordinary section blocks, not sticky headers. Both edges are
	// ordered. Geometry is fresh for each capture, including before a commit.
	return {
		rectAt,
		findFirst: (matches: (rect: DOMRect) => boolean) =>
			findFirstMatchingIndex(sections.length, (index) => matches(rectAt(index))),
	};
}

export function getDiffViewportPaths(
	container: HTMLElement,
	sections: readonly DiffViewportSection[],
	trackSelection: boolean,
	visibleOverscanPx: number | undefined,
): { activePath: string | null; visiblePaths: string[] } {
	const bounds = container.getBoundingClientRect();
	const { rectAt, findFirst } = readDiffSectionGeometry(sections);
	let activePath = null;
	if (trackSelection) {
		const probe = bounds.top + container.clientTop + 80;
		const next = findFirst((rect) => rect.top > probe);
		activePath = sections[Math.max(0, next - 1)]?.group.path ?? null;
	}

	const visiblePaths: string[] = [];
	const viewportHeight = container.clientHeight || Math.max(0, bounds.height);
	if (visibleOverscanPx !== undefined && viewportHeight > 0) {
		const visibleTop = bounds.top - visibleOverscanPx;
		const visibleBottom = bounds.top + viewportHeight + visibleOverscanPx;
		const first = findFirst((rect) => rect.bottom >= visibleTop);
		for (let index = first; index < sections.length && rectAt(index).top <= visibleBottom; index++) {
			visiblePaths.push(sections[index]!.group.path);
		}
	}
	return { activePath, visiblePaths };
}

interface MeasuredRow {
	element: HTMLElement;
	rect: DOMRect;
}

export function findDiffReadingRow(
	section: HTMLElement,
	viewMode: DiffViewMode,
	viewportTop: number,
): MeasuredRow | null {
	if (viewMode === "split") {
		// Binary-search the full-width, stacked grid rows, not their cells:
		// side-by-side cells can have different bottoms when either wraps.
		const gridRows = section.getElementsByClassName("kb-diff-split-grid-row");
		const first = findFirstMatchingIndex(
			gridRows.length,
			(index) => gridRows[index]!.getBoundingClientRect().bottom > viewportTop,
		);
		for (let index = first; index < gridRows.length; index++) {
			let firstCell: MeasuredRow | null = null;
			for (const element of gridRows[index]!.querySelectorAll<HTMLElement>("[data-diff-line]")) {
				const rect = element.getBoundingClientRect();
				if (rect.bottom <= viewportTop) continue;
				firstCell ??= { element, rect };
				if (element.dataset.diffSide === "current" && rect.top === firstCell.rect.top) return { element, rect };
			}
			if (firstCell) return firstCell;
		}
		return null;
	}

	// Unified and resulting code rows are in a single flow. Closed resulting
	// deletion anchors are zero-height boxes in that flow, not display:none.
	// Deferred placeholders have no line nodes until they mount.
	const rows = section.querySelectorAll<HTMLElement>("[data-diff-line]");
	const first = findFirstMatchingIndex(
		rows.length,
		(index) => rows[index]!.getBoundingClientRect().bottom > viewportTop,
	);
	const element = rows[first];
	if (!element) return null;
	const rect = element.getBoundingClientRect();
	if (rect.height === 0 && element.dataset.diffSide === "removed") {
		// A run of removed markers may share its top with the current line.
		// The only possible current row at that Y is last: it has positive height.
		const end = findFirstMatchingIndex(
			rows.length,
			(index) => rows[index]!.getBoundingClientRect().top > rect.top,
			first + 1,
		);
		const last = rows[end - 1]!;
		if (last.dataset.diffSide === "current") return { element: last, rect: last.getBoundingClientRect() };
	}
	return { element, rect };
}
