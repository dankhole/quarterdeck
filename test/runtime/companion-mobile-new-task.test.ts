import { describe, expect, it } from "vitest";
import { mobileChevron, mobileClose } from "../../src/companion/mobile-control-icons";
import { mobileNewTaskDialogHtml } from "../../src/companion/mobile-launch-view.js";
import { mobileLiveSettingsDialogHtml } from "../../src/companion/mobile-live-settings-view.js";
import { mobileCss } from "../../src/companion/mobile-shell.js";

describe("phone task form controls", () => {
	it.each([
		["new-task-workspace", "Workspace"],
		["mobile-launch-agent", "Agent"],
		["mobile-launch-model", "Model"],
		["mobile-launch-thinking", "Thinking"],
		["live-settings-model", "Model"],
		["live-settings-thinking", "Thinking"],
	])("keeps %s in an inline labeled row with a native select and chevron", (id, label) => {
		const html = mobileNewTaskDialogHtml + mobileLiveSettingsDialogHtml;
		const field = html.match(new RegExp(`<label [^>]*for="${id}"[^>]*>.*?</label>`, "s"))?.[0];
		expect(field).toContain('class="phone-setting-row"');
		expect(field).toContain(`<span>${label}</span>`);
		expect(field).toContain(`<select id="${id}"`);
		expect(field).toContain(`</select>${mobileChevron}`);
	});

	it("groups launch and live settings on inset surfaces with right-aligned values", () => {
		for (const dialog of [mobileNewTaskDialogHtml, mobileLiveSettingsDialogHtml]) {
			expect(dialog.match(/class="phone-setting-rows"/g)).toHaveLength(1);
		}
		expect(mobileNewTaskDialogHtml).toMatch(
			/class="phone-setting-rows"[^>]*>\s*<button id="toggle-model-settings"[^>]*aria-controls="mobile-launch-fields"[^>]*>.*?<span>Launch settings<\/span><span id="mobile-launch-choice-summary"/s,
		);
		expect(mobileCss).toMatch(/\.phone-setting-rows \{[^}]*background:var\(--phone-field-fill\)/);
		expect(mobileCss).toContain("--phone-setting-height:46px");
		expect(mobileCss).toMatch(
			/\.phone-setting-row \{[^}]*min-height:var\(--phone-setting-height\)[^}]*border-top:1px solid/,
		);
		expect(mobileCss).toMatch(
			/\.phone-setting-row select \{[^}]*min-height:var\(--phone-control-target\)[^}]*text-align-last:right/,
		);
		expect(mobileCss).toMatch(/\.phone-setting-row \.phone-chevron \{[^}]*pointer-events:none/);
		expect(mobileCss).toMatch(/\.phone-setting-row:focus-within[^{]*\{[^}]*outline:2px solid/);
	});

	it.each([
		["new-task-name", "title", "Title", 200],
		["new-task-prompt", "prompt", "Instructions", 4096],
	])("keeps %s labeled independently of typing, reset or draft restoration", (id, name, label, limit) => {
		const field = mobileNewTaskDialogHtml.match(new RegExp(`<label [^>]*for="${id}">(.*?)</label>`))?.[1];
		expect(field).toContain(`id="${id}" name="${name}"`);
		expect(field).toContain('placeholder=" "');
		expect(field).toContain(`maxlength="${limit}" required`);
		expect(field).toMatch(new RegExp(`^<span class="kb-floating-label">${label}</span><(?:input|textarea) `));
	});

	it("fits the Project caption and icon row inside the New task picker", () => {
		expect(mobileNewTaskDialogHtml).toContain(
			'<label class="project-picker kb-floating-field kb-floating-picker" for="new-task-project"><span class="kb-floating-label">Project</span>',
		);
		expect(mobileCss).toContain("#new-task-form .project-picker::before { inset:0 }");
		expect(mobileCss).toMatch(/#new-task-project \{[^}]*padding-block:var\(--qd-value-top\)/);
		expect(mobileCss).toMatch(
			/#new-task-form \.project-picker svg \{[^}]*inset-block-start:calc\(var\(--qd-value-top\)/,
		);
		for (const dialog of [mobileNewTaskDialogHtml, mobileLiveSettingsDialogHtml])
			expect(dialog).toContain(mobileClose);
	});

	it("reserves a non-scrolling caption above entered text inside the field outline", () => {
		expect(mobileCss).toMatch(/\.project-picker::before \{[^}]*border:1px solid var\(--color-border-bright\)/);
		expect(mobileCss).not.toContain("--label-space");
		expect(mobileCss).toMatch(/\.kb-floating-label\s*\{[^}]*top:\s*var\(--qd-label-top\)/);
		expect(mobileCss).toContain("#new-task-name { height:var(--qd-field-height) }");
		const fields = mobileCss.match(/#new-task-form \.kb-floating-field :is\(input,textarea\) \{[^}]*\}/)?.[0];
		expect(fields).toContain("border-top:var(--qd-value-top) solid transparent");
		expect(fields).toContain("outline:1px solid var(--color-border-bright)");
		expect(fields).toContain("color:var(--phone-text)");
	});

	it("retains the default submit intent while presenting Save only on the left", () => {
		expect(mobileNewTaskDialogHtml).toMatch(
			/<header>.*id="cancel-new-task" type="button" aria-label="Cancel".*<\/header>/s,
		);
		expect(mobileNewTaskDialogHtml.match(/id="[^"]+" type="submit"/g)).toEqual([
			'id="create-task" type="submit"',
			'id="save-task" type="submit"',
		]);
		expect(mobileCss).toMatch(/#save-task \{ grid-area:1 \/ 1; background:transparent/);
		expect(mobileCss).toMatch(/#new-task-form \{[^}]*font-size:var\(--qd-field-size\)/);
		expect(mobileCss).toMatch(
			/\.dialog-actions button \{[^}]*min-height:var\(--phone-control-target\);[^}]*font:inherit/,
		);
	});
});
