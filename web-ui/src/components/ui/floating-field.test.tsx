import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { FloatingInput, FloatingSelect, FloatingTextarea } from "@/components/ui/floating-field";

it("associates unique native labels without replacing hints, form values or descriptions", () => {
	const host = document.createElement("div");
	host.innerHTML = renderToStaticMarkup(
		<>
			<FloatingInput label="Name" name="name" defaultValue="Draft" />
			<FloatingInput label="Location" disabled />
			<FloatingTextarea id="notes" label="Notes" placeholder="Add context" aria-describedby="hint" />
			<FloatingSelect label="Agent" name="agent" defaultValue="pi" aria-describedby="hint">
				<option value="">Project default</option>
				<option value="pi">Pi</option>
			</FloatingSelect>
			<p id="hint">Optional</p>
		</>,
	);
	const name = host.querySelector<HTMLInputElement>('input[name="name"]')!;
	const location = host.querySelector<HTMLInputElement>("input:disabled")!;
	const notes = host.querySelector("textarea")!;
	expect(name.labels?.[0]?.textContent).toBe("Name");
	expect(name.value).toBe("Draft");
	expect(name.name).toBe("name");
	expect(location.labels?.[0]?.textContent).toBe("Location");
	expect(location.disabled).toBe(true);
	expect(location.placeholder).toBe(" ");
	expect(notes.labels?.[0]?.textContent).toBe("Notes");
	expect(notes.id).toBe("notes");
	expect(notes.placeholder).toBe("Add context");
	expect(notes.getAttribute("aria-describedby")).toBe("hint");
	const picker = host.querySelector<HTMLSelectElement>(".kb-floating-picker select")!;
	expect(picker.labels?.[0]?.textContent).toBe("Agent");
	expect(picker.id).not.toBe(location.id);
	expect(picker.value).toBe("pi");
	expect(picker.hasAttribute("placeholder")).toBe(false);
	expect(picker.getAttribute("aria-describedby")).toBe("hint");
});
