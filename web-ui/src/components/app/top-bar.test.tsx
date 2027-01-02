import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TaskUsageControlProps } from "@/components/app/task-usage-control";
import { TopBar } from "@/components/app/top-bar";
import { DiagnosticsSection } from "@/components/settings/general-sections";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CARD_LIST_DISPLAY_STORAGE_KEY, setCardListDisplay } from "@/theme/card-list-display";
import type { OpenTargetOption } from "@/utils/open-targets";

const taskUsage: TaskUsageControlProps = {
	projectId: "project",
	taskId: "task-1",
	taskCreatedAt: 1,
	sessionInstanceId: null,
	agent: "claude",
	mainView: "terminal",
};

const { barMeasurement, copyToClipboard } = vi.hoisted(() => ({
	barMeasurement: { width: 1400 },
	copyToClipboard: vi.fn(),
}));

vi.mock("@/components/git/panels/context-menu-utils", () => ({ copyToClipboard }));

vi.mock("@/utils/react-use", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	useMeasure: () => [() => {}, barMeasurement],
}));

function findButtonByText(container: HTMLElement, text: string): HTMLButtonElement | null {
	return (Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === text) ??
		null) as HTMLButtonElement | null;
}

function setInputValue(input: HTMLInputElement, value: string): void {
	const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
	descriptor?.set?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("TopBar", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;
	const openTargetOptions: readonly OpenTargetOption[] = [
		{
			id: "vscode",
			label: "VS Code",
			iconSrc: "/vscode.svg",
		},
	];

	beforeEach(() => {
		barMeasurement.width = 1400;
		localStorage.removeItem(CARD_LIST_DISPLAY_STORAGE_KEY);
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		localStorage.removeItem(CARD_LIST_DISPLAY_STORAGE_KEY);
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("opens first-shortcut dialog from Run and saves when command is provided", async () => {
		const onCreateFirstShortcut = vi.fn(async () => ({ ok: true }));
		const onRunShortcut = vi.fn();

		await act(async () => {
			root.render(
				<TopBar shortcuts={[]} onRunShortcut={onRunShortcut} onCreateFirstShortcut={onCreateFirstShortcut} />,
			);
		});

		const runButton = findButtonByText(container, "Run");
		expect(runButton).toBeInstanceOf(HTMLButtonElement);
		expect(runButton?.classList.contains("bg-top-bar-control!")).toBe(true);
		expect(runButton?.classList.contains("hover:bg-top-bar-control-hover!")).toBe(true);
		const settings = container.querySelector('button[aria-label="Settings"]');
		expect(settings?.classList.contains("text-top-bar-icon")).toBe(true);
		expect(settings?.classList.contains("bg-transparent")).toBe(true);

		await act(async () => {
			runButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			runButton?.click();
		});

		expect(document.body.textContent).toContain("Set up your first script shortcut");

		const commandInput = Array.from(document.body.querySelectorAll("input")).find(
			(input) => input.placeholder === "npm run dev",
		) as HTMLInputElement | undefined;
		expect(commandInput).toBeDefined();
		expect(commandInput?.value).toBe("");

		const saveButton = findButtonByText(document.body, "Save");
		expect(saveButton).toBeInstanceOf(HTMLButtonElement);
		expect(saveButton?.disabled).toBe(true);

		await act(async () => {
			if (!commandInput) {
				return;
			}
			setInputValue(commandInput, "pnpm dev");
		});
		expect(saveButton?.disabled).toBe(false);
		const labelInput = document.querySelector<HTMLInputElement>('input[name="first-shortcut-label"]');
		if (!labelInput) throw new Error("Missing shortcut label");
		expect(document.body.textContent).toContain("Aim for 12–20 characters");
		await act(async () => setInputValue(labelInput, "x".repeat(31)));
		expect(saveButton?.disabled).toBe(true);
		expect(document.body.textContent).toContain("Use 30 characters or fewer.");
		await act(async () => setInputValue(labelInput, "Run"));

		await act(async () => {
			saveButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			saveButton?.click();
		});

		expect(onCreateFirstShortcut).toHaveBeenCalledWith({
			label: "Run",
			command: "pnpm dev",
			icon: "play",
		});
		expect(onRunShortcut).not.toHaveBeenCalled();
	});

	it("places Open in IDE before the script shortcut and runs the open action", async () => {
		const onOpenProject = vi.fn();
		const onRunShortcut = vi.fn();

		await act(async () => {
			root.render(
				<TopBar
					projectPath="/repo"
					openTargetOptions={openTargetOptions}
					selectedOpenTargetId="vscode"
					onSelectOpenTarget={() => {}}
					onOpenProject={onOpenProject}
					canOpenProject
					isOpeningProject={false}
					shortcuts={[{ id: "dev", label: "Run", command: "npm run dev", icon: "play" }]}
					onRunShortcut={onRunShortcut}
				/>,
			);
		});

		const buttons = Array.from(container.querySelectorAll("button"));
		const openButton = container.querySelector('[aria-label="Open in VS Code"]') as HTMLButtonElement | null;
		const runButton = findButtonByText(container, "Run");
		expect(openButton).toBeInstanceOf(HTMLButtonElement);
		expect(runButton).toBeInstanceOf(HTMLButtonElement);
		expect(buttons.indexOf(openButton as HTMLButtonElement)).toBeLessThan(
			buttons.indexOf(runButton as HTMLButtonElement),
		);

		await act(async () => {
			openButton?.click();
		});

		expect(onOpenProject).toHaveBeenCalledTimes(1);
		expect(onRunShortcut).not.toHaveBeenCalled();
	});

	it("keeps compact split-button actions and full scope text discoverable", async () => {
		const taskTitle = "Verify currency support for the international checkout experience";
		const shortcutLabel = "Run the integration suite with remote repository data";
		const prompt = { label: "Squash Merge", prompt: "Summarize the current changes" };
		const onRunShortcut = vi.fn();
		await act(async () => {
			root.render(
				<TopBar
					onBack={() => {}}
					scopeType="task"
					taskTitle={taskTitle}
					projectPath="/projects/checkout"
					openTargetOptions={openTargetOptions}
					selectedOpenTargetId="vscode"
					onSelectOpenTarget={() => {}}
					onOpenProject={() => {}}
					canOpenProject
					shortcuts={[{ id: "tests", label: shortcutLabel, command: "npm test" }]}
					onRunShortcut={onRunShortcut}
					selectedTaskId="task-1"
					activePromptShortcut={prompt}
					promptShortcuts={[prompt]}
					onRunPromptShortcut={() => {}}
				/>,
			);
		});
		expect(container.querySelector(`[title="${taskTitle}"]`)?.textContent).toBe(taskTitle);
		for (const label of [
			"Back to board",
			"Open in VS Code",
			"Select open target",
			shortcutLabel,
			"Select shortcut",
			"Paste prompt shortcut: Squash Merge",
			"Select prompt shortcut",
			"Settings",
		]) {
			const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
			expect(button?.title, label).toBeTruthy();
			expect(button?.disabled, label).toBe(false);
		}
		await act(async () => findButtonByText(container, shortcutLabel)?.click());
		expect(onRunShortcut).toHaveBeenCalledWith({ id: "tests" });
	});

	it("shows duplicate labels as an explicit picker and runs the chosen ID", async () => {
		const onRunShortcut = vi.fn();
		await act(async () => {
			root.render(
				<TopBar
					shortcuts={[
						{ id: "build", label: "Build", command: "npm run build" },
						{ id: "unit", label: "Tests", command: "npm test" },
						{ id: "integration", label: " tests ", command: "npm run integration", kind: "test" },
					]}
					shortcutSelection={{ kind: "legacy", label: "TESTS" }}
					onRunShortcut={onRunShortcut}
				/>,
			);
		});
		await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Run a command"]')?.click());
		expect(onRunShortcut).not.toHaveBeenCalled();
		const picker = document.querySelector('[role="dialog"][aria-label="Run a command"]');
		expect(picker?.textContent).toContain("npm test");
		const integration = Array.from(picker?.querySelectorAll("button") ?? []).find((button) =>
			button.textContent?.includes("npm run integration"),
		);
		await act(async () => integration?.click());
		expect(onRunShortcut).toHaveBeenCalledExactlyOnceWith({ id: "integration" });
	});

	it("sets a duplicate choice by ID without running it", async () => {
		const onRunShortcut = vi.fn();
		const onSelectShortcut = vi.fn();
		await act(async () => {
			root.render(
				<TopBar
					shortcuts={[
						{ id: "dev", label: "Dev server", command: "npm run dev" },
						{ id: "unit", label: "Tests", command: "npm test" },
						{ id: "integration", label: "Tests", command: "npm run integration" },
					]}
					onRunShortcut={onRunShortcut}
					onSelectShortcut={onSelectShortcut}
				/>,
			);
		});
		await act(async () =>
			container.querySelector<HTMLButtonElement>('button[aria-label="Select shortcut"]')?.click(),
		);
		const option = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find((button) =>
			button.textContent?.includes("npm run integration"),
		);
		await act(async () => option?.click());
		expect(onRunShortcut).not.toHaveBeenCalled();
		expect(onSelectShortcut).toHaveBeenCalledExactlyOnceWith("integration");
	});

	it.each([
		{ kind: "saved", id: "removed" },
		{ kind: "legacy", label: "Different project's command" },
	] as const)("recovers from a $kind choice without running a replacement", async (shortcutSelection) => {
		const onRunShortcut = vi.fn();
		const onSelectShortcut = vi.fn();
		const replacement = { id: "replacement", label: "Tests", command: "npm run new-tests" };
		await act(async () => {
			root.render(
				<TopBar
					shortcuts={[{ id: "first", label: "Start", command: "npm start" }, replacement]}
					shortcutSelection={shortcutSelection}
					onRunShortcut={onRunShortcut}
					onSelectShortcut={onSelectShortcut}
				/>,
			);
		});
		expect(findButtonByText(container, "Start")).toBeNull();
		await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Run a command"]')?.click());
		await act(async () => findButtonByText(document.body, "Set default command")?.click());
		const option = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find((button) =>
			button.textContent?.includes(replacement.command),
		);
		await act(async () => option?.click());
		expect(onRunShortcut).not.toHaveBeenCalled();
		expect(onSelectShortcut).toHaveBeenCalledExactlyOnceWith(replacement.id);
	});

	it.each([
		{ projectId: "second", taskId: "task", createdAt: 1 },
		{ projectId: "first", taskId: "other-task", createdAt: 1 },
		{ projectId: "first", taskId: "task", createdAt: 2 },
	])("closes the command picker when the scope changes to $projectId / $taskId / $createdAt", async (next) => {
		const onRunShortcut = vi.fn();
		const renderScope = async ({ projectId, taskId, createdAt }: typeof next) => {
			await act(async () => {
				root.render(
					<TopBar
						shortcutProjectId={projectId}
						selectedTaskId={taskId}
						shortcutTaskCreatedAt={createdAt}
						shortcuts={[{ id: "dev", label: "Dev", command: "npm run dev" }]}
						shortcutSelection={{ kind: "legacy", label: "Dev" }}
						onRunShortcut={onRunShortcut}
					/>,
				);
			});
		};
		await renderScope({ projectId: "first", taskId: "task", createdAt: 1 });
		await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Run a command"]')?.click());
		expect(document.querySelector('[role="dialog"][aria-label="Run a command"]')?.textContent).toContain(
			"Previous label",
		);
		await renderScope(next);
		expect(document.querySelector('[role="dialog"][aria-label="Run a command"]')).toBeNull();
		expect(onRunShortcut).not.toHaveBeenCalled();
	});

	it("focuses a non-actionable heading and cancels repeated activation in the command picker", async () => {
		const onRunShortcut = vi.fn();
		await act(async () => {
			root.render(
				<TopBar
					shortcuts={[{ id: "dev", label: "Dev", command: "npm run dev" }]}
					shortcutSelection={{ kind: "legacy", label: "Dev" }}
					onRunShortcut={onRunShortcut}
				/>,
			);
		});
		const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Run a command"]');
		if (!trigger) throw new Error("Missing Run picker trigger");
		const repeatedEnter = new KeyboardEvent("keydown", {
			key: "Enter",
			repeat: true,
			bubbles: true,
			cancelable: true,
		});
		expect(trigger.dispatchEvent(repeatedEnter)).toBe(false);
		await act(async () => {
			trigger.focus();
			trigger.click();
		});
		const picker = document.querySelector('[role="dialog"][aria-label="Run a command"]');
		const heading = picker?.querySelector("h3");
		const option = picker?.querySelector("button");
		expect(heading).not.toBeNull();
		expect(document.activeElement).toBe(heading);
		option?.focus();
		for (const key of ["Enter", " "]) {
			const repeat = new KeyboardEvent("keydown", { key, repeat: true, bubbles: true, cancelable: true });
			expect(option?.dispatchEvent(repeat)).toBe(false);
		}
		expect(onRunShortcut).not.toHaveBeenCalled();
		await act(async () => option?.click());
		expect(onRunShortcut).toHaveBeenCalledExactlyOnceWith({ id: "dev" });
	});

	it("shows a natural-width shortcut when the toolbar has room and uses a compact picker when it doesn't", async () => {
		const label = "Verify delivery integration";
		const onRunShortcut = vi.fn();
		let toolbarWidth = 1_280;
		let resize: (() => void) | undefined;
		vi.stubGlobal(
			"ResizeObserver",
			class {
				constructor(callback: () => void) {
					resize = callback;
				}
				observe() {}
				disconnect() {}
			},
		);
		const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
			this: HTMLElement,
		) {
			return this.classList.contains("kb-top-bar") ? toolbarWidth : 0;
		});
		const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
			this: HTMLElement,
		) {
			if (this.getAttribute("aria-label") === label) return new DOMRect(0, 0, 218, 30);
			if (this.parentElement?.classList.contains("kb-top-bar")) {
				return new DOMRect(0, 0, this === this.parentElement.firstElementChild ? 675 : 105, 30);
			}
			return new DOMRect();
		});
		try {
			await act(async () => {
				root.render(
					<TopBar shortcuts={[{ id: "delivery", label, command: "npm test" }]} onRunShortcut={onRunShortcut} />,
				);
			});
			const direct = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
			expect(direct?.classList.contains("max-w-none")).toBe(true);
			expect(direct?.getAttribute("aria-hidden")).toBeNull();
			toolbarWidth = 900;
			act(() => resize?.());
			expect(direct?.getAttribute("aria-hidden")).toBe("true");
			expect(direct?.classList.contains("absolute")).toBe(true);
			expect(container.querySelector('[aria-label="Run a command"]')).not.toBeNull();
			act(() => resize?.());
			expect(direct?.getAttribute("aria-hidden")).toBe("true");
			toolbarWidth = 1_280;
			act(() => resize?.());
			expect(direct?.getAttribute("aria-hidden")).toBeNull();
			await act(async () => direct?.click());
			expect(onRunShortcut).toHaveBeenCalledExactlyOnceWith({ id: "delivery" });
		} finally {
			width.mockRestore();
			bounds.mockRestore();
			vi.unstubAllGlobals();
		}
	});

	it("opens the picker instead of executing from a clipped label", async () => {
		const label = "Tests for the delivery service";
		const onRunShortcut = vi.fn();
		const scrollWidth = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (
			this: HTMLElement,
		) {
			return this.tagName === "SPAN" && this.textContent === label ? 162 : 0;
		});
		try {
			await act(async () => {
				root.render(
					<TopBar shortcuts={[{ id: "delivery", label, command: "npm test" }]} onRunShortcut={onRunShortcut} />,
				);
			});
			const run = container.querySelector<HTMLButtonElement>('button[aria-label="Run a command"]');
			expect(run?.classList.contains("w-full")).toBe(false);
			expect(container.querySelector(`button[aria-label="${label}"]`)?.classList.contains("absolute")).toBe(true);
			await act(async () => run?.click());
			expect(onRunShortcut).not.toHaveBeenCalled();
			const option = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')).find(
				(button) => button.textContent?.includes(label),
			);
			await act(async () => option?.click());
			expect(onRunShortcut).toHaveBeenCalledExactlyOnceWith({ id: "delivery" });
		} finally {
			scrollWidth.mockRestore();
		}
	});

	it("moves secondary task actions into the overflow while keeping the terminal toggle visible", async () => {
		const prompt = { label: "Squash Merge", prompt: "Summarize the current changes" };
		const onRunPromptShortcut = vi.fn();
		const onSelectPromptShortcutLabel = vi.fn();
		const reviewPrompt = { label: "Review changes", prompt: "Review the current changes" };
		const onCopyConversation = vi.fn();
		const onToggleTerminal = vi.fn();
		const onOpenDebugDialog = vi.fn();
		async function renderAtWidth(width: number) {
			barMeasurement.width = width;
			await act(async () => {
				root.render(
					<TooltipProvider>
						<TopBar
							scopeType="task"
							selectedTaskId="task-1"
							activePromptShortcut={prompt}
							promptShortcuts={[prompt, reviewPrompt]}
							onSelectPromptShortcutLabel={onSelectPromptShortcutLabel}
							onRunPromptShortcut={onRunPromptShortcut}
							onCopyConversation={onCopyConversation}
							onToggleTerminal={onToggleTerminal}
							onOpenDebugDialog={onOpenDebugDialog}
							showDebugButton
							taskUsage={taskUsage}
						/>
					</TooltipProvider>,
				);
			});
		}

		const promptSelector = '[aria-label="Paste prompt shortcut: Squash Merge"]';
		const copySelector = '[aria-label="Copy full conversation"]';
		const moreSelector = 'button[aria-label="More toolbar actions"]';
		const debugSelector = '[aria-label="Developer tools"]';
		await renderAtWidth(1000);
		expect(container.querySelector(promptSelector)).not.toBeNull();
		expect(container.querySelector(copySelector)).not.toBeNull();
		expect(container.querySelector(debugSelector)).not.toBeNull();
		expect(container.querySelector(moreSelector)).not.toBeNull();
		const iconGroup = () => container.querySelector('[aria-label="Open terminal"]')?.parentElement;
		expect(iconGroup()?.classList.contains("gap-1")).toBe(true);

		// These are toolbar content widths, not main-window targets. A resized panel can squeeze the bar.
		for (const width of [880, 608, 584]) {
			await renderAtWidth(width);
			expect(container.querySelector(promptSelector)).toBeNull();
			expect(container.querySelector('[aria-label="Select prompt shortcut"]')).toBeNull();
			expect(container.querySelector(copySelector)).toBeNull();
			expect(container.querySelector(debugSelector)).toBeNull();
			expect(container.querySelector('[aria-label="Usage"]')).toBeNull();
			expect(iconGroup()?.classList.contains("gap-0.5")).toBe(true);
		}
		const terminal = container.querySelector<HTMLButtonElement>('[aria-label="Open terminal"]');
		await act(async () => terminal?.click());
		expect(onToggleTerminal).toHaveBeenCalledOnce();

		await act(async () => container.querySelector<HTMLButtonElement>(moreSelector)?.click());
		const moreActions = document.querySelector('[role="dialog"][aria-label="More toolbar actions"]');
		expect(moreActions?.querySelector('[aria-label="Select prompt shortcut"]')).not.toBeNull();
		expect(moreActions?.querySelector('[aria-label="Usage"]')).not.toBeNull();
		await act(async () => moreActions?.querySelector<HTMLButtonElement>(promptSelector)?.click());
		await act(async () => moreActions?.querySelector<HTMLButtonElement>(copySelector)?.click());
		await act(async () => moreActions?.querySelector<HTMLButtonElement>(debugSelector)?.click());
		expect(onOpenDebugDialog).toHaveBeenCalledOnce();
		expect(onRunPromptShortcut).toHaveBeenCalledWith("task-1", prompt.label);
		expect(onCopyConversation).toHaveBeenCalledOnce();

		const selectPrompt = moreActions?.querySelector<HTMLButtonElement>('[aria-label="Select prompt shortcut"]');
		await act(async () => selectPrompt?.click());
		const reviewOption = findButtonByText(document.body, reviewPrompt.label);
		expect(reviewOption).not.toBeNull();
		await act(async () => reviewOption?.click());
		expect(onSelectPromptShortcutLabel).toHaveBeenCalledWith(reviewPrompt.label);
	});

	it("keeps the same horizontal padding in every width mode, so measuring cannot flip the mode", async () => {
		const paddingAt = async (width: number) => {
			barMeasurement.width = width;
			await act(async () => root.render(<TopBar scopeType="task" taskTitle="Task" />));
			const nav = container.querySelector("nav");
			return (nav?.className.split(/\s+/) ?? []).filter((name) => /^(p|px|pl|pr)-/.test(name)).sort();
		};
		const wide = await paddingAt(1100);
		for (const width of [1000, 999, 800, 560, 559]) {
			expect(await paddingAt(width)).toEqual(wide);
		}
	});

	it("keeps branch, base and sync distinct and visible beside the task title", async () => {
		const taskTitle = "Polish the project import flow";
		const onChooseBaseRef = vi.fn();
		for (const width of [1180, 1000, 608, 584, 400]) {
			barMeasurement.width = width;
			await act(async () => {
				root.render(
					<TopBar
						scopeType="task"
						taskTitle={taskTitle}
						projectPath="/projects/storefront"
						repositoryActions={{
							branch: <button type="button" aria-label="Switch branch" />,
							baseRef: (
								<button type="button" onClick={onChooseBaseRef}>
									from origin/main
								</button>
							),
							sync: <button type="button" aria-label="Fetch from upstream" />,
						}}
					/>,
				);
			});
			const title = container.querySelector(`[title="${taskTitle}"]`);
			expect(title?.textContent).toBe(taskTitle);
			expect(title?.classList.contains("max-w-[300px]")).toBe(false);
			expect(container.textContent).not.toContain("storefront");
			expect(container.querySelector('[aria-label="Switch branch"]')).not.toBeNull();
			expect(findButtonByText(container, "from origin/main")).not.toBeNull();
			expect(container.querySelector('[aria-label="Fetch from upstream"]')).not.toBeNull();
		}
		await act(async () => findButtonByText(container, "from origin/main")?.click());
		expect(onChooseBaseRef).toHaveBeenCalledOnce();
	});

	it.each(["home", "branch_view"] as const)("keeps the folder path in the %s overflow only", async (scopeType) => {
		const projectPath = "/projects/storefront";
		await act(async () => {
			root.render(<TopBar scopeType={scopeType} projectPath={projectPath} />);
		});
		expect(container.textContent).not.toContain("storefront");
		expect(container.querySelector(`[title="${projectPath}"]`)).toBeNull();
		await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="More toolbar actions"]')?.click());
		const copyPath = findButtonByText(document.body, "Copy folder path");
		expect(copyPath?.title).toBe(projectPath);
		await act(async () => copyPath?.click());
		expect(copyToClipboard).toHaveBeenLastCalledWith(projectPath, "Folder path");
	});

	it("keeps Back and Hide shell in a squeezed bar and moves repository and settings actions into the disclosure", async () => {
		barMeasurement.width = 160;
		const onOpenSettings = vi.fn();
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBar
						onBack={() => {}}
						onToggleTerminal={() => {}}
						isTerminalOpen
						onOpenSettings={onOpenSettings}
						repositoryActions={{ branch: <button type="button" aria-label="Switch branch" /> }}
					/>
				</TooltipProvider>,
			);
		});
		expect(container.querySelector('[aria-label="Back to board"]')).not.toBeNull();
		expect(container.querySelector('[aria-label="Hide shell"]')).not.toBeNull();
		expect(container.querySelector('[aria-label="Switch branch"]')).toBeNull();
		expect(container.querySelector('[aria-label="Settings"]')).toBeNull();
		const more = container.querySelector<HTMLButtonElement>('button[aria-label="More toolbar actions"]');
		await act(async () => more?.click());
		const actions = document.querySelector('[role="dialog"][aria-label="More toolbar actions"]');
		expect(actions?.querySelector('[aria-label="Switch branch"]')).not.toBeNull();
		await act(async () => actions?.querySelector<HTMLButtonElement>('[aria-label="Settings"]')?.click());
		expect(onOpenSettings).toHaveBeenCalledOnce();
	});

	it("hides Open in IDE when no project path is available", async () => {
		await act(async () => {
			root.render(
				<TopBar
					openTargetOptions={openTargetOptions}
					selectedOpenTargetId="vscode"
					onSelectOpenTarget={() => {}}
					onOpenProject={() => {}}
					canOpenProject={false}
					isOpeningProject={false}
				/>,
			);
		});

		expect(container.querySelector('[aria-label="Open in VS Code"]')).toBeNull();
	});

	it("opens Usage from overflow for a selected task and returns focus on Escape", async () => {
		await act(async () => root.render(<TopBar selectedTaskId="task-1" taskUsage={taskUsage} />));
		expect(container.querySelector('[aria-label="Usage"]')).toBeNull();
		const more = container.querySelector<HTMLButtonElement>('[aria-label="More toolbar actions"]');
		await act(async () => more?.click());
		const usage = findButtonByText(document.body, "Usage");
		expect(usage).not.toBeNull();
		await act(async () => usage?.click());
		expect(document.querySelector('[aria-label="Close usage"]')).not.toBeNull();
		expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
		expect(document.querySelector('[aria-label="Close usage"]')).toBe(document.activeElement);
		await act(async () =>
			document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })),
		);
		expect(document.querySelector('[aria-label="Close usage"]')).toBeNull();
		await vi.waitFor(() => expect(document.activeElement).toBe(findButtonByText(document.body, "Usage")));
		await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
		await vi.waitFor(() => expect(document.activeElement).toBe(more));
	});

	it.each([
		[undefined, false],
		["task-1", true],
	] as const)(
		"omits Usage for selectedTaskId=%s and hidden actions=%s",
		async (selectedTaskId, hideProjectDependentActions) => {
			await act(async () =>
				root.render(
					<TopBar
						selectedTaskId={selectedTaskId}
						hideProjectDependentActions={hideProjectDependentActions}
						taskUsage={taskUsage}
						onOpenDiagnostics={() => {}}
					/>,
				),
			);
			await act(async () =>
				container.querySelector<HTMLButtonElement>('[aria-label="More toolbar actions"]')?.click(),
			);
			expect(findButtonByText(document.body, "Usage")).toBeNull();
		},
	);

	it("labels the prompt paste action and keeps pointer clicks from stealing terminal focus", async () => {
		const onRunPromptShortcut = vi.fn();

		await act(async () => {
			root.render(
				<TopBar
					selectedTaskId="task-1"
					promptShortcuts={[{ label: "Approve", prompt: "LGTM" }]}
					activePromptShortcut={{ label: "Approve", prompt: "LGTM" }}
					onRunPromptShortcut={onRunPromptShortcut}
				/>,
			);
		});

		const approveButton = findButtonByText(container, "Approve");
		expect(approveButton?.textContent).toBe("Approve");
		expect(approveButton?.getAttribute("aria-label")).toBe("Paste prompt shortcut: Approve");
		expect(approveButton?.title).toContain("Review or edit the draft, then press Enter to send.");
		const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });

		await act(async () => {
			approveButton?.dispatchEvent(mouseDown);
			approveButton?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
			approveButton?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
		});

		expect(mouseDown.defaultPrevented).toBe(true);
		expect(onRunPromptShortcut).toHaveBeenCalledExactlyOnceWith("task-1", "Approve");
	});

	it("waits for Enter to be released before pasting and handing focus to the terminal", async () => {
		const onRunPromptShortcut = vi.fn();
		const shortcut = { label: "Implement", prompt: "Implement the plan" };
		await act(async () => {
			root.render(
				<TopBar
					selectedTaskId="task-1"
					activePromptShortcut={shortcut}
					onRunPromptShortcut={onRunPromptShortcut}
				/>,
			);
		});
		const button = findButtonByText(container, "Implement");
		const keyDown = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
		const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
		button?.dispatchEvent(keyDown);
		button?.dispatchEvent(repeat);
		expect(keyDown.defaultPrevented).toBe(true);
		expect(repeat.defaultPrevented).toBe(true);
		expect(onRunPromptShortcut).not.toHaveBeenCalled();

		button?.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
		expect(onRunPromptShortcut).toHaveBeenCalledExactlyOnceWith("task-1", "Implement");
	});

	it("disables both prompt shortcut controls while a paste is pending", async () => {
		const onRunPromptShortcut = vi.fn();
		const shortcut = { label: "Implement", prompt: "Implement the plan" };
		await act(async () => {
			root.render(
				<TopBar
					selectedTaskId="task-1"
					promptShortcuts={[shortcut]}
					activePromptShortcut={shortcut}
					onRunPromptShortcut={onRunPromptShortcut}
					isPromptShortcutRunning
				/>,
			);
		});
		const primaryButton = findButtonByText(container, "Implement");
		const selector = container.querySelector<HTMLButtonElement>('[aria-label="Select prompt shortcut"]');
		expect(primaryButton?.disabled).toBe(true);
		expect(selector?.disabled).toBe(true);
		primaryButton?.click();
		expect(onRunPromptShortcut).not.toHaveBeenCalled();
	});

	it("hides prompt shortcut button when no task is selected", async () => {
		await act(async () => {
			root.render(
				<TopBar promptShortcuts={[{ label: "Approve", prompt: "LGTM" }]} onRunPromptShortcut={() => {}} />,
			);
		});

		const approveButton = findButtonByText(container, "Approve");
		expect(approveButton).toBeNull();
	});

	it("hides prompt shortcut button when shortcuts array is empty", async () => {
		await act(async () => {
			root.render(<TopBar selectedTaskId="task-1" promptShortcuts={[]} onRunPromptShortcut={() => {}} />);
		});

		expect(container.querySelector('[aria-label="Select prompt shortcut"]')).toBeNull();
	});

	it("opens settings when the runtime hint is clicked", async () => {
		const onOpenSettings = vi.fn();

		await act(async () => {
			root.render(<TopBar runtimeHint="Shell import timed out" onOpenSettings={onOpenSettings} />);
		});

		const runtimeHintButton = findButtonByText(container, "Shell import timed out");
		expect(runtimeHintButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			runtimeHintButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			runtimeHintButton?.click();
		});

		expect(onOpenSettings).toHaveBeenCalledExactlyOnceWith("runtime-environment");
	});

	it.each([
		[false, "Open terminal"],
		[true, "Hide shell"],
	] as const)("labels the shell toggle and tooltip for open=%s", async (isTerminalOpen, label) => {
		const onToggleTerminal = vi.fn();
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBar isTerminalOpen={isTerminalOpen} onToggleTerminal={onToggleTerminal} />
				</TooltipProvider>,
			);
		});
		const button = container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
		expect(button).toBeInstanceOf(HTMLButtonElement);
		expect(container.querySelector('[aria-label="Close terminal"]')).toBeNull();
		await act(async () => button?.focus());
		expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(label);
		await act(async () => button?.click());
		expect(onToggleTerminal).toHaveBeenCalledTimes(1);
	});

	it("keeps the Settings Diagnostics action available when toolbar access is hidden", async () => {
		const onOpenDiagnostics = vi.fn();
		await act(async () => {
			root.render(
				<>
					<TopBar onOpenDiagnostics={onOpenDiagnostics} />
					<DiagnosticsSection onOpenDiagnostics={onOpenDiagnostics} disabled={false} />
				</>,
			);
		});
		expect(container.querySelector('[aria-label="Open diagnostics"]')).toBeNull();
		await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="More toolbar actions"]')?.click());
		const button = findButtonByText(document.body, "Diagnostics");
		expect(button).not.toBeNull();
		await act(async () => button?.click());
		expect(onOpenDiagnostics).toHaveBeenCalledOnce();
		expect(findButtonByText(document.body, "Diagnostics")).toBeNull();
		await act(async () => setCardListDisplay("showDiagnosticsButton", false));
		expect(container.querySelector('[aria-label="More toolbar actions"]')).toBeNull();
		await act(async () => findButtonByText(container, "Open Diagnostics")?.click());
		expect(onOpenDiagnostics).toHaveBeenCalledTimes(2);
	});

	it("hides the task Usage entry when its preference is off", async () => {
		await act(async () =>
			root.render(<TopBar selectedTaskId="task-1" onOpenDiagnostics={() => {}} taskUsage={taskUsage} />),
		);
		await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="More toolbar actions"]')?.click());
		expect(findButtonByText(document.body, "Usage")).not.toBeNull();
		await act(async () => setCardListDisplay("showUsageButton", false));
		expect(findButtonByText(document.body, "Usage")).toBeNull();
	});

	it("applies the Diagnostics preference to the minimal toolbar overflow", async () => {
		barMeasurement.width = 550;
		await act(async () =>
			root.render(
				<TooltipProvider>
					<TopBar onOpenDiagnostics={vi.fn()} />
				</TooltipProvider>,
			),
		);
		expect(container.querySelector('[aria-label="Open diagnostics"]')).toBeNull();
		const more = container.querySelector<HTMLButtonElement>('[aria-label="More toolbar actions"]');
		await act(async () => more?.click());
		const menu = document.querySelector('[role="dialog"][aria-label="More toolbar actions"]');
		expect(menu?.querySelector('[aria-label="Open diagnostics"]')).not.toBeNull();
		await act(async () => {
			setCardListDisplay("showDiagnosticsButton", false);
		});
		expect(menu?.querySelector('[aria-label="Open diagnostics"]')).toBeNull();
	});

	it("keeps terminal and conversation actions without manual agent terminal re-sync", async () => {
		const onToggleTerminal = vi.fn();
		const onCopyConversation = vi.fn();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBar
						selectedTaskId="task-1"
						onToggleTerminal={onToggleTerminal}
						onCopyConversation={onCopyConversation}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.querySelector('[aria-label="Re-sync agent terminal content"]')).toBeNull();
		const terminalButton = container.querySelector<HTMLButtonElement>('[aria-label="Open terminal"]');
		const copyButton = container.querySelector<HTMLButtonElement>('[aria-label="Copy full conversation"]');
		expect(terminalButton).toBeInstanceOf(HTMLButtonElement);
		expect(copyButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			terminalButton?.click();
			copyButton?.click();
		});

		expect(onToggleTerminal).toHaveBeenCalledTimes(1);
		expect(onCopyConversation).toHaveBeenCalledTimes(1);
	});
});
