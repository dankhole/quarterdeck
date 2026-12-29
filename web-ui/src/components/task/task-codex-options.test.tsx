import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TaskCodexOptions } from "@/components/task/task-codex-options";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";
import type { RuntimeCodexOptions } from "@/runtime/types";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ runtime: { codexModels: { query } } }),
}));

const models = [
	{
		id: "model-a",
		model: "model-a",
		displayName: "Model A",
		defaultReasoningEffort: "medium",
		isDefault: true,
		supportedReasoningEfforts: [
			{ reasoningEffort: "low", description: "Quick answers" },
			{ reasoningEffort: "medium", description: "Balanced reasoning" },
		],
	},
	{
		id: "model-b",
		model: "model-b",
		displayName: "Model B",
		defaultReasoningEffort: "high",
		isDefault: false,
		supportedReasoningEfforts: [{ reasoningEffort: "high", description: "Deeper reasoning" }],
	},
];

function Harness({
	onChange,
	initial,
}: {
	onChange: (value: RuntimeCodexOptions | undefined) => void;
	initial?: RuntimeCodexOptions;
}) {
	const [value, setValue] = useState<RuntimeCodexOptions | undefined>(initial);
	return (
		<Dialog open onOpenChange={vi.fn()}>
			<DialogHeader title="New task" />
			<DialogBody>
				<TaskCodexOptions
					projectId="project-1"
					value={value}
					onValueChange={(next) => {
						setValue(next);
						onChange(next);
					}}
				/>
			</DialogBody>
		</Dialog>
	);
}

async function openMenu(label: string): Promise<void> {
	const trigger = document.querySelector(`button[aria-label="${label}"]`);
	if (!trigger) throw new Error(`Missing ${label}`);
	await act(async () => {
		trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
	});
}

async function choose(label: string): Promise<void> {
	const item = Array.from(document.querySelectorAll('[role="menuitem"]')).find((element) =>
		element.textContent?.startsWith(label),
	);
	if (!item) throw new Error(`Missing choice ${label}`);
	await act(async () => {
		item.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
	});
}

