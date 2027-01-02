import type { ComponentProps, ReactNode } from "react";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskCreateDialog } from "@/components/task/task-create-dialog";
import { startImageRead } from "@/components/task/task-prompt-composer.test-helpers";
import type * as DialogComponents from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeProjectSummary } from "@/runtime/types";
import { LocalStorageKey } from "@/storage/local-storage-store";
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
	piUnavailable?: boolean;
	folderOnly?: boolean;
	initialBranchName?: string;
	onGenerateBranchName?: () => void;
	groupBranchesByFolder?: boolean;
	initialImages?: TaskImage[];
	onCreateAndStart?: DialogProps["onCreateAndStart"];
	onCreateStartAndOpen?: DialogProps["onCreateStartAndOpen"];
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
	piUnavailable = false,
	folderOnly = false,
	initialBranchName = "",
	onGenerateBranchName = () => {},
	initialImages = [],
	groupBranchesByFolder,
	onCreateAndStart = () => "task-2",
	onCreateStartAndOpen = () => "task-3",
	baseRef = "main",
	baseRefWarning,
	requireExplicitBaseRef,
}: HarnessProps): React.ReactElement {
	const [prompt, setPrompt] = useState(initialPrompt);
	const [images, setImages] = useState<TaskImage[]>(initialImages);
	const [agentId, setAgentId] = useState<"claude" | "codex" | "pi">("claude");
	const [useWorktree, setUseWorktree] = useState(!folderOnly);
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
						status: piUnavailable ? "missing" : "installed",
						statusMessage: null,
						installed: !piUnavailable,
						configured: false,
					},
				]}
				agentId={agentId}
				onAgentIdChange={setAgentId}
				onPiOptionsChange={() => {}}
				onCreateAndStart={onCreateAndStart}
				onCreateStartAndOpen={onCreateStartAndOpen}
				folderOnly={folderOnly}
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
	const textarea = container.querySelector('textarea[name="task-prompt"]');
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
		vi.restoreAllMocks();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
		localStorage.clear();
	});

	it("identifies a temporary alternative without changing the remembered agent", async () => {
		localStorage.setItem(LocalStorageKey.TaskCreateLastAgentId, "pi");
		await act(async () => root.render(<Harness initialPrompt="" piUnavailable />));
		expect(container.textContent).toContain("Pi is unavailable. This task will use Claude.");
		expect(localStorage.getItem(LocalStorageKey.TaskCreateLastAgentId)).toBe("pi");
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
		expect(title?.textContent).toBe("New task");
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
			expect(dialog.classList.contains("kb-task-create-dialog")).toBe(!classic);
			const prompt = requireTextarea(dialog);
			expect(prompt.labels?.[0]?.textContent).toBe(classic ? undefined : "Instructions");
			expect(prompt.getAttribute("aria-label")).toBe(classic ? "Task prompt" : null);
			await act(async () => vi.waitFor(() => expect(document.activeElement).toBe(prompt)));
			const trigger = requireProjectTrigger(dialog);
			expect(trigger.labels?.[0]?.textContent).toBe("Project");
			const pickerLabels = Array.from(
				dialog.querySelectorAll(".kb-floating-picker > .kb-floating-label"),
				(label) => label.textContent,
			);
			if (classic) expect(pickerLabels).toEqual([]);
			else {
				expect(pickerLabels).toEqual(expect.arrayContaining(["Project", "Harness", "Base ref"]));
				expect(dialog.querySelector(".kb-prompt-composer > .kb-floating-label")).toBe(prompt.labels?.[0]);
			}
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
			const finish = startImageRead(dialog, "paste", "pending.png");
			await act(async () => render("project-2"));
			await act(async () => finish());
			expect(dialog.querySelector('[aria-label="Preview pending.png"]')).not.toBeNull();
			expect(trigger.textContent).toBe("Store — /east/store");
			expect(requireTextarea(dialog)).toBe(prompt);
			expect(prompt.value).toBe("1. Draft changelog\n2. Ship beta");
			expect(dialog.querySelector('[aria-label="Preview attachment.png"]')).not.toBeNull();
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

	it("blocks launch actions while a destination is not ready", async () => {
		const onCreateAndStart = vi.fn(() => null);
		const onCreateStartAndOpen = vi.fn(() => null);
		await act(async () =>
			root.render(
				<Harness
					initialPrompt="Draft release notes"
					{...{ onCreateAndStart, onCreateStartAndOpen }}
					submissionDisabled
				/>,
			),
		);
		expect(findButtonByText(container, "Start task").disabled).toBe(true);
		expect(findButtonByText(container, "Start and open").disabled).toBe(true);
		await act(async () => {
			const prompt = requireTextarea(container);
			pressEnter(prompt, { ctrlKey: true });
			pressEnter(prompt, { ctrlKey: true, shiftKey: true });
		});
		expect(onCreateAndStart).not.toHaveBeenCalled();
		expect(onCreateStartAndOpen).not.toHaveBeenCalled();
	});

	it("keeps launch shortcuts and ignores the former save-only shortcut", async () => {
		const onCreateAndStart = vi.fn(() => null);
		const onCreateStartAndOpen = vi.fn(() => null);
		await act(async () =>
			root.render(<Harness initialPrompt="Draft release notes" {...{ onCreateAndStart, onCreateStartAndOpen }} />),
		);
		const prompt = requireTextarea(container);
		await act(async () => {
			pressEnter(prompt, { ctrlKey: true, altKey: true });
			pressEnter(prompt, { ctrlKey: true, altKey: true, shiftKey: true });
		});
		expect(onCreateAndStart).not.toHaveBeenCalled();
		expect(onCreateStartAndOpen).not.toHaveBeenCalled();
		expect([...container.querySelectorAll("button")].map((button) => button.textContent?.trim())).not.toContain(
			"Create",
		);
		await act(async () => pressEnter(prompt, { ctrlKey: true }));
		expect(onCreateAndStart).toHaveBeenCalledExactlyOnceWith({ keepDialogOpen: false });
		await act(async () => pressEnter(prompt, { ctrlKey: true, shiftKey: true }));
		expect(onCreateStartAndOpen).toHaveBeenCalledExactlyOnceWith({ keepDialogOpen: false });
		expect(findButtonByText(container, "Start and open")).toBeDefined();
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
		await act(async () => requireProjectTrigger(dialog).click());
		expect(dialog.querySelector('[role="dialog"]')).not.toBeNull();
		await act(async () => render(true));
		expect(dialog.querySelector('[role="dialog"]')).toBeNull();
		expect(dialog.querySelector('[role="status"]')?.textContent).toBe("Creating task…");
		expect(requireProjectTrigger(dialog).disabled).toBe(true);
		expect(requireTextarea(dialog).matches(":disabled")).toBe(true);
		expect(findButtonByText(dialog, "Start task").matches(":disabled")).toBe(true);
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
		expect(requireTextarea(dialog).value).toBe("1. Draft changelog\n2. Ship beta");
		await act(async () => {
			dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
	});

	it("shows a Work pull request warning and requires an explicit base even if isolation is turned off", async () => {
		const onCreateAndStart = vi.fn();
		await act(async () =>
			root.render(
				<Harness
					initialPrompt="Review ACME-1"
					baseRef=""
					baseRefWarning="The pull request head is unavailable."
					requireExplicitBaseRef
					onCreateAndStart={onCreateAndStart}
				/>,
			),
		);
		expect(container.textContent).toContain("The pull request head is unavailable. Choose a base ref to continue.");
		expect(findButtonByText(container, "Start task").disabled).toBe(true);
		await act(async () => findSwitchByLabel(container, "Use isolated worktree").click());
		expect(findButtonByText(container, "Start task").disabled).toBe(true);
		await act(async () => findButtonByText(container, "Start task").click());
		expect(onCreateAndStart).not.toHaveBeenCalled();
		await act(async () =>
			root.render(
				<Harness
					initialPrompt="Review ACME-1"
					baseRef="origin/acme-1"
					requireExplicitBaseRef
					onCreateAndStart={onCreateAndStart}
				/>,
			),
		);
		expect(container.textContent).toContain("origin/acme-1");
		expect(findButtonByText(container, "Start task").disabled).toBe(false);
	});

	it("groups agent and workspace controls and keeps list prompts intact", async () => {
		await act(async () => root.render(<Harness initialPrompt={"- First task\n- Second task"} />));
		const groups = [...container.querySelectorAll("section[aria-labelledby]")];
		const headings = groups.map((group) => document.getElementById(group.getAttribute("aria-labelledby")!));
		expect(headings.map((heading) => heading?.textContent)).toEqual(["Agent", "Workspace"]);
		expect(headings.every((heading) => heading?.classList.contains("sr-only"))).toBe(true);
		expect(groups.every((group) => !group.classList.contains("border"))).toBe(true);
		expect(groups[0]?.querySelector('[aria-label="Task harness"]')).not.toBeNull();
		expect(groups[1]?.querySelector('select[name="base-ref"]')).not.toBeNull();
		const footer = container.querySelector(".kb-dialog-footer");
		for (const label of ["Use isolated worktree", "Create feature branch", "Create more"]) {
			expect(footer?.contains(findSwitchByLabel(container, label))).toBe(true);
		}
		const toolbar = container.querySelector<HTMLElement>(".kb-prompt-toolbar")!;
		expect(container.querySelector('[aria-label^="Project:"]')).toBeNull();
		expect(toolbar.textContent).toContain("mention a file");
		expect(toolbar.textContent).toContain("paste images");
		expect(toolbar.textContent).not.toContain("paste a list to create several tasks");
		expect(toolbar.textContent).not.toContain("Split into");
		expect(requireTextarea(container).value).toBe("- First task\n- Second task");
	});

	it.each([false, true])(
		"puts the folder project notice beside the launch controls (Classic: %s)",
		async (classic) => {
			const style = installTestClassicStyle();
			try {
				await act(async () => {
					style.set(classic);
					root.render(<Harness initialPrompt="Review this folder" folderOnly baseRef="" />);
				});
				const start = findButtonByText(container, "Start task");
				const footer = start.closest(".kb-dialog-footer");
				const notice = "Folder project: tasks run directly in this folder without Git or isolated worktrees.";
				expect(footer?.textContent).toContain(notice);
				expect(footer?.contains(findSwitchByLabel(container, "Create more"))).toBe(true);
				expect(footer?.contains(findButtonByText(container, "Start and open"))).toBe(true);
				expect(start.disabled).toBe(false);
				const groups = [...container.querySelectorAll("section[aria-labelledby]")];
				expect(groups.map((group) => group.querySelector("h3")?.textContent)).toEqual(["Agent"]);
			} finally {
				act(() => style.dispose());
			}
		},
	);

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

	it("keeps the branch editor and generator with Base ref when enabled from the footer", async () => {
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
		expect(branch?.classList.contains("kb-floating-control")).toBe(true);
		expect(branch?.labels?.[0]?.classList.contains("kb-floating-label")).toBe(true);
		expect(
			container.querySelector('[aria-label="Generate branch name from prompt"]')?.classList.contains("size-[30px]"),
		).toBe(true);
		const branchGroup = branch?.closest(".kb-floating-field")?.parentElement;
		expect(toggle.closest(".kb-dialog-footer")).not.toBeNull();
		expect(branchGroup?.closest("section")?.querySelector('select[name="base-ref"]')).toBeTruthy();
		expect(branchGroup?.querySelector('[aria-label="Generate branch name from prompt"]')).toBeTruthy();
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
		const onCreateAndStart = vi.fn(() => "pi-task");
		await act(async () => root.render(<Harness initialPrompt="Pi work" onCreateAndStart={onCreateAndStart} />));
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
		await act(async () => findButtonByText(container, "Start task").click());
		expect(onCreateAndStart).toHaveBeenCalledOnce();
	});

	it("dismisses a pending file picker with Escape before closing the new task dialog", async () => {
		dialogFixture.real = true;
		const onOpenChange = vi.fn();
		await act(async () => root.render(<Harness initialPrompt="@file" onOpenChange={onOpenChange} />));
		const prompt = requireTextarea(document.body);
		await act(async () => {
			prompt.setSelectionRange(5, 5);
			prompt.click();
		});
		// The pending picker must own Escape before its loading hint appears.
		expect(document.querySelectorAll('[role="dialog"][hidden]')).toHaveLength(1);
		expect(document.querySelectorAll('[role="dialog"]:not([hidden])')).toHaveLength(1);
		const pressEscape = () =>
			act(async () => {
				prompt.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
			});
		await pressEscape();
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
		await pressEscape();
		expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
	});

	it("blocks both launch actions and shortcuts until all image reads settle, including errors", async () => {
		const onCreateAndStart = vi.fn(() => null);
		const onCreateStartAndOpen = vi.fn(() => null);
		await act(async () =>
			root.render(<Harness initialPrompt="Draft" {...{ onCreateAndStart, onCreateStartAndOpen }} />),
		);
		const finish = startImageRead(container, "picker", "first.png");
		const fail = startImageRead(container, "drop", "failed.png");
		const start = findButtonByText(container, "Start task");
		const open = findButtonByText(container, "Start and open");
		expect(start.disabled).toBe(true);
		expect(open.disabled).toBe(true);
		await act(async () => finish());
		expect(start.disabled).toBe(true);
		await act(async () => {
			start.click();
			open.click();
			pressEnter(requireTextarea(container), { ctrlKey: true });
			pressEnter(requireTextarea(container), { ctrlKey: true, shiftKey: true });
			pressEnter(document.body, { ctrlKey: true, shiftKey: true });
		});
		expect(onCreateAndStart).not.toHaveBeenCalled();
		expect(onCreateStartAndOpen).not.toHaveBeenCalled();
		await act(async () => fail("error"));
		expect(container.querySelector('[aria-label="Preview first.png"]')).not.toBeNull();
		expect(start.disabled).toBe(false);
		expect(open.disabled).toBe(false);
		await act(async () => pressEnter(requireTextarea(container), { ctrlKey: true, shiftKey: true }));
		expect(onCreateStartAndOpen).toHaveBeenCalledOnce();
	});

	it("discards a picker read that finishes after closing and reopening the dialog", async () => {
		const render = (open: boolean) => act(async () => root.render(<Harness initialPrompt="Draft" open={open} />));
		await render(true);
		const finish = startImageRead(container, "picker", "cancelled.png");
		await render(false);
		await render(true);
		expect(findButtonByText(container, "Start task").disabled).toBe(false);
		await act(async () => finish());
		expect(container.querySelector("[data-task-image-preview]")).toBeNull();
	});

	it("does not mutate a submitting draft when a drop finishes", async () => {
		await act(async () => root.render(<Harness initialPrompt="Draft" />));
		const finish = startImageRead(container, "drop", "late.png");
		await act(async () => root.render(<Harness initialPrompt="Draft" submitting />));
		await act(async () => finish());
		expect(container.querySelector("[data-task-image-preview]")).toBeNull();
	});

	it("resets the composer when create-more is enabled and a task is created", async () => {
		let accept!: (id: string) => void;
		const onCreateAndStart = vi.fn(() => new Promise<string>((resolve) => (accept = resolve)));

		await act(async () => {
			root.render(
				<Harness
					initialPrompt="Review login flow"
					initialImages={[createImage("img-1")]}
					onCreateAndStart={onCreateAndStart}
				/>,
			);
		});

		const createMoreToggle = findSwitchByLabel(container, "Create more");

		await act(async () => {
			createMoreToggle.click();
		});

		await act(async () => {
			findButtonByText(container, "Start task").click();
		});

		const finish = startImageRead(container, "paste", "previous.png");
		await act(async () => accept("task-1"));
		await act(async () => finish());
		expect(onCreateAndStart).toHaveBeenCalledWith({ keepDialogOpen: true });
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
