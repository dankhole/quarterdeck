import { act, forwardRef, useImperativeHandle } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FileEditorPanel } from "@/components/git/panels/file-editor-panel";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { FileEditorDiscardPrompt } from "@/hooks/git";
import type { FileEditorAutosaveMode, FileEditorTab } from "@/hooks/git/file-editor-workspace";
import { browserHostIntegrations } from "@/runtime/browser-host-integrations";
import { setCardListDisplay } from "@/theme/card-list-display";

const sourceEditorRenderMock = vi.hoisted(() => vi.fn());
const sourceEditorOpenSearchPanelMock = vi.hoisted(() => vi.fn());
const showAppToastMock = vi.hoisted(() => vi.fn());

vi.mock("@/components/app-toaster", () => ({
	showAppToast: showAppToastMock,
}));

vi.mock("@/components/editor/source-editor", () => ({
	SourceEditor: forwardRef<
		{ openSearchPanel: () => void; focus: () => void },
		{
			path: string;
			value: string;
			readOnly: boolean;
			onChange: (value: string) => void;
			onSave?: () => void;
		}
	>(function SourceEditorMock(props, ref) {
		useImperativeHandle(ref, () => ({
			openSearchPanel: sourceEditorOpenSearchPanelMock,
			focus: vi.fn(),
		}));
		sourceEditorRenderMock(props);
		return (
			<textarea
				aria-label={`${props.path} source editor`}
				data-testid="source-editor"
				readOnly={props.readOnly}
				value={props.value}
				onChange={(event) => props.onChange(event.currentTarget.value)}
				onKeyDown={(event) => {
					if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
						event.preventDefault();
						props.onSave?.();
					}
				}}
			/>
		);
	}),
}));

function createTab(path: string, value: string): FileEditorTab {
	return {
		instanceId: path,
		revision: 0,
		path,
		value,
		savedValue: value,
		contentHash: `hash-${path}`,
		language: "typescript",
		binary: false,
		truncated: false,
		editable: true,
		editBlockedReason: null,
		size: value.length,
		isSaving: false,
		error: null,
	};
}