describe("TaskCodexOptions", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;
	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		query.mockReset().mockResolvedValue({ models });
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});
	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
			previousActEnvironment;
	});

	it("shows selectors and discovers models immediately without changing defaults", async () => {
		const onChange = vi.fn();
		await act(async () => root.render(<Harness onChange={onChange} />));
		expect(document.querySelector('[role="switch"]')).toBeNull();
		expect(document.querySelector('[aria-label="Starting model"]')?.textContent).toContain("Codex default");
		expect(document.querySelector('[aria-label="Reasoning level"]')?.textContent).toContain("Codex default");
		expect(document.body.textContent).not.toContain("Choose a model to select its reasoning level.");
		expect(query).toHaveBeenCalledOnce();
		expect(onChange).not.toHaveBeenCalled();
		await openMenu("Starting model");
		await choose("Model A");
		await openMenu("Reasoning level");
		await choose("Low");
		await openMenu("Starting model");
		await choose("Codex default");
		expect(onChange).toHaveBeenLastCalledWith({});
		expect(document.querySelector('[aria-label="Starting model"]')?.textContent).toContain("Codex default");
		expect(document.querySelector<HTMLButtonElement>('[aria-label="Reasoning level"]')?.disabled).toBe(true);
	});

	it("keeps pending discovery inside the open menu and lets users immediately choose default", async () => {
		query.mockReturnValue(new Promise(() => {}));
		const onChange = vi.fn();
		await act(async () => root.render(<Harness onChange={onChange} initial={{ model: "old-model" }} />));
		expect(document.body.textContent).not.toContain("Loading");
		expect(document.querySelector('[aria-label="Starting model availability"]')).toBeNull();
		await openMenu("Starting model");
		expect(document.querySelector('[role="menu"] [role="status"]')?.textContent).toBe("Loading models…");
		await choose("Codex default");
		expect(onChange).toHaveBeenCalledWith({});
		expect(document.body.textContent).not.toContain("Loading");
	});

	it("drops the previous project's models and efforts while loading a different catalog", async () => {
		const renderProject = (projectId: string | null) =>
			act(async () =>
				root.render(
					<TaskCodexOptions projectId={projectId} value={{ model: "model-a" }} onValueChange={vi.fn()} />,
				),
			);
		await renderProject("project-1");
		await openMenu("Starting model");
		expect(document.querySelector('[role="menu"]')?.textContent).toContain("Model A");
		let finish!: (result: { models: typeof models }) => void;
		query.mockReturnValueOnce(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);
		await renderProject(null);
		expect(document.body.textContent).not.toContain("Model A");
		expect(document.querySelector<HTMLButtonElement>('[aria-label="Reasoning level"]')?.disabled).toBe(true);
		await openMenu("Starting model");
		expect(document.querySelector('[role="menuitem"]')?.textContent).toBe("Codex default");
		expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(1);
		await act(async () => finish({ models: models.slice(1) }));
		expect(document.body.textContent).not.toContain("Loading");
		expect(document.body.textContent).not.toContain("Model A");
		expect(document.querySelector('[role="menu"]')?.textContent).toContain("Model B");
	});

	it("selects provider models and only their supported efforts inside the dialog", async () => {
		const onChange = vi.fn();
		await act(async () => root.render(<Harness onChange={onChange} initial={{}} />));
		expect(document.querySelector<HTMLButtonElement>('[aria-label="Reasoning level"]')?.disabled).toBe(true);
		await openMenu("Starting model");
		expect(document.querySelector('[role="dialog"]')?.contains(document.querySelector('[role="menu"]'))).toBe(true);
		await choose("Model A");
		await openMenu("Reasoning level");
		expect(document.querySelector('[role="menu"]')?.textContent).not.toContain("High");
		await choose("Low");
		expect(onChange).toHaveBeenLastCalledWith({ model: "model-a", reasoningEffort: "low" });
		await openMenu("Starting model");
		await choose("Model B");
		expect(onChange).toHaveBeenLastCalledWith({ model: "model-b" });
		await openMenu("Reasoning level");
		expect(document.querySelector('[role="menu"]')?.textContent).not.toContain("Low");
		await choose("High");
		expect(onChange).toHaveBeenLastCalledWith({ model: "model-b", reasoningEffort: "high" });
		expect(document.querySelector('[role="dialog"]')).not.toBeNull();
	});

	it("previews model availability on hover or focus, pins on click and dismisses on Escape", async () => {
		query.mockResolvedValue({ models: [] });
		await act(async () => root.render(<Harness onChange={vi.fn()} />));
		const info = document.querySelector<HTMLButtonElement>('[aria-label="Starting model availability"]');
		if (!info) throw new Error("Missing model availability");
		const disclosure = () => document.querySelector('[aria-label="Model availability"]');
		expect(document.getElementById(info.getAttribute("aria-describedby") ?? "")?.classList.contains("sr-only")).toBe(
			true,
		);
		expect(disclosure()).toBeNull();
		await act(async () => {
			info.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
		});
		expect(disclosure()?.textContent).toContain("Codex default");
		await act(async () => {
			info.dispatchEvent(new MouseEvent("pointerout", { bubbles: true }));
		});
		expect(disclosure()).toBeNull();
		await act(async () => info.focus());
		expect(disclosure()).not.toBeNull();
		await act(async () => {
			info.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(disclosure()).toBeNull();
		expect(document.activeElement).toBe(info);
		await act(async () => info.click());
		expect(disclosure()).not.toBeNull();
		await act(async () => info.click());
		expect(disclosure()).toBeNull();
	});

	it("lets saved overrides be cleared when model discovery fails", async () => {
		query.mockRejectedValue(new Error("Unavailable"));
		const onChange = vi.fn();
		await act(async () =>
			root.render(<Harness onChange={onChange} initial={{ model: "old-model", reasoningEffort: "high" }} />),
		);
		expect(document.querySelector('[role="status"]')?.textContent).toContain(
			"You can still start with Codex default",
		);
		await openMenu("Starting model");
		await choose("Codex default");
		expect(onChange).toHaveBeenLastCalledWith({});
		expect(document.querySelector('[aria-label="Starting model"]')?.textContent).toContain("Codex default");
	});
});
