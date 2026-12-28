import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { FileFinderOverlay } from "./file-finder-overlay";
import { TextSearchOverlay } from "./text-search-overlay";

let release!: () => void;
const pending = new Promise<void>((resolve) => {
	release = resolve;
});
const load = vi.fn(() => pending);
const editor = vi.fn(({ path }: { path: string }) => <pre>{path}</pre>);
vi.mock("./search-preview-editor", async () => {
	await load();
	return { SearchPreviewEditor: editor };
});
vi.mock("@/utils/react-use", async (original) => ({
	...(await original<Record<string, unknown>>()),
	useMeasure: () => [null, { width: 800 }],
}));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({
		project: {
			getFileContent: { query: async () => ({ content: "needle" }) },
			searchFiles: { query: async () => ({ files: [{ name: "a.ts", path: "a.ts" }] }) },
			searchText: {
				query: async ({ query, ref }: { query: string; ref: string }) => ({
					files: [{ path: `${ref}.ts`, matches: [{ line: 1, content: query }] }],
					totalMatches: 1,
				}),
			},
		},
	}),
}));

const onSelect = vi.fn();
function Fixture({ revision }: { revision?: string }) {
	const [open, setOpen] = useState(true);
	const Overlay = revision ? TextSearchOverlay : FileFinderOverlay;
	return open ? (
		<Overlay
			projectId="p"
			searchScope={{ taskId: null, ref: revision }}
			workspaceLabel="Project files"
			onSelect={(...args) => {
				onSelect(...args);
				setOpen(false);
			}}
			onDismiss={() => setOpen(false)}
		/>
	) : null;
}

async function type(input: HTMLInputElement, value: string) {
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
}
function key(input: HTMLInputElement, key: string) {
	return act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
}

it("keeps both searches interactive across dismissal and scope changes during one cold preview import", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	const opener = document.body.appendChild(document.createElement("button"));
	const scroll = HTMLElement.prototype.scrollIntoView;
	HTMLElement.prototype.scrollIntoView = vi.fn();
	try {
		opener.focus();
		await act(async () => root.render(<Fixture key="files" />));
		const files = container.querySelector("input")!;
		expect(document.activeElement).toBe(files);
		expect(load).not.toHaveBeenCalled();
		await type(files, "ts");
		await act(async () => vi.advanceTimersByTimeAsync(150));
		await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
		expect(container.querySelector(".kb-search-preview")?.textContent).toContain("Loading Search preview");
		await key(files, "Enter");
		expect(onSelect).toHaveBeenCalledWith("a.ts");
		expect(container.querySelector('[role="dialog"]')).toBeNull();
		await act(async () => vi.advanceTimersByTimeAsync(0));
		expect(document.activeElement).toBe(opener);
		await act(async () => root.render(<Fixture key="escape" />));
		await key(container.querySelector("input")!, "Escape");
		await act(async () => vi.advanceTimersByTimeAsync(0));
		expect(container.querySelector('[role="dialog"]')).toBeNull();
		expect(document.activeElement).toBe(opener);

		for (const revision of ["old", "current"]) {
			await act(async () => root.render(<Fixture key="text" revision={revision} />));
			const text = container.querySelector("input")!;
			expect(text.value).toBe("");
			await type(text, "needle");
			await key(text, "Enter");
			await key(text, "ArrowDown");
			expect(container.querySelector('[aria-selected="true"]')?.id).toBe(text.getAttribute("aria-activedescendant"));
			expect(document.activeElement).toBe(text);
		}
		expect(editor).not.toHaveBeenCalled();
		const current = container.querySelector("input");
		await act(async () => {
			release();
			await vi.dynamicImportSettled();
		});
		expect(editor.mock.calls.map(([props]) => props.path)).toEqual(["current.ts"]);
		expect(document.activeElement).toBe(current);
		await key(current!, "Enter");
		expect(onSelect).toHaveBeenLastCalledWith("current.ts", 1);
		expect(container.querySelector('[role="dialog"]')).toBeNull();
	} finally {
		release();
		await act(async () => root.unmount());
		container.remove();
		opener.remove();
		HTMLElement.prototype.scrollIntoView = scroll;
		vi.useRealTimers();
		vi.unstubAllGlobals();
	}
});
