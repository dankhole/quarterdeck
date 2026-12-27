import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NumericSettingsInput, SettingsSwitch } from "./settings-controls";

describe("settings preference rows", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("associates its visible name and help, and lets the label toggle the switch", () => {
		const onCheckedChange = vi.fn();
		act(() => {
			root.render(
				<SettingsSwitch
					checked={false}
					onCheckedChange={onCheckedChange}
					disabled={false}
					label="Play task sounds"
					description="Sounds for tasks that need attention."
				/>,
			);
		});

		const control = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
		const label = document.getElementById(control.getAttribute("aria-labelledby")!);
		const description = document.getElementById(control.getAttribute("aria-describedby")!);
		expect(label?.textContent).toBe("Play task sounds");
		expect(description?.textContent).toBe("Sounds for tasks that need attention.");
		expect(label).toBeInstanceOf(HTMLLabelElement);
		expect((label as HTMLLabelElement | null)?.control).toBe(control);
		expect(control.getAttribute("aria-checked")).toBe("false");
		control.focus();
		expect(document.activeElement).toBe(control);
		expect(control.className).toContain("focus-visible:outline-border-focus");
		act(() => label?.click());
		expect(onCheckedChange).toHaveBeenCalledExactlyOnceWith(true);
	});

	it("keeps associations unique and omits missing descriptions", () => {
		act(() => {
			root.render(
				<>
					<SettingsSwitch checked onCheckedChange={vi.fn()} disabled={false} label="First" />
					<SettingsSwitch checked={false} onCheckedChange={vi.fn()} disabled={false} label="Second" />
				</>,
			);
		});
		const controls = Array.from(container.querySelectorAll('[role="switch"]'));
		expect(new Set(controls.map((control) => control.id)).size).toBe(2);
		expect(
			controls.map((control) => document.getElementById(control.getAttribute("aria-labelledby")!)?.textContent),
		).toEqual(["First", "Second"]);
		for (const control of controls) expect(control.hasAttribute("aria-describedby")).toBe(false);
	});

	it("keeps the numeric label and help together and commits keyboard edits on Enter", () => {
		const onChange = vi.fn();
		act(() => {
			root.render(
				<NumericSettingsInput
					id="weight"
					label="Font weight"
					description="Lower values are thinner."
					value={350}
					min={100}
					max={900}
					disabled={false}
					onChange={onChange}
				/>,
			);
		});
		const input = container.querySelector("input")!;
		const label = input.labels?.[0];
		expect(input.labels).toHaveLength(1);
		expect(label?.textContent).toBe("Font weight");
		expect(label?.nextElementSibling).toBe(document.getElementById(input.getAttribute("aria-describedby")!));
		expect(input.closest(".kb-floating-field")).toBeNull();
		input.focus();
		expect(document.activeElement).toBe(input);
		act(() => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "450");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(onChange).not.toHaveBeenCalled();
		act(() => {
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		});
		expect(onChange).toHaveBeenCalledWith(450);
		expect(document.activeElement).not.toBe(input);
	});

	it("does not toggle a disabled switch from its control or label", () => {
		const onCheckedChange = vi.fn();
		act(() => {
			root.render(<SettingsSwitch checked onCheckedChange={onCheckedChange} disabled label="Disabled preference" />);
		});
		const control = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
		expect(control.disabled).toBe(true);
		act(() => {
			control.click();
			container.querySelector("label")?.click();
		});
		expect(onCheckedChange).not.toHaveBeenCalled();
	});
});
