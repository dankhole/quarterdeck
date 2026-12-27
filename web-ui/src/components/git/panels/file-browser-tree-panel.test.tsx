import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { FileTreeDirectoryPages } from "@/hooks/git/file-tree-pages";
import { useFileBrowserData } from "@/hooks/git/use-file-browser-data";
import type { RuntimeListFilesRequest, RuntimeListFilesResponse } from "@/runtime/types";
import { fileTreePage } from "@/test-utils/file-tree";
import { FileBrowserTreePanel } from "./file-browser-tree-panel";

const query = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/trpc-client", () => ({ getRuntimeTrpcClient: () => ({ project: { listFiles: { query } } }) }));
// jsdom has no scroll geometry. Keep the real panel, rendering its complete virtual projection.
vi.mock("@tanstack/react-virtual", () => ({
	useVirtualizer: ({ count }: { count: number }) => ({
		getTotalSize: () => count * 28,
		getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, start: index * 28 })),
	}),
}));

function Harness() {
	const data = useFileBrowserData({ projectId: "panel-project", taskId: null });
	const [expanded, setExpanded] = useState(new Set<string>());
	useEffect(() => data.setExpandedDirectories(expanded), [expanded, data.setExpandedDirectories]);
	return (
		<FileBrowserTreePanel
			files={data.files}
			directories={data.directories}
			selectedPath={null}
			onSelectPath={() => {}}
			expandedDirs={expanded}
			onExpandedDirsChange={setExpanded}
			directoryPages={data.directoryPages}
			onLoadDirectory={data.loadDirectory}
		/>
	);
}

