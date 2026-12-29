import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TaskPiOptions } from "@/components/task/task-pi-options";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";
import type { RuntimePiOptions } from "@/runtime/types";

const { query } = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: (project: string) => ({
		runtime: { piModels: { query: (input?: { cachedOnly: true }) => query(project, input) } },
	}),
}));

const models = [
	{ provider: "alpha", id: "shared-model" },
	{ provider: "beta", id: "shared-model" },
];

const astra = { provider: "openai", id: "gpt-6.3-astra" };
const astraCatalogEntry = { ...astra, thinkingLevels: ["low", "medium", "high", "xhigh", "max"] };

let projectId = 0;

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason: Error) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function Harness({
	onChange,
	initial,
}: {
	onChange: (value: RuntimePiOptions | undefined) => void;
	initial?: RuntimePiOptions;
}) {
	const [value, setValue] = useState<RuntimePiOptions | undefined>(initial);
	return (
		<Dialog open onOpenChange={vi.fn()}>
			<DialogHeader title="New task" />
			<DialogBody>
				<TaskPiOptions
					projectId={`project-${projectId}`}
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
	const labelElement = Array.from(document.querySelectorAll("label")).find((element) => element.textContent === label);
	const trigger = labelElement
		? document.getElementById(labelElement.htmlFor)
		: document.querySelector(`button[aria-label="${label}"]`);
	if (!trigger) throw new Error(`Missing ${label}`);
	await act(async () => {
		if (trigger.getAttribute("aria-haspopup") !== "menu")
			trigger.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
		else trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
	});
}

async function choose(label: string): Promise<void> {
	const item = Array.from(
		document.querySelectorAll('[role="menuitem"], [data-radix-popper-content-wrapper] button'),
	).find((element) => element.textContent?.startsWith(label));
	if (!item) throw new Error(`Missing choice ${label}`);
	await act(async () => {
		item.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
	});
	// Radix schedules focus restoration when React commits the closed menu.
	// Wait after that commit so it cannot dismiss the next menu we open.
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

describe("TaskPiOptions", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;
	let scrollDescriptor: PropertyDescriptor | undefined;
	beforeEach(() => {
		scrollDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
		Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		projectId += 1;
		query.mockReset().mockResolvedValue({ models });
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});
	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		if (scrollDescriptor) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", scrollDescriptor);
		else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
			previousActEnvironment;
	});

	it("discovers provider-qualified models inside the dialog and preserves inherit by default", async () => {
		const onChange = vi.fn();
		await act(async () => root.render(<Harness onChange={onChange} />));
		expect(document.querySelector("label")?.parentElement?.textContent).toContain("Pi default");
		expect(query.mock.calls).toEqual([
			[`project-${projectId}`, undefined],
			[`project-${projectId}`, { cachedOnly: true }],
		]);
		expect(onChange).not.toHaveBeenCalled();
		await openMenu("Starting model");
		expect(
			document
				.querySelector('[role="dialog"]')
				?.contains(document.querySelector('input[placeholder="Search models…"]')),
		).toBe(true);
		await choose("beta/shared-model");
		expect(onChange).toHaveBeenLastCalledWith({ model: { provider: "beta", id: "shared-model" } });
		await openMenu("Starting model");
		await choose("Pi default");
		expect(onChange).toHaveBeenLastCalledWith(undefined);
	});
	it("previews inherited settings without turning them into launch overrides", async () => {
		query.mockResolvedValue({
			models: [models[0], { ...models[1], defaultThinkingLevel: "low" }, astraCatalogEntry],
			defaultModel: models[0],
			defaultThinkingLevel: "high",
		});
		const onChange = vi.fn();
		await act(async () => root.render(<Harness onChange={onChange} />));
		const model = () => document.querySelector('[aria-label="Starting model"]')?.textContent;
		const level = () => document.querySelector('[aria-label="Thinking level"]')?.textContent;
		expect(model()).toBe("Default · alpha/shared-model");
		expect(level()).toBe("Default · high");
		expect(onChange).not.toHaveBeenCalled();
		await openMenu("Starting model");
		const modelChoices = Array.from(document.querySelectorAll("[data-radix-popper-content-wrapper] button"));
		expect(modelChoices.filter((item) => item.textContent?.includes("alpha/shared-model"))).toHaveLength(1);
		await choose("beta/shared-model");
		expect(onChange).toHaveBeenLastCalledWith({ model: models[1] });
		expect(level()).toBe("Default · low");
		await openMenu("Thinking level");
		expect(Array.from(document.querySelectorAll('[role="menuitem"]'), (item) => item.textContent)).not.toContain(
			"low",
		);
		await choose("Default · low");
		expect(onChange).toHaveBeenLastCalledWith({ model: models[1] });
		await openMenu("Starting model");
		await choose("openai/gpt-6.3-astra");
		expect(level()).toBe("Pi default");
		await openMenu("Starting model");
		await choose("Default · alpha/shared-model");
		expect(onChange).toHaveBeenLastCalledWith(undefined);
		expect(level()).toBe("Default · high");
		await openMenu("Thinking level");
		expect(Array.from(document.querySelectorAll('[role="menuitem"]'), (item) => item.textContent)).not.toContain(
			"high",
		);
		await choose("low");
		expect(onChange).toHaveBeenLastCalledWith({ thinkingLevel: "low" });
		await openMenu("Thinking level");
		await choose("Default · high");
		expect(onChange).toHaveBeenLastCalledWith(undefined);
	});
	it("lets existing overrides that match Pi defaults return to inheritance", async () => {
		query.mockResolvedValue({
			models: [{ ...models[0], defaultThinkingLevel: "high" }, models[1]],
			defaultModel: models[0],
			defaultThinkingLevel: "high",
		});
		const onChange = vi.fn();
		await act(async () =>
			root.render(<Harness onChange={onChange} initial={{ model: models[0], thinkingLevel: "high" }} />),
		);
		expect(document.querySelector('[aria-label="Starting model"]')?.textContent).toBe("alpha/shared-model");
		expect(document.querySelector('[aria-label="Thinking level"]')?.textContent).toBe("high");
		expect(onChange).not.toHaveBeenCalled();
		await openMenu("Thinking level");
		await choose("Pi default");
		expect(onChange).toHaveBeenLastCalledWith({ model: models[0] });
		await openMenu("Starting model");
		await choose("Pi default");
		expect(onChange).toHaveBeenLastCalledWith(undefined);
	});
	it("does not advertise cached Pi settings as current defaults", async () => {
		query.mockResolvedValue({
			models: [{ ...models[0], defaultThinkingLevel: "low" }],
			defaultModel: models[0],
			defaultThinkingLevel: "high",
			usingCachedModels: true,
		});
		const onChange = vi.fn();
		await act(async () => root.render(<Harness onChange={onChange} />));
		expect(document.body.textContent).not.toContain("Default ·");
		await openMenu("Starting model");
		await choose("alpha/shared-model");
		expect(document.querySelector('[aria-label="Thinking level"]')?.textContent).toBe("Pi default");
	});
	it("places model and thinking selectors in the same two-column row", async () => {
		await act(async () => root.render(<Harness onChange={vi.fn()} />));
		const row = document.querySelector('[role="dialog"] .grid.grid-cols-2');
		expect(row).not.toBeNull();
		expect(row?.children).toHaveLength(2);
		expect(row?.children[0]?.textContent).toContain("Starting model");
		expect(row?.children[1]?.textContent).toContain("Thinking level");
	});
	it("filters the catalog by provider text", async () => {
		const onChange = vi.fn();
		await act(async () => root.render(<Harness onChange={onChange} />));
		await openMenu("Starting model");
		const input = document.querySelector<HTMLInputElement>('input[placeholder="Search models…"]');
		if (!input) throw new Error("Missing model search");
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "beta");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		const choices = Array.from(document.querySelectorAll("[data-radix-popper-content-wrapper] button")).map(
			(item) => item.textContent,
		);
		expect(choices).toContain("beta/shared-model");
		expect(choices).not.toContain("alpha/shared-model");
		await choose("beta/shared-model");
		expect(onChange).toHaveBeenLastCalledWith({ model: models[1] });
	});
	it("shows newly saved models instead of old choices after reopening", async () => {
		const onChange = vi.fn();
		await act(async () => root.render(<Harness onChange={onChange} />));
		await openMenu("Starting model");
		expect(document.body.textContent).toContain("beta/shared-model");
		await act(async () => root.render(null));

		const updated = { provider: "litellm", id: "gpt-6.2-sol" };
		query.mockResolvedValue({ models: [updated] });
		await act(async () => root.render(<Harness onChange={onChange} />));
		expect(query).toHaveBeenCalledTimes(4);
		await openMenu("Starting model");
		expect(document.body.textContent).not.toContain("beta/shared-model");
		await choose("litellm/gpt-6.2-sol");
		expect(onChange).toHaveBeenLastCalledWith({ model: updated });
	});
	it.each(["refresh succeeds", "transport fails"])("silently uses cached choices, then %s", async (outcome) => {
		const fresh = deferred<{ models: typeof models }>();
		query.mockReturnValueOnce(fresh.promise).mockResolvedValueOnce({ models, usingCachedModels: true });
		await act(async () => root.render(<Harness onChange={vi.fn()} />));
		expect(document.querySelector('[role="status"]')).toBeNull();
		await openMenu("Starting model");
		expect(document.querySelector('input[placeholder="Search models…"]')).not.toBeNull();
		expect(document.body.textContent).toContain("beta/shared-model");
		await act(async () => {
			if (outcome === "transport fails") fresh.reject(new Error("Transport failure"));
			else fresh.resolve({ models: [] });
		});
		if (outcome === "transport fails") {
			expect(document.body.textContent).toContain("Showing last loaded models.");
			expect(document.body.textContent).toContain("beta/shared-model");
		} else {
			expect(document.body.textContent).not.toContain("Showing last loaded models.");
			expect(document.body.textContent).not.toContain("beta/shared-model");
		}
	});
	it("switches projects silently while waiting for both the cache and the refresh", async () => {
		const onChange = vi.fn();
		query.mockResolvedValueOnce({ models, defaultModel: models[0] });
		await act(async () => root.render(<Harness onChange={onChange} />));
		expect(document.body.textContent).toContain("Default · alpha/shared-model");

		const fresh = deferred<{ models: typeof models }>();
		const cached = deferred<{ models: typeof models; usingCachedModels: true }>();
		query.mockReturnValueOnce(fresh.promise).mockReturnValueOnce(cached.promise);
		projectId += 1;
		await act(async () => root.render(<Harness onChange={onChange} />));
		expect(document.querySelector('[role="status"]')).toBeNull();
		expect(document.body.textContent).not.toContain("Default · alpha/shared-model");
		await act(async () => cached.resolve({ models: [astra], usingCachedModels: true }));
		expect(document.querySelector('[role="status"]')).toBeNull();
		await openMenu("Starting model");
		expect(document.body.textContent).toContain("openai/gpt-6.3-astra");
		expect(document.body.textContent).not.toContain("shared-model");
		await act(async () => fresh.resolve({ models: [{ provider: "gamma", id: "updated" }] }));
		expect(document.body.textContent).toContain("gamma/updated");
		expect(document.body.textContent).not.toContain("openai/gpt-6.3-astra");
		expect(onChange).not.toHaveBeenCalled();
	});
	it.each([true, false])("only hints inside the open picker when no choices are cached (hit=%s)", async (hit) => {
		const fresh = deferred<{ models: typeof models }>();
		query
			.mockReturnValueOnce(fresh.promise)
			.mockResolvedValueOnce(hit ? { models: [], usingCachedModels: true } : { models: [] });
		await act(async () => root.render(<Harness onChange={vi.fn()} />));
		expect(document.querySelector('[role="status"]')).toBeNull();
		expect(document.body.textContent).not.toContain("Loading");
		await openMenu("Starting model");
		expect(document.querySelector('input[placeholder="Loading models…"]')).not.toBeNull();
		expect(document.body.textContent).toContain("Pi default");
		await act(async () => fresh.resolve({ models }));
		expect(document.querySelector('input[placeholder="Search models…"]')).not.toBeNull();
		expect(document.body.textContent).toContain("beta/shared-model");
	});
	it("reports refresh failures returned with server-cached models", async () => {
		query.mockResolvedValueOnce({
			models,
			unavailableReason: "Pi model discovery could not finish.",
			usingCachedModels: true,
		});
		await act(async () => root.render(<Harness onChange={vi.fn()} />));
		expect(document.querySelector('[role="status"]')?.textContent).toContain(
			"Pi model discovery could not finish. Showing last loaded models.",
		);
		await openMenu("Starting model");
		expect(document.body.textContent).toContain("beta/shared-model");
	});
	it("ignores a late cache hit after a successful empty refresh", async () => {
		const cached = deferred<{ models: typeof models; usingCachedModels: true }>();
		query.mockResolvedValueOnce({ models: [] }).mockReturnValueOnce(cached.promise);
		await act(async () => root.render(<Harness onChange={vi.fn()} />));
		await act(async () => cached.resolve({ models, usingCachedModels: true }));
		await openMenu("Starting model");
		expect(document.body.textContent).not.toContain("beta/shared-model");
	});
	it("ignores late responses from a previous project", async () => {
		const oldFresh = deferred<{ models: typeof models }>();
		const oldCache = deferred<{ models: typeof models; usingCachedModels: true }>();
		query.mockReturnValueOnce(oldFresh.promise).mockReturnValueOnce(oldCache.promise);
		const onChange = vi.fn();
		await act(async () => root.render(<Harness onChange={onChange} />));
		const projectB = ++projectId;
		query.mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValueOnce({ models: [] });
		await act(async () => root.render(<Harness onChange={onChange} />));
		expect(query).toHaveBeenLastCalledWith(`project-${projectB}`, { cachedOnly: true });
		await act(async () => {
			oldFresh.resolve({ models });
			oldCache.resolve({ models, usingCachedModels: true });
		});
		expect(document.body.textContent).not.toContain("Showing last loaded models.");
		await openMenu("Starting model");
		expect(document.body.textContent).not.toContain("beta/shared-model");
	});
	it("preserves independent model and thinking choices", async () => {
		const onChange = vi.fn();
		await act(async () => root.render(<Harness onChange={onChange} />));
		await openMenu("Thinking level");
		await choose("high");
		expect(onChange).toHaveBeenLastCalledWith({ thinkingLevel: "high" });
		await openMenu("Starting model");
		await choose("beta/shared-model");
		expect(onChange).toHaveBeenLastCalledWith({ model: models[1], thinkingLevel: "high" });
		await openMenu("Starting model");
		await choose("Pi default");
		expect(onChange).toHaveBeenLastCalledWith({ thinkingLevel: "high" });
		await openMenu("Thinking level");
		await choose("Pi default");
		expect(onChange).toHaveBeenLastCalledWith(undefined);
	});
	it("only offers the chosen provider and model's supported thinking levels", async () => {
		query.mockResolvedValue({
			models: [astraCatalogEntry, { ...astra, provider: "openai-codex", thinkingLevels: ["minimal", "low"] }],
		});
		const onChange = vi.fn();
		await act(async () => root.render(<Harness onChange={onChange} initial={{ thinkingLevel: "off" }} />));
		await openMenu("Starting model");
		await choose("openai/gpt-6.3-astra");
		expect(onChange).toHaveBeenLastCalledWith({ model: astra });
		await openMenu("Thinking level");
		const choices = () => Array.from(document.querySelectorAll('[role="menuitem"]'), (item) => item.textContent);
		expect(choices()).toEqual(["Pi default", "low", "medium", "high", "xhigh", "max"]);
		await choose("low");
		expect(onChange).toHaveBeenLastCalledWith({ model: astra, thinkingLevel: "low" });
		await openMenu("Starting model");
		await choose("openai-codex/gpt-6.3-astra");
		expect(onChange).toHaveBeenLastCalledWith({
			model: { ...astra, provider: "openai-codex" },
			thinkingLevel: "low",
		});
		await openMenu("Thinking level");
		expect(choices()).toEqual(["Pi default", "minimal", "low"]);
	});
	it("warns about an incompatible saved level without rewriting it on discovery", async () => {
		query.mockResolvedValue({ models: [astraCatalogEntry] });
		const onChange = vi.fn();
		await act(async () =>
			root.render(<Harness onChange={onChange} initial={{ model: astra, thinkingLevel: "off" }} />),
		);
		expect(onChange).not.toHaveBeenCalled();
		expect(document.querySelector('[role="status"]')?.textContent).toContain(
			"doesn’t support the saved thinking level",
		);
		await openMenu("Thinking level");
		await choose("Pi default");
		expect(onChange).toHaveBeenLastCalledWith({ model: astra });
		expect(document.querySelector('[role="status"]')).toBeNull();
	});
	it.each(["failure", "empty", "older runtime", "safe discovery reason"])(
		"keeps default usable on %s",
		async (kind) => {
			const unavailableReason = "Pi model discovery could not finish.";
			if (kind === "safe discovery reason") query.mockResolvedValue({ models: [], unavailableReason });
			else if (kind === "empty") query.mockResolvedValue({ models: [] });
			else
				query.mockRejectedValue(
					new Error(kind === "older runtime" ? 'No procedure found on path "runtime.piModels"' : "Unavailable"),
				);
			const onChange = vi.fn();
			await act(async () =>
				root.render(<Harness onChange={onChange} initial={{ model: { provider: "old", id: "model" } }} />),
			);
			const expectedReason = kind === "safe discovery reason" ? unavailableReason : "Model choices are unavailable.";
			expect(document.querySelector('[role="status"]')?.textContent).toBe(
				`${expectedReason} You can still start with Pi default.`,
			);
			await openMenu("Starting model");
			await choose("Pi default");
			expect(onChange).toHaveBeenLastCalledWith(undefined);
			expect(document.querySelector("label")?.parentElement?.textContent).toContain("Pi default");
		},
	);
});
