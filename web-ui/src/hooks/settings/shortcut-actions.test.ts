// @vitest-environment node

import { describe, expect, it } from "vitest";
import {
	getNextShortcutLabel,
	getProjectShortcutSelection,
	resolveProjectShortcutSelection,
	resolveProjectShortcutTarget,
	validateNewShortcut,
} from "@/hooks/settings/shortcut-actions";

describe("getNextShortcutLabel", () => {
	it("returns base label when no collision", () => {
		expect(getNextShortcutLabel("Build", ["Test", "Deploy"])).toBe("Build");
	});

	it("appends suffix 2 on first collision", () => {
		expect(getNextShortcutLabel("Build", ["Build"])).toBe("Build 2");
	});

	it("increments suffix past existing suffixed labels", () => {
		expect(getNextShortcutLabel("Build", ["Build", "Build 2", "Build 3"])).toBe("Build 4");
	});

	it("is case-insensitive", () => {
		expect(getNextShortcutLabel("build", ["BUILD"])).toBe("build 2");
	});

	it("trims labels for comparison", () => {
		expect(getNextShortcutLabel("Build", ["  Build  "])).toBe("Build 2");
	});

	it("ignores empty labels", () => {
		expect(getNextShortcutLabel("Build", ["", "  "])).toBe("Build");
	});
});

describe("validateNewShortcut", () => {
	it("returns validated shortcut with normalized command", () => {
		const result = validateNewShortcut("  npm test  ", "Test", []);
		expect(result).toEqual({ ok: true, label: "Test", command: "npm test" });
	});

	it("returns error for empty command", () => {
		const result = validateNewShortcut("", "Test", []);
		expect(result).toEqual({ ok: false, message: "Command is required." });
	});

	it("returns error for whitespace-only command", () => {
		const result = validateNewShortcut("   ", "Test", []);
		expect(result).toEqual({ ok: false, message: "Command is required." });
	});

	it("requires a label and rejects collisions instead of silently naming the shortcut", () => {
		expect(validateNewShortcut("npm test", "   ", [])).toEqual({ ok: false, message: "Enter a button label." });
		expect(validateNewShortcut("npm test", " Build ", ["BUILD"])).toMatchObject({ ok: false });
	});

	it("accepts 30 characters and rejects 31", () => {
		expect(validateNewShortcut("npm test", ` ${"x".repeat(30)} `, [])).toMatchObject({ ok: true });
		expect(validateNewShortcut("npm test", "x".repeat(31), [])).toEqual({
			ok: false,
			message: "Use 30 characters or fewer.",
		});
	});
});

describe("project shortcut selection", () => {
	const first = { id: "first", label: "Dev", command: "npm run dev" };
	const second = { id: "second", label: "Tests", command: "npm test" };

	it("keeps a saved ID through reorder and rename, and doesn't select a replacement with the same label", () => {
		const saved = getProjectShortcutSelection("second", "Tests");
		const renamed = { ...second, label: "Unit tests" };
		expect(resolveProjectShortcutSelection([renamed, first], saved).selected).toBe(renamed);
		expect(resolveProjectShortcutSelection([first, { ...second, id: "replacement" }], saved)).toEqual({
			selected: undefined,
			hint: undefined,
		});
	});

	it("only naturally defaults with no preference and only hints at an unambiguous legacy label", () => {
		expect(resolveProjectShortcutSelection([first, second], getProjectShortcutSelection(null, null)).selected).toBe(
			first,
		);
		const legacy = getProjectShortcutSelection(null, " TESTS ");
		expect(resolveProjectShortcutSelection([first, second], legacy)).toEqual({ selected: undefined, hint: second });
		expect(resolveProjectShortcutSelection([first], legacy)).toEqual({ selected: undefined, hint: undefined });
		expect(resolveProjectShortcutSelection([second, { ...second, id: "other" }], legacy).hint).toBeUndefined();
	});
});

it("only resolves an exact, unambiguous command ID", () => {
	const first = { id: "a", label: " Tests ", command: "npm test" };
	const second = { id: "b", label: "tests", command: "npm run test:integration" };
	expect(resolveProjectShortcutTarget([first, second], { id: "Tests" })).toBeUndefined();
	expect(resolveProjectShortcutTarget([first, { ...second, id: "a" }], { id: "a" })).toBeUndefined();
	expect(resolveProjectShortcutTarget([first, second], { id: "b" })).toBe(second);
	expect(resolveProjectShortcutTarget([first], { id: "b" })).toBeUndefined();
});
