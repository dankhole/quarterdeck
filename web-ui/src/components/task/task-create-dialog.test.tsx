import type { ComponentProps, ReactNode } from "react";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskCreateDialog } from "@/components/task/task-create-dialog";
import type * as DialogComponents from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeProjectSummary } from "@/runtime/types";
import { installTestClassicStyle } from "@/test-utils/classic-style";
import type { TaskImage } from "@/types";

const { piModelsQuery, dialogFixture } = vi.hoisted(() => ({ piModelsQuery: vi.fn(), dialogFixture: { real: false } }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ runtime: { piModels: { query: piModelsQuery } } }),
}));

vi.mock("@/components/ui/dialog", async (importOriginal) => {
	const real = await importOriginal<typeof DialogComponents>();
	return {
		...real,
		Dialog: (props: ComponentProps<typeof real.Dialog>) =>
			dialogFixture.real ? <real.Dialog {...props} /> : props.open ? <div>{props.children}</div> : null,
		DialogHeader: (props: ComponentProps<typeof real.DialogHeader>) =>
			dialogFixture.real ? (
				<real.DialogHeader {...props} />
			) : (
				<header>
					<h1>{props.title}</h1>
					{props.children}
				</header>
			),
		DialogBody: ({ children }: { children: ReactNode }) => <div>{children}</div>,
		DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	};
});

vi.mock("@/components/git/branch-select-dropdown", () => ({
	BranchSelectDropdown: ({
		options,
		selectedValue,
		onSelect,
		disabled,
		groupBranchesByFolder,
		portalContainer,
	}: {
		options: Array<{ value: string; label: string }>;
		selectedValue: string;
		onSelect: (value: string) => void;
		disabled?: boolean;
		groupBranchesByFolder?: boolean;
		portalContainer?: HTMLElement | null;
	}) => (
		<select
			name="base-ref"
			data-group-folders={groupBranchesByFolder}
			data-local-portal={portalContainer !== null && portalContainer !== undefined}
			aria-label="Base ref"
			value={selectedValue}
			onChange={(event) => onSelect(event.currentTarget.value)}
			disabled={disabled}
		>
			{options.map((option) => (
				<option key={option.value} value={option.value}>
					{option.label}
				</option>
			))}
		</select>
	),
}));

vi.mock("@/components/task/task-agent-selector", () => ({
	TaskAgentSelector: ({
		agents,
		value,
		onValueChange,
	}: {
		agents: Array<{ id: string; label: string }>;
		value: string;
		onValueChange: (value: "claude" | "codex" | "pi") => void;
	}) => (
		<select
			name="agent-harness"
			aria-label="Task harness"
			value={value}
			onChange={(event) => onValueChange(event.currentTarget.value as "claude" | "codex" | "pi")}
		>
			{agents.map((agent) => (
				<option key={agent.id} value={agent.id}>
					{agent.label}
				</option>
			))}
		</select>
	),
}));

type DialogProps = ComponentProps<typeof TaskCreateDialog>;

interface HarnessProps {
	open?: boolean;
	onOpenChange?: DialogProps["onOpenChange"];
	projectPicker?: DialogProps["projectPicker"];
	projectId?: DialogProps["projectId"];
	submissionDisabled?: boolean;
	submitting?: boolean;
	initialPrompt: string;
	initialBranchName?: string;
	onGenerateBranchName?: () => void;
	groupBranchesByFolder?: boolean;
	initialImages?: TaskImage[];
	onCreate?: DialogProps["onCreate"];
	onCreateAndStart?: DialogProps["onCreateAndStart"];
	onCreateStartAndOpen?: DialogProps["onCreateStartAndOpen"];
	onCreateMultiple?: DialogProps["onCreateMultiple"];
	baseRef?: string;
	baseRefWarning?: string;
	requireExplicitBaseRef?: boolean;
}

function createImage(id: string): TaskImage {
	return {
		id,
		data: "ZmFrZQ==",
		mimeType: "image/png",
		name: `${id}.png`,
	};
}

const projects = (
	[
		{ id: "project-1", name: "client", displayName: "Store", path: "/west/client" },
		{ id: "project-2", name: "Store", path: "/east/store" },
		{ id: "missing", name: "Missing", path: "/missing", availability: { status: "unavailable", reason: "missing" } },
	] as const
).map<RuntimeProjectSummary>((project) => ({
	...project,
	boardRevision: 0,
	taskCounts: { in_progress: 0, review: 0, trash: 0 },
}));