describe("FileBrowserTreePanel", () => {
	let root: Root;
	let container: HTMLDivElement;
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		query.mockReset();
	});
	afterEach(async () => {
		await act(async () => root.unmount());
		container.remove();
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});
	const button = (label: string) => {
		const found = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
		if (!found) throw new Error(`Missing ${label}`);
		return found;
	};
	async function selectTreeAction(name: string) {
		await act(async () => {
			button("File tree actions").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
			(element) => element.textContent?.trim() === name,
		);
		expect(item).toBeDefined();
		await act(async () => item?.click());
	}

	it("keeps the tree toggle, filter and create actions in the same header", async () => {
		const create = vi.fn();
		await act(async () =>
			root.render(
				<TooltipProvider>
					<FileBrowserTreePanel
						treeToggle={<button type="button" aria-label="Hide file tree" />}
						files={[]}
						selectedPath={null}
						onSelectPath={() => {}}
						expandedDirs={new Set()}
						onExpandedDirsChange={() => {}}
						directoryPages={{}}
						onLoadDirectory={async () => null}
						onCreateEntry={create}
					/>
				</TooltipProvider>,
			),
		);
		const header = button("Hide file tree").parentElement;
		expect(header?.querySelector('input[aria-label="Filter loaded files"]')).toBeInstanceOf(HTMLInputElement);
		expect(button("New file").parentElement).toBe(header);
		expect(button("New folder").parentElement).toBe(header);
		await act(async () => button("New folder").click());
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain("Create folder");
		const path = dialog?.querySelector<HTMLInputElement>('input[name="workdir-entry-path"]');
		expect(path?.labels?.[0]?.textContent).toBe("Path");
		expect(path?.classList.contains("font-mono")).toBe(true);
		expect(document.activeElement).toBe(path);
	});

	it("renders root continuation and retained retry error without a generated-worktrees control", async () => {
		const load = vi.fn();
		const render = async (pages: FileTreeDirectoryPages) =>
			act(async () =>
				root.render(
					<TooltipProvider>
						<FileBrowserTreePanel
							files={[]}
							selectedPath={null}
							onSelectPath={() => {}}
							expandedDirs={new Set()}
							onExpandedDirsChange={() => {}}
							directoryPages={pages}
							onLoadDirectory={load}
						/>
					</TooltipProvider>,
				),
			);
		await render({ "": { data: fileTreePage({ nextCursor: "more" }), loading: false, error: null } });
		expect(container.textContent).not.toContain("No files");
		await act(async () => button("Load more root").click());
		expect(load).toHaveBeenCalledWith("", true);
		expect(container.querySelector('input[type="checkbox"]')).toBeNull();
		expect(container.textContent).not.toContain("Show generated worktrees");
		await render({ "": { data: null, loading: true, error: new Error("offline") } });
		expect(container.textContent).toContain("offline");
		expect(button("Retry root").disabled).toBe(true);
		await render({ "": { data: null, loading: false, error: new Error("offline") } });
		await act(async () => button("Retry root").click());
		expect(load).toHaveBeenLastCalledWith("", false);
	});
	it("acts on Load more during polling and coalesces repeated activations", async () => {
		vi.useFakeTimers();
		let finishPoll!: (page: RuntimeListFilesResponse) => void;
		query
			.mockResolvedValueOnce(fileTreePage({ files: ["old.ts"], nextCursor: "old2" }))
			.mockReturnValueOnce(
				new Promise<RuntimeListFilesResponse>((resolve) => {
					finishPoll = resolve;
				}),
			)
			.mockResolvedValueOnce(fileTreePage({ snapshotId: "new", files: ["more.ts"], nextCursor: "new3" }));
		await act(async () =>
			root.render(
				<TooltipProvider>
					<Harness />
				</TooltipProvider>,
			),
		);
		await act(async () => vi.advanceTimersByTimeAsync(5_000));
		const more = button("Load more root");
		expect(more.getAttribute("aria-disabled")).toBe("false");
		more.focus();
		await act(async () => {
			more.click();
			more.click();
		});
		expect(more.getAttribute("aria-disabled")).toBe("true");
		expect(query).toHaveBeenCalledTimes(2);
		await act(async () => finishPoll(fileTreePage({ snapshotId: "new", files: ["fresh.ts"], nextCursor: "new2" })));
		expect(query).toHaveBeenCalledTimes(3);
		expect(query.mock.lastCall?.[0]).toMatchObject({ directory: "", cursor: "new2" });
		expect(container.textContent).toContain("more.ts");
		expect(container.textContent).not.toContain("old.ts");
		expect(button("Load more root")).toBe(more);
		expect(document.activeElement).toBe(more);
		expect(more.getAttribute("aria-disabled")).toBe("false");
	});

	it("filters loaded paths without fetching and expand-loaded never recursively floods new directories", async () => {
		vi.useFakeTimers();
		query.mockImplementation(async ({ directory = "" }: RuntimeListFilesRequest) =>
			fileTreePage({
				directory,
				snapshotId: directory || "root",
				directories: [directory ? `${directory}/nested` : "src"],
				files: directory ? [`${directory}/needle.ts`] : [],
			}),
		);
		await act(async () =>
			root.render(
				<TooltipProvider>
					<Harness />
				</TooltipProvider>,
			),
		);
		await selectTreeAction("Expand loaded folders");
		expect(query.mock.calls.map(([request]) => request.directory)).toEqual(["", "src"]);
		const input = container.querySelector<HTMLInputElement>('input[aria-label="Filter loaded files"]')!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "nested");
			input.dispatchEvent(new Event("input", { bubbles: true }));
			await vi.advanceTimersByTimeAsync(200);
		});
		expect(query).toHaveBeenCalledTimes(2);
		expect(container.textContent).toContain("nested");
		await selectTreeAction("Expand loaded folders");
		expect(query.mock.calls.map(([request]) => request.directory)).toEqual(["", "src", "src/nested"]);
		expect(query).not.toHaveBeenCalledWith(expect.objectContaining({ directory: "src/nested/nested" }));
	});
	it("offers Find in project for a settled filter miss, even with more root results available", async () => {
		vi.useFakeTimers();
		const openFinder = vi.fn();
		const selectPath = vi.fn();
		const load = vi.fn();
		await act(async () =>
			root.render(
				<TooltipProvider>
					<FileBrowserTreePanel
						files={["src/loaded.ts"]}
						selectedPath="src/loaded.ts"
						onSelectPath={selectPath}
						onFindInProject={openFinder}
						expandedDirs={new Set()}
						onExpandedDirsChange={() => {}}
						directoryPages={{ "": { data: fileTreePage({ nextCursor: "more" }), loading: false, error: null } }}
						onLoadDirectory={load}
					/>
				</TooltipProvider>,
			),
		);
		const input = container.querySelector<HTMLInputElement>('input[aria-label="Filter loaded files"]')!;
		const findAction = () => container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]');
		expect(findAction()).toBeNull();
		const filter = async (value: string) => {
			await act(async () => {
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
			await act(async () => vi.advanceTimersByTimeAsync(200));
		};
		await filter("Another.ts");
		expect(container.textContent).toContain("No matching loaded files");
		expect(button("Load more root")).toBeDefined();
		const action = findAction()!;
		expect(action.textContent).toBe("Find in project");
		action.focus();
		expect(document.activeElement).toBe(action);
		await act(async () => action.click());
		expect(openFinder).toHaveBeenCalledWith("Another.ts", action);
		expect(input.value).toBe("Another.ts");
		expect(selectPath).not.toHaveBeenCalled();
		expect(load).not.toHaveBeenCalled();
		await filter("loaded.ts");
		expect(findAction()).toBeNull();
		expect(container.querySelector('[aria-current="true"]')?.textContent).toContain("loaded.ts");
	});

	it("does not add or replace directory status rows during background refresh", async () => {
		const render = async (loading: boolean, nextCursor: string | null = null) =>
			act(async () =>
				root.render(
					<TooltipProvider>
						<FileBrowserTreePanel
							files={["src/file"]}
							directories={["src"]}
							selectedPath={null}
							onSelectPath={() => {}}
							expandedDirs={new Set(["src"])}
							onExpandedDirsChange={() => {}}
							directoryPages={{
								"": { data: fileTreePage({ directories: ["src"] }), loading, error: null },
								src: {
									data: fileTreePage({ directory: "src", files: ["src/file"], nextCursor }),
									loading,
									error: null,
								},
							}}
							onLoadDirectory={async () => null}
						/>
					</TooltipProvider>,
				),
			);
		await render(false);
		const height = container.querySelector(".relative.w-full")?.getAttribute("style");
		await render(true);
		expect(container.querySelector(".relative.w-full")?.getAttribute("style")).toBe(height);
		expect(container.textContent).not.toContain("Loading");
		await render(false, "more");
		const continuationHeight = container.querySelector(".relative.w-full")?.getAttribute("style");
		await render(true, "more");
		expect(container.querySelector(".relative.w-full")?.getAttribute("style")).toBe(continuationHeight);
		expect(button("Load more src")).toBeDefined();
		expect(container.textContent).not.toContain("Loading");
	});
});
