import { describe, expect, it } from "vitest";
import { mobileChevron, mobileClose } from "../../src/companion/mobile-control-icons";
import { mobileLaunchCss, mobileNewTaskDialogHtml } from "../../src/companion/mobile-launch-view.js";
import { mobileLiveSettingsDialogHtml } from "../../src/companion/mobile-live-settings-view.js";

describe("phone task form controls", () => {
	it.each([
		["new-task-workspace", "Workspace"],
		["new-task-project", "Project"],
		["mobile-launch-agent", "Agent"],
		["mobile-launch-model", "Model"],
		["mobile-launch-thinking", "Thinking"],
		["live-settings-model", "Model"],
		["live-settings-thinking", "Thinking"],
	])("keeps a raised native label on %s", (id, label) => {
		const html = mobileNewTaskDialogHtml + mobileLiveSettingsDialogHtml;
		const field = html.match(new RegExp(`<label [^>]*for="${id}"[^>]*>.*?</label>`, "s"))?.[0];
		expect(field).toMatch(/class="kb-floating-field kb-floating-picker(?:\s|")/);
		expect(field).toContain(`<span class="kb-floating-label">${label}</span>`);
		expect(field).toContain(`<select id="${id}"`);
		expect(field).toContain(`</select>${mobileChevron}`);
	});

	it.each([
		["new-task-name", "title", "Title", 200],
		["new-task-prompt", "prompt", "Instructions", 4096],
	])("keeps %s labeled independently of typing, reset or draft restoration", (id, name, label, limit) => {
		const field = mobileNewTaskDialogHtml.match(new RegExp(`<label [^>]*for="${id}">(.*?)</label>`))?.[1];
		expect(field).toContain(`id="${id}" name="${name}"`);
		expect(field).toContain('placeholder=" "');
		expect(field).toContain(`maxlength="${limit}" required`);
		expect(field).toContain(`<span class="kb-floating-label">${label}</span>`);
		expect(mobileLaunchCss).toContain(":is(:focus, :autofill, :not(:placeholder-shown))) .kb-floating-label");
		expect(mobileLaunchCss).toMatch(/@media \(prefers-reduced-motion: no-preference\)\s*\{\s*transition:/);
	});

	it("keeps the compact project frame separate from the native touch target", () => {
		expect(mobileLaunchCss).toMatch(/\.new-task-project-picker::before \{[^}]*inset:var\(--phone-toolbar-inset\) 0/);
		expect(mobileLaunchCss).toMatch(/#new-task-project \{[^}]*min-height:var\(--phone-control-target\)/);
		for (const dialog of [mobileNewTaskDialogHtml, mobileLiveSettingsDialogHtml])
			expect(dialog).toContain(mobileClose);
	});

	it("retains the default submit intent while presenting Save only on the left", () => {
		expect(mobileNewTaskDialogHtml).toMatch(
			/<header>.*id="cancel-new-task" type="button" aria-label="Cancel".*<\/header>/s,
		);
		expect(mobileNewTaskDialogHtml.match(/id="[^"]+" type="submit"/g)).toEqual([
			'id="create-task" type="submit"',
			'id="save-task" type="submit"',
		]);
		expect(mobileLaunchCss).toMatch(/#save-task \{ grid-area:1 \/ 1; background:transparent/);
		expect(mobileLaunchCss).toMatch(/#new-task-form \{[^}]*font-size:var\(--qd-field-size\)/);
		expect(mobileLaunchCss).toMatch(
			/\.dialog-actions button \{[^}]*min-height:var\(--phone-control-target\);[^}]*font:inherit/,
		);
	});
});
