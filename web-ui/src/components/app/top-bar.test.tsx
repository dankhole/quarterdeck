import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TopBar } from "@/components/app/top-bar";
import { DiagnosticsSection } from "@/components/settings/general-sections";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { OpenTargetOption } from "@/utils/open-targets";

function findButtonByText(container: HTMLElement, text: string): HTMLButtonElement | null {
	return (Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === text) ??
		null) as HTMLButtonElement | null;
}

function setInputValue(input: HTMLInputElement, value: string): void {
	const descriptor = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
	descriptor?.set?.call(input, value);
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("TopBar script shortcut onboarding", () => {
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
					shortcuts={[{ label: "Run", command: "npm run dev", icon: "play" }]}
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

	it("puts Usage with the task terminal controls and omits it from Home", async () => {
		const taskUsageSlot = <button type="button" aria-label="Usage" />;
		const props = {
			taskUsageSlot,
			onToggleTerminal: () => {},
			onCopyConversation: () => {},
			onOpenDiagnostics: () => {},
		};
		async function render(selectedTaskId?: string, hideProjectDependentActions?: boolean) {
			await act(async () =>
				root.render(
					<TooltipProvider>
						<TopBar
							{...props}
							selectedTaskId={selectedTaskId}
							hideProjectDependentActions={hideProjectDependentActions}
						/>
					</TooltipProvider>,
				),
			);
		}
		await render("task-1");
		const actions = Array.from(container.querySelectorAll("button[aria-label]"), (button) =>
			button.getAttribute("aria-label"),
		);
		const terminalIndex = actions.indexOf("Open terminal");
		expect(terminalIndex).toBeGreaterThanOrEqual(0);
		expect(actions.slice(terminalIndex, terminalIndex + 4)).toEqual([
			"Open terminal",
			"Copy full conversation",
			"Usage",
			"Open diagnostics",
		]);
		await render();
		expect(container.querySelector('[aria-label="Usage"]')).toBeNull();
		await render("task-1", true);
		expect(container.querySelector('[aria-label="Usage"]')).toBeNull();
	});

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
			root.render(<TopBar runtimeHint="No agent configured" onOpenSettings={onOpenSettings} />);
		});

		const runtimeHintButton = findButtonByText(container, "No agent configured");
		expect(runtimeHintButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			runtimeHintButton?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			runtimeHintButton?.click();
		});

		expect(onOpenSettings).toHaveBeenCalledTimes(1);
	});

	it("shows only the project directory name in the top bar path", async () => {
		await act(async () => {
			root.render(<TopBar projectPath="/Users/alice/.quarterdeck/worktrees/fd8c0/quarterdeck" />);
		});

		const projectPath = container.querySelector<HTMLElement>('[data-testid="project-path"]');
		expect(projectPath?.textContent).toBe("quarterdeck");
		expect(projectPath?.title).toBe("/Users/alice/.quarterdeck/worktrees/fd8c0/quarterdeck");
	});

	it.each([false, true])(
		"shows the indexed name and full folder tooltip when actions are hidden: %s",
		async (hidden) => {
			await act(async () => {
				root.render(
					<TopBar
						projectName="Folder Recovery Demo"
						projectPath="/projects/project"
						hideProjectDependentActions={hidden}
					/>,
				);
			});
			const label = container.querySelector<HTMLElement>('[data-testid="project-path"]');
			expect(label?.textContent).toBe("Folder Recovery Demo");
			expect(label?.title).toBe("/projects/project");
		},
	);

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

	it("shows the Windows Diagnostics shortcut in the toolbar and Settings", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<TopBar onOpenDiagnostics={vi.fn()} />
					<DiagnosticsSection />
				</TooltipProvider>,
			);
		});
		const button = container.querySelector<HTMLButtonElement>('[aria-label="Open diagnostics"]');
		expect(button).toBeInstanceOf(HTMLButtonElement);
		await act(async () => button?.focus());
		expect(document.querySelector('[role="tooltip"]')?.textContent).toContain("Diagnostics");
		expect(container.querySelector("kbd")?.textContent).not.toBe("Ctrl+Shift+D");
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
