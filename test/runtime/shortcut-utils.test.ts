import { describe, expect, it } from "vitest";
import { areRuntimeProjectShortcutsEqual } from "../../src/config";
import type { RuntimeProjectShortcut } from "../../src/core";
import { runtimeConfigSaveRequestSchema } from "../../src/core/api/config";

describe("areRuntimeProjectShortcutsEqual", () => {
	const shortcutA: RuntimeProjectShortcut = { label: "Build", command: "npm run build" };
	const shortcutB: RuntimeProjectShortcut = { label: "Test", command: "npm test" };

	it("returns true for two empty arrays", () => {
		expect(areRuntimeProjectShortcutsEqual([], [])).toBe(true);
	});

	it("returns true for identical single-element arrays", () => {
		expect(areRuntimeProjectShortcutsEqual([shortcutA], [{ ...shortcutA }])).toBe(true);
	});

	it("returns false when lengths differ", () => {
		expect(areRuntimeProjectShortcutsEqual([shortcutA], [shortcutA, shortcutB])).toBe(false);
	});

	it("returns false when labels differ", () => {
		expect(areRuntimeProjectShortcutsEqual([shortcutA], [{ ...shortcutA, label: "Deploy" }])).toBe(false);
	});

	it("returns false when commands differ", () => {
		expect(areRuntimeProjectShortcutsEqual([shortcutA], [{ ...shortcutA, command: "npm run lint" }])).toBe(false);
	});

	it("returns true when both icons are undefined", () => {
		expect(areRuntimeProjectShortcutsEqual([shortcutA], [{ ...shortcutA }])).toBe(true);
	});

	it("treats undefined icon and empty string icon as equal", () => {
		const withUndefined: RuntimeProjectShortcut = { label: "X", command: "y" };
		const withEmpty: RuntimeProjectShortcut = { label: "X", command: "y", icon: "" };
		expect(areRuntimeProjectShortcutsEqual([withUndefined], [withEmpty])).toBe(true);
	});

	it("returns false when icons differ", () => {
		const a: RuntimeProjectShortcut = { label: "X", command: "y", icon: "rocket" };
		const b: RuntimeProjectShortcut = { label: "X", command: "y", icon: "star" };
		expect(areRuntimeProjectShortcutsEqual([a], [b])).toBe(false);
	});

	it("compares command IDs, kind, and preview fields", () => {
		const preview = { port: 3000, path: "/app", taskPort: true };
		const command: RuntimeProjectShortcut = { ...shortcutA, id: "local-build", kind: "run", preview };
		expect(areRuntimeProjectShortcutsEqual([command], [structuredClone(command)])).toBe(true);
		for (const edited of [
			{ ...command, id: "another-build" },
			{ ...command, kind: "test" as const },
			{ ...command, preview: undefined },
			{ ...command, preview: { ...preview, port: 4000 } },
			{ ...command, preview: { ...preview, path: "/other" } },
			{ ...command, preview: { ...preview, taskPort: false } },
		]) {
			expect(areRuntimeProjectShortcutsEqual([command], [edited])).toBe(false);
		}
	});

	it("is order-sensitive", () => {
		expect(areRuntimeProjectShortcutsEqual([shortcutA, shortcutB], [shortcutB, shortcutA])).toBe(false);
	});

	it("returns true for multiple identical shortcuts in order", () => {
		expect(areRuntimeProjectShortcutsEqual([shortcutA, shortcutB], [{ ...shortcutA }, { ...shortcutB }])).toBe(true);
	});
});

describe("project command configuration contract", () => {
	const legacy = { label: "Run", command: "npm run dev", icon: "play" };

	it("accepts legacy shortcuts without enabling preview and retains the new fields", () => {
		const commands = {
			shortcuts: [
				legacy,
				{ ...legacy, id: "dev", kind: "run", preview: { port: 3000, path: "/app?q=1", taskPort: true } },
			],
		};
		expect(runtimeConfigSaveRequestSchema.parse(commands)).toEqual(commands);
	});

	it.each(["https://example.test", "//example.test", "/\\example.test", "/\u0000test", "/a\ntest", "dashboard"])(
		"rejects non-local or malformed preview path %j",
		(path) => {
			const result = runtimeConfigSaveRequestSchema.safeParse({
				shortcuts: [{ ...legacy, preview: { port: 3000, path } }],
			});
			expect(result.success).toBe(false);
		},
	);

	it.each([0, 65536, 80.5])("rejects invalid port %s", (port) => {
		expect(runtimeConfigSaveRequestSchema.safeParse({ shortcuts: [{ ...legacy, preview: { port } }] }).success).toBe(
			false,
		);
	});
});