function Harness({
	open = true,
	onOpenChange = () => {},
	projectPicker,
	projectId = "project-1",
	submissionDisabled,
	submitting,
	initialPrompt,
	initialBranchName = "",
	onGenerateBranchName = () => {},
	initialImages = [],
	groupBranchesByFolder,
	onCreate = () => "task-1",
	onCreateAndStart = () => "task-2",
	onCreateStartAndOpen = () => "task-3",
	onCreateMultiple = (prompts) => prompts.map((taskPrompt, index) => `${taskPrompt}-${index}`),
	baseRef = "main",
	baseRefWarning,
	requireExplicitBaseRef,
}: HarnessProps): React.ReactElement {
	const [prompt, setPrompt] = useState(initialPrompt);
	const [images, setImages] = useState<TaskImage[]>(initialImages);
	const [agentId, setAgentId] = useState<"claude" | "codex" | "pi">("claude");
	const [useWorktree, setUseWorktree] = useState(true);
	const [createFeatureBranch, setCreateFeatureBranch] = useState(false);
	const [branchName, setBranchName] = useState(initialBranchName);
	return (
		<TooltipProvider>
			<TaskCreateDialog
				open={open}
				onOpenChange={onOpenChange}
				projectPicker={projectPicker}
				submissionDisabled={submissionDisabled}
				submitting={submitting}
				prompt={prompt}
				onPromptChange={setPrompt}
				images={images}
				onImagesChange={setImages}
				agentOptions={[
					{
						id: "claude",
						label: "Claude Code",
						binary: "claude",
						command: "claude",
						defaultArgs: [],
						status: "installed",
						statusMessage: null,
						installed: true,
						configured: true,
					},
					{
						id: "codex",
						label: "OpenAI Codex",
						binary: "codex",
						command: "codex",
						defaultArgs: [],
						status: "installed",
						statusMessage: null,
						installed: true,
						configured: false,
					},
					{
						id: "pi",
						label: "Pi",
						binary: "pi",
						command: "pi",
						defaultArgs: [],
						status: "installed",
						statusMessage: null,
						installed: true,
						configured: false,
					},
				]}
				agentId={agentId}
				onAgentIdChange={setAgentId}
				onPiOptionsChange={() => {}}
				onCreate={onCreate}
				onCreateAndStart={onCreateAndStart}
				onCreateStartAndOpen={onCreateStartAndOpen}
				onCreateMultiple={onCreateMultiple}
				useWorktree={useWorktree}
				onUseWorktreeChange={setUseWorktree}
				createFeatureBranch={createFeatureBranch}
				onCreateFeatureBranchChange={setCreateFeatureBranch}
				branchName={branchName}
				onBranchNameEdit={setBranchName}
				onGenerateBranchName={onGenerateBranchName}
				isGeneratingBranchName={false}
				projectId={projectId}
				currentBranch="main"
				branchRef={baseRef}
				branchOptions={[
					{ value: "main", label: "main" },
					...(baseRef.startsWith("origin/") ? [{ value: baseRef, label: baseRef }] : []),
				]}
				baseRefWarning={baseRefWarning}
				requireExplicitBaseRef={requireExplicitBaseRef}
				groupBranchesByFolder={groupBranchesByFolder}
				onBranchRefChange={() => {}}
				defaultBaseRef="main"
				onSetDefaultBaseRef={() => {}}
			/>
		</TooltipProvider>
	);
}

function findButtonByText(container: HTMLElement, text: string): HTMLButtonElement {
	const button = Array.from(container.querySelectorAll("button")).find((candidate) =>
		candidate.textContent?.replace(/\s+/g, " ").trim().includes(text),
	);
	if (!(button instanceof HTMLButtonElement)) {
		throw new Error(`Expected button with text "${text}".`);
	}
	return button;
}

function requireTextarea(container: HTMLElement): HTMLTextAreaElement {
	const textarea = container.querySelector('textarea[aria-label="Task prompt"]');
	if (!(textarea instanceof HTMLTextAreaElement)) {
		throw new Error("Expected a task prompt textarea.");
	}
	return textarea;
}

function requireProjectTrigger(container: HTMLElement): HTMLButtonElement {
	const button = container.querySelector<HTMLButtonElement>('button[aria-label^="Project:"]');
	if (!button) throw new Error("Expected a Project selector.");
	return button;
}

