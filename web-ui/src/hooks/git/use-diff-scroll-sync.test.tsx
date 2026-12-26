import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileDiffGroup } from "@/components/git/panels/diff-viewer-utils";
import { useDiffScrollSync } from "./use-diff-scroll-sync";

const groups: FileDiffGroup[] = Array.from({ length: 1000 }, (_, i) => ({
	path: `file-${i}.ts`,
	entries: [],
	added: 0,
	removed: 0,
}));

function Harness({
	scopeKey,
	chosenPath,
	onSelectedPathChange,
	onVisiblePathsChange,
}: {
	scopeKey: string;
	chosenPath?: string;
	onSelectedPathChange: (path: string) => void;
	onVisiblePathsChange: (paths: string[]) => void;
}) {
	const [selectedPath, setSelectedPath] = useState<string | null>(null);
	const { scrollContainerRef, sectionElementsRef, handleDiffScroll } = useDiffScrollSync({
		scopeKey,
		groupedByPath: groups,
		selectedPath: chosenPath ?? selectedPath,
		onSelectedPathChange: (path) => {
			setSelectedPath(path);
			onSelectedPathChange(path);
		},
		onVisiblePathsChange,
	});
	return (
		<div ref={scrollContainerRef} onScroll={handleDiffScroll}>
			{groups.map(({ path }, index) => (
				<section
					key={path}
					data-index={index}
					ref={(element) => {
						if (element) sectionElementsRef.current.set(path, element);
						else sectionElementsRef.current.delete(path);
					}}
				/>
			))}
		</div>
	);
}

function makeRect(top: number, height: number): DOMRect {
	return new DOMRect(0, top, 640, height);
}

describe("diff scroll synchronization", () => {
	let host: HTMLDivElement;
	let root: Root;
	let scrollport: HTMLElement;
	const onSelectedPathChange = vi.fn();
	const onVisiblePathsChange = vi.fn();
	const resizeObservers = new Map<Element, () => void>();

	function render(chosenPath?: string, scopeKey = "first") {
		act(() => root.render(<Harness {...{ scopeKey, chosenPath, onSelectedPathChange, onVisiblePathsChange }} />));
	}

	function flushFrame() {
		act(() => vi.advanceTimersToNextFrame());
	}

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.useFakeTimers({ toFake: ["Date", "requestAnimationFrame", "cancelAnimationFrame"] });
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(private callback: () => void) {}

				observe(target: Element) {
					resizeObservers.set(target, this.callback);
				}

				disconnect() {
					resizeObservers.clear();
				}
			},
		);
		onSelectedPathChange.mockClear();
		onVisiblePathsChange.mockClear();
		host = document.createElement("div");
		document.body.append(host);
		root = createRoot(host);
		render();
		scrollport = host.firstElementChild as HTMLElement;
		Object.defineProperties(scrollport, {
			clientHeight: { configurable: true, value: 240 },
			clientTop: { value: 1 },
		});
	});

	afterEach(() => {
		act(() => root.unmount());
		vi.useRealTimers();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		host.remove();
	});

	function mockGeometry() {
		const containerReads = vi.spyOn(scrollport, "getBoundingClientRect").mockReturnValue(makeRect(100, 240));
		const sectionReads = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
			this: HTMLElement,
		) {
			return makeRect(120 + Number(this.dataset.index) * 100 - scrollport.scrollTop, 80);
		});
		return { containerReads, sectionReads };
	}

	function scrollTo(top: number) {
		scrollport.scrollTop = top;
		scrollport.dispatchEvent(new Event("scroll"));
	}

	it("measures less than 30 sections once per frame for a 25-event burst among 1,000 files", () => {
		const { containerReads, sectionReads } = mockGeometry();
		flushFrame();
		onVisiblePathsChange.mockClear();
		containerReads.mockClear();
		sectionReads.mockClear();

		act(() => {
			for (let index = 876; index <= 900; index++) scrollTo(index * 100);
		});
		expect(sectionReads).not.toHaveBeenCalled();
		flushFrame();
		expect(containerReads).toHaveBeenCalledTimes(1);
		expect(sectionReads.mock.calls.length).toBeLessThan(30);
		expect(onSelectedPathChange.mock.calls).toEqual([["file-900.ts"]]);
		expect(onVisiblePathsChange.mock.calls).toEqual([[Array.from({ length: 10 }, (_, i) => `file-${896 + i}.ts`)]]);
		// A scroll-derived selection doesn't turn into file-header navigation.
		expect(scrollport.scrollTop).toBe(90000);

		act(() => scrollTo(100));
		flushFrame();
		expect(onSelectedPathChange).toHaveBeenLastCalledWith("file-1.ts");
	});

	it("reports newly visible files on viewport resize without changing selection", () => {
		mockGeometry();
		flushFrame();
		expect(onVisiblePathsChange).toHaveBeenLastCalledWith(Array.from({ length: 6 }, (_, i) => `file-${i}.ts`));
		Object.defineProperty(scrollport, "clientHeight", { value: 440 });
		resizeObservers.get(scrollport)?.();
		flushFrame();
		expect(onVisiblePathsChange).toHaveBeenLastCalledWith(Array.from({ length: 8 }, (_, i) => `file-${i}.ts`));
		expect(onSelectedPathChange).not.toHaveBeenCalled();
	});

	it("drops a pending scroll selection but still reports visibility after switching review scopes", () => {
		mockGeometry();
		flushFrame();
		onVisiblePathsChange.mockClear();
		act(() => scrollTo(12300));
		render(undefined, "other");
		flushFrame();
		expect(onSelectedPathChange).not.toHaveBeenCalled();
		expect(onVisiblePathsChange).toHaveBeenCalledExactlyOnceWith(
			Array.from({ length: 10 }, (_, index) => `file-${119 + index}.ts`),
		);
		act(() => scrollTo(12400));
		flushFrame();
		expect(onSelectedPathChange).toHaveBeenCalledExactlyOnceWith("file-124.ts");
	});

	it("gives explicit navigation precedence over a pending scroll without suppressing visible paths", () => {
		mockGeometry();
		flushFrame();
		act(() => scrollTo(12300));
		render("file-999.ts");
		expect(scrollport.scrollTop).toBe(99919);
		act(() => scrollport.dispatchEvent(new Event("scroll")));
		flushFrame();
		expect(onSelectedPathChange).not.toHaveBeenCalled();
		expect(onVisiblePathsChange).toHaveBeenLastCalledWith([
			"file-995.ts",
			"file-996.ts",
			"file-997.ts",
			"file-998.ts",
			"file-999.ts",
		]);
	});
});
