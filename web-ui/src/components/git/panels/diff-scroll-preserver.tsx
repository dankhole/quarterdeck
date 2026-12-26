import { Component, type ReactNode, type RefObject } from "react";
import { type DiffScrollLine, DiffScrollTargetContext } from "@/components/shared/diff-scroll-target";
import { relocateDiffLine } from "@/hooks/git/diff-line-anchor";
import { type DiffViewportSection, findDiffReadingRow, readDiffSectionGeometry } from "./diff-viewer-geometry";
import type { DiffViewMode, FileDiffGroup } from "./diff-viewer-utils";

type Position =
	| { kind: "line"; line: DiffScrollLine; source: string; top: number }
	| { kind: "header" | "footer"; top: number };

interface ScrollAnchor {
	path: string;
	position: Position;
	sectionTop: number;
	neighbors: { path: string; top: number }[];
}

interface Props {
	children: ReactNode;
	containerRef: RefObject<HTMLDivElement | null>;
	groups: FileDiffGroup[];
	getOrderedSections: (groups: FileDiffGroup[]) => readonly DiffViewportSection[];
	viewMode: DiffViewMode;
	scopeKey: string;
	selectedPath: string | null;
	/** Re-measure visibility after geometry changes and viewport restoration. */
	onLayoutChange?: () => void;
}

function sourceFor(group: FileDiffGroup | undefined, line: DiffScrollLine): string {
	const entry = group?.entries[0];
	return (line.side === "removed" ? entry?.oldText : entry?.newText) ?? "";
}

function readLine(row: HTMLElement, path: string): DiffScrollLine {
	return {
		path,
		side: row.dataset.diffSide === "removed" ? "removed" : "current",
		lineNumber: Number(row.dataset.diffLine),
	};
}

/**
 * React's snapshot phase is essential here: effect cleanup runs after child DOM
 * mutations. Capture code identity before commit, then restore its viewport
 * offset before paint. This owns presentation only, never review/session state.
 */
export class DiffScrollPreserver extends Component<Props> {
	private target: { current: DiffScrollLine | null } = { current: null };
	private anchor: ScrollAnchor | null = null;
	private pending: ScrollAnchor | null = null;
	private connectedScopeKey: string | null = null;
	private listeningContainer: HTMLDivElement | null = null;
	private mutations: MutationObserver | null = null;
	private resize: ResizeObserver | null = null;

	componentDidMount(): void {
		const container = this.props.containerRef.current;
		if (!container) return;
		this.listeningContainer = container;
		container.addEventListener("scroll", this.captureScrollPosition, { passive: true });
		this.mutations = new MutationObserver(this.onLayout);
		this.mutations.observe(container, { childList: true, subtree: true });
		if (typeof ResizeObserver !== "undefined") {
			this.resize = new ResizeObserver(this.onLayout);
		}
		this.observeSections();
		// Activity reconnects a retained review's effects when it is shown again.
		// Restore its last visible code position before capturing new geometry.
		if (this.anchor && this.connectedScopeKey === this.props.scopeKey) this.restore(this.anchor);
		this.connectedScopeKey = this.props.scopeKey;
		this.anchor = this.capture(this.props);
	}

	getSnapshotBeforeUpdate(previous: Props): ScrollAnchor | null {
		this.pending = null;
		this.target.current = null;
		// Explicit navigation and comparison/repository changes take precedence.
		if (previous.scopeKey !== this.props.scopeKey || previous.selectedPath !== this.props.selectedPath) {
			this.anchor = null;
			return null;
		}
		if (previous.groups === this.props.groups && previous.viewMode === this.props.viewMode) return null;
		const anchor = this.capture(previous);
		if (anchor?.position.kind === "line") {
			const { line, source } = anchor.position;
			const group = this.props.groups.find((entry) => entry.path === line.path);
			const nextSource = sourceFor(group, line);
			const nextLine = relocateDiffLine(source, nextSource, line.lineNumber);
			if (nextLine !== null) {
				let nextLocation = { ...line, lineNumber: nextLine };
				if (line.side === "removed") {
					// A previously deleted base line can reappear as current context.
					// Resolve that identity before falling back to other deleted rows.
					const currentSource = sourceFor(group, { ...line, side: "current" });
					const currentLine = relocateDiffLine(nextSource, currentSource, nextLine, "none");
					if (currentLine !== null) nextLocation = { ...line, side: "current", lineNumber: currentLine };
				}
				anchor.position = {
					...anchor.position,
					source: sourceFor(group, nextLocation),
					line: nextLocation,
				};
				this.target.current = anchor.position.line;
			} else {
				anchor.position = { kind: "header", top: anchor.sectionTop };
			}
		}
		this.pending = anchor;
		return anchor;
	}

	componentDidUpdate(previous: Props, _state: unknown, snapshot: ScrollAnchor | null): void {
		this.connectedScopeKey = this.props.scopeKey;
		if (snapshot) this.restore(snapshot);
		if (previous.groups !== this.props.groups) this.observeSections();
		// Navigation runs in the parent's layout effect. Do not seed a layout
		// anchor from its old viewport and replay it over that newer intent.
		if (
			!this.pending &&
			previous.scopeKey === this.props.scopeKey &&
			previous.selectedPath === this.props.selectedPath
		) {
			this.anchor = this.capture(this.props);
		}
	}