function pressEnter(target: EventTarget, modifiers: KeyboardEventInit) {
	const options = { key: "Enter", code: "Enter", bubbles: true, cancelable: true, ...modifiers };
	target.dispatchEvent(new KeyboardEvent("keydown", options));
	target.dispatchEvent(new KeyboardEvent("keyup", options));
}

function findSwitchByLabel(container: HTMLElement, text: string): HTMLButtonElement {
	const label = Array.from(container.querySelectorAll("label")).find(
		(candidate) => candidate.textContent?.trim() === text,
	);
	const toggle = label?.querySelector('button[role="switch"]');
	if (!(toggle instanceof HTMLButtonElement) || label?.htmlFor !== toggle.id) {
		throw new Error(`Expected a labelled switch for "${text}".`);
	}
	return toggle;
}

describe("TaskCreateDialog", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		dialogFixture.real = false;
		localStorage.clear();
		piModelsQuery.mockReset().mockRejectedValue(new Error("No procedure found on older runtime"));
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
		localStorage.clear();
	});

	it("returns focus to the terminal after closing a triggerless dialog", async () => {
		dialogFixture.real = true;
		const render = (open: boolean) => (
			<>
				<textarea aria-label="Terminal input" />
				<Harness open={open} initialPrompt="" />
			</>
		);
		await act(async () => root.render(render(false)));
		const terminal = container.querySelector("textarea");
		terminal?.focus();
		expect(document.activeElement).toBe(terminal);
		await act(async () => root.render(render(true)));
		const dialog = document.querySelector('[role="dialog"]');
		const close = dialog?.querySelector('[aria-label="Close dialog"]');
		expect(close?.classList.contains("size-6")).toBe(true);
		expect(close?.querySelector("svg")?.getAttribute("width")).toBe("16");
		const title = close?.parentElement?.querySelector("h2");
		expect(title?.classList.contains("text-sm")).toBe(true);
		expect(title?.querySelector("svg")?.getAttribute("width")).toBe("14");
		expect(dialog?.contains(document.activeElement)).toBe(true);
		await act(async () => root.render(render(false)));
		await vi.waitFor(() => expect(document.activeElement).toBe(terminal));
	});

	it.each([false, true])("keeps the draft when choosing a destination (Classic: %s)", async (classic) => {
		dialogFixture.real = true;
		const style = installTestClassicStyle();
		const onSelect = vi.fn();
		const render = (projectId: string) =>
			root.render(
				<Harness
					initialPrompt={"1. Draft changelog\n2. Ship beta"}
					initialImages={[createImage("attachment")]}
					projectPicker={{ projects, onSelect }}
					projectId={projectId}
				/>,
			);
		try {
			await act(async () => {
				style.set(classic);
				render("project-1");
			});
			const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
			const prompt = requireTextarea(dialog);
			await act(async () => vi.waitFor(() => expect(document.activeElement).toBe(prompt)));
			const trigger = requireProjectTrigger(dialog);
			expect(trigger.labels?.[0]?.textContent).toBe("Project");
			expect(trigger.labels?.[0]?.parentElement?.parentElement?.querySelector("h2")?.textContent).toBe("New task");
			expect(trigger.querySelector("svg.lucide-folder-kanban")).not.toBeNull();
			expect(trigger.textContent).toBe("Store — /west/client");
			await act(async () => trigger.click());
			const menu = dialog.querySelector('[role="dialog"]')!;
			const choices = Array.from(menu.querySelectorAll("button"));
			expect(choices.map((choice) => choice.textContent)).toEqual(["Store — /west/client", "Store — /east/store"]);
			await act(async () => choices[1]?.click());
			expect(onSelect).toHaveBeenCalledExactlyOnceWith("project-2");
			expect(trigger.textContent).toBe("Store — /west/client");
			await act(async () => render("project-2"));
			expect(trigger.textContent).toBe("Store — /east/store");
			expect(requireTextarea(dialog)).toBe(prompt);
			expect(prompt.value).toBe("1. Draft changelog\n2. Ship beta");
			expect(dialog.querySelector('[aria-label="Preview attachment.png"]')).not.toBeNull();

			await act(async () => findButtonByText(dialog, "Split into 2 tasks").click());
			const secondPrompt = dialog.querySelector<HTMLInputElement>('input[name="task-prompt-2"]')!;
			await act(async () => {
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
					secondPrompt,
					"Edit beta notes",
				);
				secondPrompt.dispatchEvent(new Event("input", { bubbles: true }));
			});
			await act(async () => render("project-1"));
			expect(dialog.querySelector('input[name="task-prompt-2"]')).toBe(secondPrompt);
			expect(secondPrompt.value).toBe("Edit beta notes");
		} finally {
			act(() => style.dispose());
		}
	});

	it("shows destination loading and errors inline without locking the draft", async () => {
		const onSelect = vi.fn();
		await act(async () =>
			root.render(
				<Harness
					initialPrompt="Keep writing"
					projectPicker={{ projects, onSelect, disabled: true, status: "Loading project settings…" }}
					submissionDisabled
				/>,
			),
		);
		expect(container.querySelector('[role="status"]')?.textContent).toBe("Loading project settings…");
		expect(requireProjectTrigger(container).disabled).toBe(true);
		const prompt = requireTextarea(container);
		expect(prompt.disabled).toBe(false);
		await act(async () =>
			root.render(
				<Harness
					initialPrompt="Keep writing"
					projectPicker={{ projects, onSelect, error: "Could not load this project. Choose another project." }}
					submissionDisabled
				/>,
			),
		);
		expect(container.querySelector('[role="alert"]')?.textContent).toBe(
			"Could not load this project. Choose another project.",
		);
		expect(requireProjectTrigger(container).disabled).toBe(false);
		expect(requireTextarea(container)).toBe(prompt);
	});

	it("blocks every submit action while a destination is not ready, including keyboard shortcuts", async () => {
		const onCreate = vi.fn(() => null);
		const onCreateAndStart = vi.fn(() => null);
		const onCreateStartAndOpen = vi.fn(() => null);
		const onCreateMultiple = vi.fn(() => []);
		const render = (submissionDisabled: boolean) =>
			root.render(
				<Harness
					initialPrompt={"1. Draft changelog\n2. Ship beta"}
					{...{ onCreate, onCreateAndStart, onCreateStartAndOpen, onCreateMultiple, submissionDisabled }}
				/>,
			);
		await act(async () => render(true));
		expect(findButtonByText(container, "Create").disabled).toBe(true);
		expect(findButtonByText(container, "Start").disabled).toBe(true);
		expect(container.querySelector<HTMLButtonElement>('[aria-label="More start options"]')?.disabled).toBe(true);
		await act(async () => {
			const prompt = requireTextarea(container);
			pressEnter(prompt, { ctrlKey: true, altKey: true });
			pressEnter(prompt, { ctrlKey: true });
			pressEnter(prompt, { ctrlKey: true, shiftKey: true });
		});
		expect(onCreate).not.toHaveBeenCalled();
		expect(onCreateAndStart).not.toHaveBeenCalled();
		expect(onCreateStartAndOpen).not.toHaveBeenCalled();
		await act(async () => render(false));
		await act(async () => pressEnter(requireTextarea(container), { ctrlKey: true, shiftKey: true }));
		expect(onCreateStartAndOpen).toHaveBeenCalledOnce();

		await act(async () => render(true));
		await act(async () => findButtonByText(container, "Split into 2 tasks").click());
		expect(findButtonByText(container, "Create 2 tasks").disabled).toBe(true);
		const input = container.querySelector<HTMLInputElement>('input[name="task-prompt-1"]')!;
		await act(async () => pressEnter(input, { ctrlKey: true }));
		expect(onCreateMultiple).not.toHaveBeenCalled();
	});

	it("freezes the draft, closes the project picker, and prevents dismissal until submission settles", async () => {
		dialogFixture.real = true;
		const onOpenChange = vi.fn();
		const onSelect = vi.fn();
		const render = (submitting: boolean) =>
			root.render(
				<Harness
					initialPrompt={"1. Draft changelog\n2. Ship beta"}
					onOpenChange={onOpenChange}
					projectPicker={{ projects, onSelect }}
					submitting={submitting}
				/>,
			);
		await act(async () => render(false));
		const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
		await act(async () => vi.waitFor(() => expect(document.activeElement).toBe(requireTextarea(dialog))));
		await act(async () => findButtonByText(dialog, "Split into 2 tasks").click());
		const firstPrompt = dialog.querySelector<HTMLInputElement>('input[name="task-prompt-1"]')!;
		await act(async () => vi.waitFor(() => expect(document.activeElement).toBe(firstPrompt)));
		await act(async () => requireProjectTrigger(dialog).click());
		expect(dialog.querySelector('[role="dialog"]')).not.toBeNull();
		await act(async () => render(true));
		expect(dialog.querySelector('[role="dialog"]')).toBeNull();
		expect(dialog.querySelector('[role="status"]')?.textContent).toBe("Creating tasks…");
		expect(requireProjectTrigger(dialog).disabled).toBe(true);
		expect(dialog.querySelector('input[name="task-prompt-1"]')?.matches(":disabled")).toBe(true);
		expect(findButtonByText(dialog, "Add task").matches(":disabled")).toBe(true);
		expect(findButtonByText(dialog, "Back to single prompt").matches(":disabled")).toBe(true);
		expect(findSwitchByLabel(dialog, "Create more").matches(":disabled")).toBe(true);
		const close = dialog.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')!;
		expect(close.matches(":disabled")).toBe(true);
		await act(async () => {
			close.click();
			dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(onSelect).not.toHaveBeenCalled();
		await act(async () => render(false));
		expect(dialog.querySelector('[role="status"]')).toBeNull();
		expect(dialog.querySelector<HTMLInputElement>('input[name="task-prompt-1"]')?.value).toBe("Draft changelog");
		await act(async () => {
			dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
	});

	it.each(["ctrlKey", "metaKey"] as const)("creates multiple tasks once with %s+Enter", async (modifier) => {
		const onCreateMultiple = vi.fn(() => ["task-1", "task-2"]);
		await act(async () => {
			root.render(
				<Harness initialPrompt={"1. Draft changelog\n2. Ship beta"} onCreateMultiple={onCreateMultiple} />,
			);
		});
		await act(async () => findButtonByText(container, "Split into 2 tasks").click());
		const input = container.querySelector<HTMLInputElement>('input[name="task-prompt-1"]');
		expect(input).not.toBeNull();
		await act(async () => {
			input?.dispatchEvent(
				new KeyboardEvent("keydown", { key: "Enter", [modifier]: true, bubbles: true, cancelable: true }),
			);
		});
		expect(onCreateMultiple).toHaveBeenCalledExactlyOnceWith(["Draft changelog", "Ship beta"], {
			keepDialogOpen: false,
		});
	});

	it("shows a Work pull request warning and requires an explicit base even if isolation is turned off", async () => {
		const onCreate = vi.fn();
		await act(async () =>
			root.render(
				<Harness
					initialPrompt="Review ACME-1"
					baseRef=""
					baseRefWarning="The pull request head is unavailable."
					requireExplicitBaseRef
					onCreate={onCreate}
				/>,
			),
		);
		expect(container.textContent).toContain("The pull request head is unavailable. Choose a base ref to continue.");
		expect(findButtonByText(container, "Create").disabled).toBe(true);
		await act(async () => findSwitchByLabel(container, "Use isolated worktree").click());
		expect(findButtonByText(container, "Create").disabled).toBe(true);
		await act(async () => findButtonByText(container, "Create").click());
		expect(onCreate).not.toHaveBeenCalled();
		await act(async () =>
			root.render(
				<Harness
					initialPrompt="Review ACME-1"
					baseRef="origin/acme-1"
					requireExplicitBaseRef
					onCreate={onCreate}
				/>,
			),
		);
		expect(container.textContent).toContain("origin/acme-1");
		expect(findButtonByText(container, "Create").disabled).toBe(false);
	});

	it("groups agent and workspace controls and keeps list splitting in the composer toolbar", async () => {
		await act(async () => root.render(<Harness initialPrompt={"- First task\n- Second task"} />));
		const groups = [...container.querySelectorAll("section[aria-labelledby]")];
		const headings = groups.map((group) => document.getElementById(group.getAttribute("aria-labelledby")!));
		expect(headings.map((heading) => heading?.textContent)).toEqual(["Agent", "Workspace"]);
		expect(headings.every((heading) => heading?.classList.contains("text-text-primary"))).toBe(true);
		expect(groups.every((group) => !group.classList.contains("border"))).toBe(true);
		expect(groups[0]?.querySelector('[aria-label="Task harness"]')).not.toBeNull();
		expect(groups[1]?.querySelector('select[name="base-ref"]')).not.toBeNull();
		const toolbar = container.querySelector<HTMLElement>(".kb-prompt-toolbar")!;
		expect(container.querySelector('[aria-label^="Project:"]')).toBeNull();
		expect(toolbar.textContent).toContain("mention a file");
		expect(toolbar.textContent).toContain("paste images");
		expect(toolbar.textContent).toContain("paste a list to create several tasks");
		expect(findButtonByText(toolbar, "Split into 2 tasks")).toBeDefined();
	});

	it("keeps framed option groups in Classic and preserves the draft across a style change", async () => {
		const style = installTestClassicStyle();
		try {
			await act(async () => root.render(<Harness initialPrompt="Keep this draft" />));
			expect(container.querySelectorAll("section.border h3.kb-meta-text")).toHaveLength(2);
			const prompt = requireTextarea(container);
			act(() => style.set(false));
			expect(container.querySelectorAll("section.border")).toHaveLength(0);
			expect(requireTextarea(container)).toBe(prompt);
			expect(prompt.value).toBe("Keep this draft");
		} finally {
			act(() => style.dispose());
		}
	});

	it("shows an editable branch pill and keeps branch generation beside the workspace toggles", async () => {
		const generate = vi.fn();
		await act(async () =>
			root.render(
				<Harness
					initialPrompt="Checkout retry"
					initialBranchName="quarterdeck/checkout-retry"
					onGenerateBranchName={generate}
				/>,
			),
		);
		const toggle = findSwitchByLabel(container, "Create feature branch");
		expect(container.querySelector('[name="feature-branch-name"]')).toBeNull();
		await act(async () => toggle.click());
		const branch = container.querySelector<HTMLInputElement>('[name="feature-branch-name"]');
		expect(branch?.labels?.[0]?.textContent).toBe("Feature branch name");
		expect(branch?.value).toBe("quarterdeck/checkout-retry");
		expect(branch?.title).toBe(branch?.value);
		expect(branch?.classList.contains("font-mono")).toBe(true);
		expect(branch?.closest("label")?.parentElement).toBe(toggle.parentElement?.nextElementSibling);
		await act(async () => {
			if (!branch) throw new Error("Missing branch name input");
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(branch, "feature/edited");
			branch.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(branch?.title).toBe("feature/edited");
		const generateButton = container.querySelector<HTMLButtonElement>(
			'[aria-label="Generate branch name from prompt"]',
		);
		await act(async () => generateButton?.click());
		expect(generate).toHaveBeenCalledOnce();
	});

	it("shows Pi starting models only for Pi and does not block creation when discovery fails", async () => {
		const onCreate = vi.fn(() => "pi-task");
		await act(async () => root.render(<Harness initialPrompt="Pi work" onCreate={onCreate} />));
		expect(piModelsQuery).not.toHaveBeenCalled();
		const harness = container.querySelector<HTMLSelectElement>('[aria-label="Task harness"]');
		if (!harness) throw new Error("Missing harness selector");
		await act(async () => {
			harness.value = "pi";
			harness.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(piModelsQuery.mock.calls).toEqual([[], [{ cachedOnly: true }]]);
		expect(container.querySelector('[aria-label="Starting model"]')?.textContent).toContain("Pi default");
		expect(container.querySelector('[role="status"]')?.textContent).toContain("You can still start with Pi default");
		await act(async () => findButtonByText(container, "Create").click());
		expect(onCreate).toHaveBeenCalledOnce();
	});

	it("keeps the last task row without creating tasks when remove is clicked", async () => {
		const onCreateMultiple = vi.fn(() => ["task-1"]);
		await act(async () => {
			root.render(
				<Harness initialPrompt={"1. Draft changelog\n2. Ship beta"} onCreateMultiple={onCreateMultiple} />,
			);
		});
		await act(async () => findButtonByText(container, "Split into 2 tasks").click());
		await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Remove task 2"]')?.click());
		await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Remove task 1"]')?.click());
		expect(onCreateMultiple).not.toHaveBeenCalled();
		const inputs = container.querySelectorAll<HTMLInputElement>('input[placeholder="Describe the task..."]');
		expect(inputs).toHaveLength(1);
		expect(inputs[0]?.value).toBe("Draft changelog");
	});

	it("switches to multi-task mode and merges edits back into the single prompt", async () => {
		await act(async () => {
			root.render(<Harness initialPrompt={"1. Draft changelog\n2. Ship beta"} />);
		});

		await act(async () => {
			findButtonByText(container, "Split into 2 tasks").click();
		});

		expect(container.textContent).toContain("New tasks (2)");

		const multiPromptInputs = Array.from(container.querySelectorAll('input[placeholder="Describe the task..."]'));
		const secondPromptInput = multiPromptInputs[1];
		if (!(secondPromptInput instanceof HTMLInputElement)) {
			throw new Error("Expected the second multi-task input.");
		}

		await act(async () => {
			const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
			valueSetter?.call(secondPromptInput, "Prepare release notes");
			secondPromptInput.dispatchEvent(new Event("input", { bubbles: true }));
		});

		await act(async () => {
			findButtonByText(container, "Back to single prompt").click();
		});

		expect(requireTextarea(container).value).toBe("1. Draft changelog\n2. Prepare release notes");
	});

	it("resets the composer when create-more is enabled and a task is created", async () => {
		const onCreate = vi.fn(() => "task-1");

		await act(async () => {
			root.render(
				<Harness initialPrompt="Review login flow" initialImages={[createImage("img-1")]} onCreate={onCreate} />,
			);
		});

		const createMoreToggle = findSwitchByLabel(container, "Create more");

		await act(async () => {
			createMoreToggle.click();
		});

		await act(async () => {
			findButtonByText(container, "Create").click();
		});

		expect(onCreate).toHaveBeenCalledWith({ keepDialogOpen: true });
		expect(requireTextarea(container).value).toBe("");
		expect(container.querySelector("[data-task-image-preview]")).toBeNull();
		expect(container.textContent).toContain("New task");
	});

	it.each([false, true])(
		"passes folder grouping %s and the dialog-local portal to the branch picker",
		async (groupBranchesByFolder) => {
			await act(async () =>
				root.render(<Harness initialPrompt="Task" groupBranchesByFolder={groupBranchesByFolder} />),
			);
			const picker = container.querySelector('select[name="base-ref"]');
			expect(picker?.getAttribute("data-group-folders")).toBe(String(groupBranchesByFolder));
			expect(picker?.getAttribute("data-local-portal")).toBe("true");
		},
	);

	it("preserves feature-branch selection while isolation disables branch controls", async () => {
		await act(async () => {
			root.render(<Harness initialPrompt="Review login flow" />);
		});

		const isolationToggle = findSwitchByLabel(container, "Use isolated worktree");
		const featureBranchToggle = findSwitchByLabel(container, "Create feature branch");
		const baseRef = container.querySelector<HTMLSelectElement>('select[aria-label="Base ref"]');
		expect(isolationToggle.getAttribute("aria-checked")).toBe("true");
		expect(featureBranchToggle.getAttribute("aria-checked")).toBe("false");
		expect(featureBranchToggle.disabled).toBe(false);
		expect(baseRef?.disabled).toBe(false);

		await act(async () => featureBranchToggle.click());
		expect(featureBranchToggle.getAttribute("aria-checked")).toBe("true");
		expect(container.querySelector('input[name="feature-branch-name"]')).not.toBeNull();

		await act(async () => isolationToggle.click());
		expect(isolationToggle.getAttribute("aria-checked")).toBe("false");
		expect(featureBranchToggle.disabled).toBe(true);
		expect(baseRef?.disabled).toBe(true);
		expect(container.querySelector('input[name="feature-branch-name"]')).toBeNull();
		expect(container.textContent).toContain("Without isolation, the task runs directly on");

		await act(async () => featureBranchToggle.click());
		expect(featureBranchToggle.getAttribute("aria-checked")).toBe("true");

		await act(async () => isolationToggle.click());
		expect(featureBranchToggle.disabled).toBe(false);
		expect(baseRef?.disabled).toBe(false);
		expect(container.querySelector('input[name="feature-branch-name"]')).not.toBeNull();

		await act(async () => featureBranchToggle.click());
		expect(featureBranchToggle.getAttribute("aria-checked")).toBe("false");
		expect(container.querySelector('input[name="feature-branch-name"]')).toBeNull();
	});

	it("renders the task harness picker in the create flow", async () => {
		await act(async () => {
			root.render(<Harness initialPrompt="Review login flow" />);
		});

		const selector = container.querySelector('select[aria-label="Task harness"]') as HTMLSelectElement | null;
		expect(selector).toBeInstanceOf(HTMLSelectElement);
		expect(selector?.value).toBe("claude");

		await act(async () => {
			const valueSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
			valueSetter?.call(selector, "codex");
			selector?.dispatchEvent(new Event("change", { bubbles: true }));
		});

		expect(selector?.value).toBe("codex");
	});
});
