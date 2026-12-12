import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TopBar } from "@/components/app/top-bar";
import { DiagnosticsSection } from "@/components/settings/general-sections";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CARD_LIST_DISPLAY_STORAGE_KEY, setCardListDisplay } from "@/theme/card-list-display";
import type { OpenTargetOption } from "@/utils/open-targets";

const barMeasurement = vi.hoisted(() => ({ width: 1400 }));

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
					shortcuts={[{ label: shortcutLabel, command: "npm test" }]}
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
		expect(onRunShortcut).toHaveBeenCalledWith(shortcutLabel);
	});

	it("moves prompt shortcuts and Copy conversation out of a narrow top bar but keeps terminal and usage visible", async () => {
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
							taskUsageSlot={<button type="button" aria-label="Usage" />}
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
		expect(container.querySelector(moreSelector)).toBeNull();
		const iconGroup = () => container.querySelector('[aria-label="Open terminal"]')?.parentElement;
		expect(iconGroup()?.classList.contains("gap-1")).toBe(true);

		// The sidebar and rail leave less than 600px for the toolbar in an 880px window.
		for (const width of [880, 608, 584]) {
			await renderAtWidth(width);
			expect(container.querySelector(promptSelector)).toBeNull();
			expect(container.querySelector('[aria-label="Select prompt shortcut"]')).toBeNull();
			expect(container.querySelector(copySelector)).toBeNull();
			expect(container.querySelector(debugSelector)).toBeNull();
			expect(container.querySelector('[aria-label="Usage"]')).not.toBeNull();
			expect(iconGroup()?.classList.contains("gap-0.5")).toBe(true);
		}
		const terminal = container.querySelector<HTMLButtonElement>('[aria-label="Open terminal"]');
		await act(async () => terminal?.click());
		expect(onToggleTerminal).toHaveBeenCalledOnce();

		await act(async () => container.querySelector<HTMLButtonElement>(moreSelector)?.click());
		const moreActions = document.querySelector('[role="dialog"][aria-label="More toolbar actions"]');
		expect(moreActions?.querySelector('[aria-label="Select prompt shortcut"]')).not.toBeNull();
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
			await act(async () => root.render(<TopBar scopeType="task" taskTitle="Task" projectName="Project" />));
			const nav = container.querySelector("nav");
			return (nav?.className.split(/\s+/) ?? []).filter((name) => /^(p|px|pl|pr)-/.test(name)).sort();
		};
		const wide = await paddingAt(1100);
		for (const width of [1000, 999, 800, 560, 559]) {
			expect(await paddingAt(width)).toEqual(wide);
		}
	});

	it("gives the compact task title the space used by the project and base ref without losing the base-ref action", async () => {
		const taskTitle = "Polish the project import flow";
		const projectName = "Storefront Platform";
		const baseDescription = "from origin/main (1 behind local · 0 behind remote)";
		const onChooseBaseRef = vi.fn();
		async function renderAtWidth(width: number) {
			barMeasurement.width = width;
			await act(async () => {
				root.render(
					<TopBar
						scopeType="task"
						taskTitle={taskTitle}
						projectName={projectName}
						repositoryActions={{
							branch: <button type="button" aria-label="Switch branch" />,
							baseRef: {
								control: (
									<button type="button" onClick={onChooseBaseRef}>
										{baseDescription}
									</button>
								),
								description: baseDescription,
							},
							sync: <button type="button" aria-label="Fetch from upstream" />,
						}}
					/>,
				);
			});
		}

		await renderAtWidth(1180);
		expect(container.querySelector('[data-testid="project-path"]')?.textContent).toBe(projectName);
		expect(findButtonByText(container, baseDescription)).not.toBeNull();
		const title = container.querySelector(`[title="${taskTitle}"]`);
		expect(title?.textContent).toBe(taskTitle);
		expect(title?.classList.contains("text-[13.5px]")).toBe(true);
		expect(title?.classList.contains("font-medium")).toBe(true);

		for (const width of [1100, 1000, 880, 608]) {
			await renderAtWidth(width);
			expect(container.querySelector('[data-testid="project-path"]')).toBeNull();
			expect(findButtonByText(container, baseDescription)).toBeNull();
			expect(
				container.querySelector(`[title="${taskTitle} — ${projectName} — ${baseDescription}"]`)?.textContent,
			).toBe(taskTitle);
			const branch = container.querySelector('[aria-label="Switch branch"]');
			expect(branch?.parentElement?.classList.contains("@max-[62.5rem]/top-bar:gap-0.5")).toBe(true);
			expect(container.querySelector('[aria-label="Fetch from upstream"]')).not.toBeNull();
		}

		const more = container.querySelector<HTMLButtonElement>('button[aria-label="More toolbar actions"]');
		await act(async () => more?.click());
		const actions = document.querySelector('[role="dialog"][aria-label="More toolbar actions"]');
		expect(actions).not.toBeNull();
		await act(async () => actions && findButtonByText(actions as HTMLElement, baseDescription)?.click());
		expect(onChooseBaseRef).toHaveBeenCalledOnce();
	});

	it.each(["home", "branch_view"] as const)(
		"keeps the project as the compact %s title when no task is selected",
		async (scopeType) => {
			barMeasurement.width = 608;
			await act(async () => {
				root.render(
					<TopBar scopeType={scopeType} projectName="Storefront Platform" projectPath="/projects/storefront" />,
				);
			});
			expect(container.querySelector('[data-testid="project-path"]')?.textContent).toBe("Storefront Platform");
			expect(container.querySelector('[aria-label="More toolbar actions"]')).toBeNull();
		},
	);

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
			"Usage",
			"Copy full conversation",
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
		expect(projectPath?.title).toBe("quarterdeck — /Users/alice/.quarterdeck/worktrees/fd8c0/quarterdeck");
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
			expect(label?.title).toBe("Folder Recovery Demo — /projects/project");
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

	it("uses the code font for project names by default and updates immediately when disabled", async () => {
		await act(async () => root.render(<TopBar projectName="event-relay" />));
		const label = container.querySelector('[data-testid="project-path"]');
		expect(label?.className.split(" ")).toEqual(
			expect.arrayContaining(["font-mono", "text-xs", "text-text-secondary"]),
		);
		await act(async () => {
			setCardListDisplay("codeFontForNames", false);
		});
		expect(label?.classList.contains("font-mono")).toBe(false);
		expect(label?.classList.contains("font-medium")).toBe(true);
	});

	it("shows the Diagnostics button by default and hides only the shortcut when disabled", async () => {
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
		await act(async () => {
			setCardListDisplay("showDiagnosticsButton", false);
		});
		expect(container.querySelector('[aria-label="Open diagnostics"]')).toBeNull();
		expect(container.textContent).toContain("Help → Diagnostics…");
	});

	it("hides the task Usage button when its preference is off", async () => {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<TopBar selectedTaskId="task-1" taskUsageSlot={<button type="button" aria-label="Usage" />} />
				</TooltipProvider>,
			),
		);
		expect(container.querySelector('[aria-label="Usage"]')).not.toBeNull();
		await act(async () => {
			setCardListDisplay("showUsageButton", false);
		});
		expect(container.querySelector('[aria-label="Usage"]')).toBeNull();
		await act(async () => {
			setCardListDisplay("showUsageButton", true);
		});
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
