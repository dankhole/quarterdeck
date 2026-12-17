import { describe, expect, it } from "vitest";
import { createFallbackTaskTitle } from "../../src/title/title-fallback";

describe("createFallbackTaskTitle", () => {
	it.each([
		["Hey team!\nCould you please fix OAuth timeout after login? Thanks!", "fix OAuth timeout after login"],
		["Hi, I’m Jo. Can you restore search focus?", "restore search focus"],
		["Read AGENTS.md first. Trace why previews go blank.", "Trace why previews go blank"],
		["Please keep HTTP/2 enabled on the API proxy.", "keep HTTP/2 enabled on the API proxy"],
		["ENG-123: Restore focus after closing search", "Restore focus after closing search"],
		[
			"[ENG-123](https://example.test/browse/ENG-123)\nRestore focus after closing search",
			"Restore focus after closing search",
		],
		["#123 — Restore focus after closing search", "Restore focus after closing search"],
		["ENG-123", "ENG-123"],
		["Compare ENG-123 with ENG-124", "Compare ENG-123 with ENG-124"],
		["Inspect `resolveUser_ID` in src/auth/OAuthClient.ts", "Inspect resolveUser_ID in src/auth/OAuthClient.ts"],
		["pnpm changes cwd when resolving packages", "pnpm changes cwd when resolving packages"],
		["Corriger l’erreur d’OAuth après la reconnexion.", "Corriger l’erreur d’OAuth après la reconnexion"],
		["修复搜索关闭后焦点丢失。保留现有的快捷键。", "修复搜索关闭后焦点丢失"],
		[
			"Fix [the OAuth refresh flow](https://example.test/?token=private) in `useLogin()`.",
			"Fix the OAuth refresh flow in useLogin()",
		],
		["Investigate login timeout using https://example.test/?token=private", "Investigate login timeout"],
		["Check the login response with `curl -H 'Authorization: private' localhost`", "Check the login response"],
	])("keeps a readable source phrase from %j", (source, expected) => {
		expect(createFallbackTaskTitle(source)).toBe(expected);
	});

	it("skips pasted URLs, code, and log noise before a request", () => {
		const source = [
			"Here are the logs:",
			"https://example.test/?token=private",
			"2025-11-08T10:25:40Z ERROR Uncaught exception",
			"TypeError: invalid response",
			"    at handler (/local/private/auth.ts:2:3)",
			"~~~ts",
			"const API_KEY = 'private';",
			"~~~",
			"$ pnpm test OAuthClient",
			"Please keep the Search Box focused after OAuth redirect.",
		].join("\n");
		expect(createFallbackTaskTitle(source)).toBe("keep the Search Box focused after OAuth redirect");
	});

	it.each([
		"\n \t",
		"Hello!\nYes please.",
		"https://example.test/?token=private",
		"[ERROR] Invalid token private\nTypeError: invalid response\n    at handler (/local/private/auth.ts:2:3)",
		"```ts\nconst API_KEY = 'private';\n```",
		"```ts\nconst API_KEY = 'private';",
		"const API_KEY = 'private';",
		"`curl -H 'Authorization: private' localhost`",
		"x".repeat(81),
	])("does not turn unusable input into a title: %j", (source) => {
		expect(createFallbackTaskTitle(source)).toBeNull();
	});

	it("ends a long phrase at a whole word without leaving a dangling connector", () => {
		const expected = "Restore keyboard focus to the original search result after closing the panel";
		expect(createFallbackTaskTitle(`${expected} and accompanying navigation bar`)).toBe(expected);
	});

	it("can use a source phrase of exactly 80 characters", () => {
		const identifier = `OAuth${"X".repeat(75)}`;
		expect(createFallbackTaskTitle(identifier)).toBe(identifier);
	});
});