	componentWillUnmount(): void {
		this.listeningContainer?.removeEventListener("scroll", this.captureScrollPosition);
		this.listeningContainer = null;
		this.mutations?.disconnect();
		this.resize?.disconnect();
	}

	private observeSections(): void {
		if (!this.resize) return;
		this.resize.disconnect();
		for (const { element } of this.props.getOrderedSections(this.props.groups)) this.resize.observe(element);
	}

	/** Call after programmatic navigation too: layout observers can run before the native scroll event. */
	captureScrollPosition = (): void => {
		// Never replay a pending refresh over a newer user scroll/navigation.
		this.pending = null;
		this.target.current = null;
		// Capture synchronously: a child-only layout change can follow this
		// event before the next frame, with no parent snapshot phase.
		this.anchor = this.capture(this.props);
	};

	private onLayout = (): void => {
		const anchor = this.pending ?? this.anchor;
		if (anchor) this.restore(anchor);
		if (!this.pending) this.anchor = this.capture(this.props);
		this.props.onLayoutChange?.();
	};

	private capture({ containerRef, getOrderedSections, groups, viewMode }: Props): ScrollAnchor | null {
		const container = containerRef.current;
		if (!container || container.clientHeight === 0) return null;
		const top = container.getBoundingClientRect().top + container.clientTop;
		const allSections = getOrderedSections(groups);
		const { rectAt, findFirst } = readDiffSectionGeometry(allSections);
		const index = findFirst((rect) => rect.bottom > top);
		const section = allSections[index];
		if (!section) return null;
		const rect = rectAt(index);
		if (rect.top >= top + container.clientHeight) return null;
		const { path } = section.group;
		const sectionTop = rect.top - top;
		const header = section.element.querySelector<HTMLElement>(".kb-diff-file-header");
		let position: Position = { kind: "header", top: sectionTop };
		// File headers are sticky. Use their natural position inside the section,
		// not their pinned viewport rect, to distinguish header from code.
		if (header && rect.top + header.getBoundingClientRect().height <= top) {
			const row = findDiffReadingRow(section.element, viewMode, top);
			if (row) {
				const line = readLine(row.element, path);
				position = { kind: "line", line, source: sourceFor(section.group, line), top: row.rect.top - top };
			} else {
				position = { kind: "footer", top: rect.bottom - top };
			}
		}
		const neighbors = [index + 1, index - 1].flatMap((index) => {
			const neighbor = allSections[index];
			return neighbor ? [{ path: neighbor.group.path, top: rectAt(index).top - top }] : [];
		});
		return { path, position, sectionTop, neighbors };
	}

	private restore(anchor: ScrollAnchor): void {
		const container = this.props.containerRef.current;
		if (!container) return;
		const allSections = this.props.getOrderedSections(this.props.groups);
		const section = allSections.find(({ group }) => group.path === anchor.path)?.element;
		const viewportTop = container.getBoundingClientRect().top + container.clientTop;
		let nextTop: number | undefined;
		let previousTop = anchor.position.top;
		if (!section) {
			for (const neighbor of anchor.neighbors) {
				const element = allSections.find(({ group }) => group.path === neighbor.path)?.element;
				if (!element) continue;
				nextTop = element.getBoundingClientRect().top - viewportTop;
				previousTop = neighbor.top;
				break;
			}
		} else if (anchor.position.kind === "line") {
			const { line } = anchor.position;
			const rows = Array.from(section.querySelectorAll<HTMLElement>("[data-diff-line]")).filter(
				(row) => row.dataset.diffSide === line.side,
			);
			let row = rows.find((candidate) => Number(candidate.dataset.diffLine) === line.lineNumber);
			if (!row && section.querySelector('[data-diff-scroll-pending="true"]')) return;
			// If the code became collapsed context, retain the nearest visible line.
			row ??= rows.sort(
				(a, b) =>
					Math.abs(Number(a.dataset.diffLine) - line.lineNumber) -
					Math.abs(Number(b.dataset.diffLine) - line.lineNumber),
			)[0];
			if (row) nextTop = row.getBoundingClientRect().top - viewportTop;
			else {
				nextTop = section.getBoundingClientRect().top - viewportTop;
				previousTop = anchor.sectionTop;
			}
		} else {
			const rect = section.getBoundingClientRect();
			nextTop = (anchor.position.kind === "footer" ? rect.bottom : rect.top) - viewportTop;
		}
		if (nextTop !== undefined && Math.abs(nextTop - previousTop) > 0.5) {
			container.scrollTop += nextTop - previousTop;
		}
		this.pending = null;
		this.target.current = null;
	}

	render(): ReactNode {
		return (
			<DiffScrollTargetContext.Provider value={this.target}>{this.props.children}</DiffScrollTargetContext.Provider>
		);
	}
}