describe("FileEditorPanel", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;
	let originalClipboard: Clipboard | undefined;
	let clipboardWriteText: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		browserHostIntegrations.configureCapabilities({ nativeUiAvailable: true, hostIntegrationMode: "native" });
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		localStorage.clear();
		sourceEditorRenderMock.mockReset();
		sourceEditorOpenSearchPanelMock.mockReset();
		showAppToastMock.mockReset();
		clipboardWriteText = vi.fn().mockResolvedValue(undefined);
		originalClipboard = navigator.clipboard;
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText: clipboardWriteText },
		});
	});

	afterEach(() => {
		browserHostIntegrations.configureCapabilities({ nativeUiAvailable: false, hostIntegrationMode: "unavailable" });
		act(() => {
			root.unmount();
		});
		container.remove();
		localStorage.clear();
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: originalClipboard,
		});
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	async function renderPanel(input: {
		tabs?: readonly FileEditorTab[];
		activeTab?: FileEditorTab | null;
		activePath?: string | null;
		isLoading?: boolean;
		isActiveTabDirty?: boolean;
		onReloadActiveTab?: () => Promise<void>;
		onSaveActiveTab?: () => Promise<void>;
		onCloseTab?: (path: string) => void;
		onCloseAllTabs?: () => void;
		onSaveAllTabs?: () => Promise<void>;
		hasDirtyTabs?: boolean;
		discardPrompt?: FileEditorDiscardPrompt | null;
		autosaveMode?: FileEditorAutosaveMode;
		onAutosaveFocusChange?: () => void;
	}): Promise<void> {
		const activeTab =
			input.activeTab === undefined ? createTab("src/example.ts", "const one = 1;\n") : input.activeTab;
		const tabs = input.tabs ?? (activeTab ? [activeTab] : []);
		await act(async () => {
			root.render(
				<TooltipProvider>
					<FileEditorPanel
						tabs={tabs}
						activeTab={activeTab}
						activePath={input.activePath ?? activeTab?.path ?? null}
						isLoading={input.isLoading ?? false}
						isError={false}
						isReadOnly={false}
						canEditActiveTab={activeTab?.editable ?? false}
						isActiveTabDirty={input.isActiveTabDirty ?? false}
						hasDirtyTabs={input.hasDirtyTabs ?? false}
						discardPrompt={input.discardPrompt ?? null}
						autosaveMode={input.autosaveMode ?? "off"}
						onSelectTab={() => {}}
						onCloseTab={input.onCloseTab ?? (() => {})}
						onChangeActiveContent={() => {}}
						onSaveActiveTab={input.onSaveActiveTab ?? (async () => {})}
						onSaveAllTabs={input.onSaveAllTabs ?? (async () => {})}
						onCloseAllTabs={input.onCloseAllTabs ?? (() => {})}
						onAutosaveFocusChange={input.onAutosaveFocusChange ?? (() => {})}
						onReloadActiveTab={input.onReloadActiveTab ?? (async () => {})}
						onCancelDiscardPrompt={() => {}}
						onConfirmDiscardPrompt={async () => {}}
					/>
				</TooltipProvider>,
			);
		});
	}

	async function openEditorMenu() {
		const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Editor actions"]');
		expect(trigger).not.toBeNull();
		await act(async () => {
			trigger?.focus();
			trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(trigger?.getAttribute("aria-expanded")).toBe("true");
	}

	function menuItem(name: string): HTMLElement {
		const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
			(node) => node.textContent?.trim() === name,
		);
		if (!item) throw new Error(`Missing menu item: ${name}`);
		return item;
	}

	it.each([
		{ path: "Dockerfile", language: "bash" },
		{ path: "styles/theme.scss", language: "css" },
	])("uses filename detection instead of the coarse $language hint for $path", async ({ path, language }) => {
		await renderPanel({ activeTab: { ...createTab(path, "example"), language } });
		expect(sourceEditorRenderMock).toHaveBeenLastCalledWith(expect.objectContaining({ path, language: "" }));
	});

	it("copies the active tab content from the editor actions menu", async () => {
		const content = "const one = 1;\n";

		await renderPanel({ activeTab: createTab("src/example.ts", content) });

		await openEditorMenu();
		await act(async () => menuItem("Copy file contents").click());

		expect(clipboardWriteText).toHaveBeenCalledWith(content);
		expect(showAppToastMock).toHaveBeenCalledWith({
			intent: "success",
			message: "File contents copied to clipboard",
		});
	});

	it("closes file tabs on middle mouse click", async () => {
		const onCloseTab = vi.fn();
		const first = createTab("src/first.ts", "const first = 1;\n");
		const second = createTab("src/second.ts", "const second = 2;\n");

		await renderPanel({
			tabs: [first, second],
			activeTab: first,
			activePath: first.path,
			onCloseTab,
		});

		const secondTabButton = Array.from(container.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("second.ts"),
		);
		expect(secondTabButton).toBeInstanceOf(HTMLButtonElement);
		const tabRoot = secondTabButton?.parentElement;
		expect(tabRoot).toBeInstanceOf(HTMLDivElement);

		await act(async () => {
			tabRoot?.dispatchEvent(new MouseEvent("mousedown", { button: 1, bubbles: true, cancelable: true }));
			tabRoot?.dispatchEvent(new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
		});

		expect(onCloseTab).toHaveBeenCalledWith("src/second.ts");
	});

	it("opens active file find and replace from the toolbar", async () => {
		await renderPanel({});

		const findButton = container.querySelector('button[aria-label="Find and replace in file"]');
		expect(findButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			(findButton as HTMLButtonElement).click();
		});

		expect(sourceEditorOpenSearchPanelMock).toHaveBeenCalledTimes(1);
	});

	it("runs save all and close all from the editor actions menu", async () => {
		const onSaveAllTabs = vi.fn().mockResolvedValue(undefined);
		const onCloseAllTabs = vi.fn();

		await renderPanel({ hasDirtyTabs: true, onSaveAllTabs, onCloseAllTabs });

		await openEditorMenu();
		await act(async () => menuItem("Save all files").click());
		await openEditorMenu();
		await act(async () => menuItem("Close all files").click());

		expect(onSaveAllTabs).toHaveBeenCalledTimes(1);
		expect(onCloseAllTabs).toHaveBeenCalledTimes(1);
	});

	it("disables close and reload controls while saves are in flight", async () => {
		const savingTab = {
			...createTab("src/saving.ts", "const one = 1;\n"),
			value: "const one = 2;\n",
			isSaving: true,
		};

		await renderPanel({
			tabs: [savingTab],
			activeTab: savingTab,
			activePath: savingTab.path,
			hasDirtyTabs: true,
		});

		const closeButton = container.querySelector<HTMLButtonElement>('button[aria-label="Close src/saving.ts"]');
		expect(closeButton?.disabled).toBe(true);
		await openEditorMenu();
		for (const name of ["Save all files", "Close all files", "Reload file"]) {
			expect(menuItem(name).getAttribute("aria-disabled")).toBe("true");
		}
	});

	it("puts Save, Find and actions beside the dirty tab and keeps the breadcrumb below the toolbar", async () => {
		const tab = { ...createTab("src/utils/example.ts", "const one = 1;"), value: "const one = 2;" };
		const save = vi.fn(async () => {});
		await renderPanel({ activeTab: tab, isActiveTabDirty: true, onSaveActiveTab: save });
		const toolbar = container.querySelector('[role="group"][aria-label="Open files"]')?.parentElement;
		const selectedTab = toolbar?.querySelector('[aria-current="true"]');
		expect(selectedTab?.getAttribute("aria-label")).toBe("src/utils/example.ts, unsaved");
		expect(selectedTab?.parentElement?.classList.contains("has-[button[aria-current=true]]:bg-editor")).toBe(true);
		expect(selectedTab?.getAttribute("title")).toBe("src/utils/example.ts (unsaved)");
		expect(selectedTab?.querySelector('.bg-text-secondary[title="Unsaved"]')).not.toBeNull();
		expect(selectedTab?.querySelector(".font-mono")?.textContent).toBe("example.ts");
		await act(async () => {
			setCardListDisplay("codeFontForNames", false);
		});
		expect(selectedTab?.querySelector(".font-mono")).toBeNull();
		const closeTab = toolbar?.querySelector('button[aria-label="Close src/utils/example.ts"]');
		expect(closeTab?.classList.contains("size-6")).toBe(true);
		expect(closeTab?.querySelector("svg")?.getAttribute("width")).toBe("14");
		const saveButton = toolbar?.querySelector<HTMLButtonElement>('button[aria-label="Save file"]');
		expect(saveButton?.classList.contains("bg-transparent")).toBe(true);
		expect(saveButton?.classList.contains("bg-action-primary")).toBe(false);
		expect(toolbar?.querySelector('button[aria-label="Find and replace in file"]')).not.toBeNull();
		expect(toolbar?.querySelector('button[aria-label="Editor actions"]')).not.toBeNull();
		expect(toolbar?.nextElementSibling?.textContent).toContain("src / utils / example.ts");
		await act(async () => saveButton?.click());
		expect(save).toHaveBeenCalledOnce();
	});

	it("keeps open tabs reachable while a newly selected file loads", async () => {
		const open = createTab("src/other.ts", "const other = 1;");
		await renderPanel({ activeTab: null, activePath: "src/loading.ts", tabs: [open], isLoading: true });
		expect(container.querySelector('button[aria-label="Close src/other.ts"]')).not.toBeNull();
		expect(container.querySelector('[role="status"][aria-label="Loading file"]')).not.toBeNull();
	});

	it("does not treat opening the portaled actions menu as leaving the editor", async () => {
		const onAutosaveFocusChange = vi.fn();
		const onReloadActiveTab = vi.fn(async () => {});
		await renderPanel({ autosaveMode: "focus", onAutosaveFocusChange, onReloadActiveTab });
		await act(async () => container.querySelector<HTMLElement>('[data-testid="source-editor"]')?.focus());
		await openEditorMenu();
		expect(onAutosaveFocusChange).not.toHaveBeenCalled();
		await act(async () => menuItem("Reload file").click());
		expect(onReloadActiveTab).toHaveBeenCalledOnce();
	});

	it("requests autosave when focus leaves the editor panel in focus mode", async () => {
		const onAutosaveFocusChange = vi.fn();
		const outsideButton = document.createElement("button");
		document.body.appendChild(outsideButton);

		await renderPanel({ autosaveMode: "focus", onAutosaveFocusChange });

		const editor = container.querySelector('[data-testid="source-editor"]');
		expect(editor).toBeInstanceOf(HTMLTextAreaElement);

		await act(async () => {
			editor?.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: outsideButton }));
		});

		expect(onAutosaveFocusChange).toHaveBeenCalledTimes(1);
		outsideButton.remove();
	});

	it("does not request focus autosave while a discard prompt is open", async () => {
		const onAutosaveFocusChange = vi.fn();
		const outsideButton = document.createElement("button");
		document.body.appendChild(outsideButton);

		await renderPanel({
			autosaveMode: "focus",
			discardPrompt: { action: "close", path: "src/example.ts" },
			onAutosaveFocusChange,
		});

		const editor = container.querySelector('[data-testid="source-editor"]');
		expect(editor).toBeInstanceOf(HTMLTextAreaElement);

		await act(async () => {
			editor?.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: outsideButton }));
		});

		expect(onAutosaveFocusChange).not.toHaveBeenCalled();
		outsideButton.remove();
	});

	it("shows large editable files as read-only with the provided reason", async () => {
		const blockedReason = "File is larger than the 5 MB edit limit and is opened read-only.";
		const tab = {
			...createTab("src/large.ts", "const value = 1;\n"),
			editable: false,
			editBlockedReason: blockedReason,
		};

		await renderPanel({ activeTab: tab });

		expect(container.textContent).toContain("Read-only");
		expect(container.textContent).toContain(blockedReason);
		const editor = container.querySelector('textarea[aria-label="src/large.ts source editor"]');
		expect(editor).toBeInstanceOf(HTMLTextAreaElement);
		expect((editor as HTMLTextAreaElement).readOnly).toBe(true);
	});
});
