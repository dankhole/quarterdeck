import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRuntimeEnvironment } from "@/runtime/runtime-environment";
import { isMacPlatform } from "@/utils/platform";
import type { DesktopAppCommand, DesktopBridge } from "../../../../src/shared/desktop-bridge-contract";
import { useAppHotkeys } from "./use-app-hotkeys";
import { useDesktopApp } from "./use-desktop-app";

vi.mock("@/runtime/runtime-environment", () => ({ getRuntimeEnvironment: vi.fn() }));
const cases = [
	["settings", ",", false, "settings"],
	["new-task", "c", false, "newTask"],
	["open-project", "o", false, "openProject"],
	["file-finder", "p", false, "fileFinder"],
	["text-search", "f", true, "textSearch"],
	["next-waiting-agent", "j", true, "nextWaitingAgent"],
] as const;

describe("exclusive native shortcut delivery", () => {
	let root: Root, container: HTMLDivElement;
	let deliver: ((command: DesktopAppCommand) => void) | undefined;
	const handlers = {
		settings: vi.fn(),
		diagnostics: vi.fn(),
		newTask: vi.fn(),
		openProject: vi.fn(),
		navigate: vi.fn(),
		openAllTasks: vi.fn(),
		nextWaitingAgent: vi.fn(),
		fileFinder: vi.fn(),
		textSearch: vi.fn(),
		toggleShell: vi.fn(),
	};
	function Harness() {
		useAppHotkeys({
			selectedCard: null,
			canUseCreateTaskShortcut: true,
			currentProjectId: "project",
			handleOpenCreateTask: handlers.newTask,
			handleToggleFileFinder: handlers.fileFinder,
			handleToggleTextSearch: handlers.textSearch,
			handleNextWaitingAgent: handlers.nextWaitingAgent,
		});
		useDesktopApp({
			handlers,
			projectActionsEnabled: true,
			runtimeConnected: true,
			notificationProjects: {},
			taskDraftCount: 0,
		});
		return (
			<>
				<input aria-label="Editor input" />
				<div role="dialog" aria-label="Existing dialog">
					<button type="button">Dialog action</button>
				</div>
				<textarea className="xterm-helper-textarea" aria-label="Terminal input" />
			</>
		);
	}
	beforeEach(() => {
		vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X)");
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
		const bridge: DesktopBridge = {
			version: 1,
			bootstrap: {
				runtimeGeneration: "current",
				runtimeOrigin: "http://127.0.0.1:12345",
				capabilities: { desktop: true, nativeDialogs: true, nativeNotifications: false },
			},
			onCommand: (listener) => {
				deliver = listener;
				return () => {
					deliver = undefined;
				};
			},
		};
		Object.defineProperty(window, "quarterdeckDesktop", { value: bridge, configurable: true });
		vi.mocked(getRuntimeEnvironment).mockReturnValue({ kind: "desktop", ...bridge.bootstrap });
		act(() => root.render(<Harness />));
	});
	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		Reflect.deleteProperty(window, "quarterdeckDesktop");
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		vi.clearAllMocks();
	});
	it.each(cases)("delivers %s once with input, dialog, or terminal focus", (command, key, shiftKey, handler) => {
		for (const focus of [
			container.querySelector("input"),
			container.querySelector("button"),
			container.querySelector("textarea"),
		]) {
			if (!focus) throw new Error("Expected focus target");
			focus.focus();
			vi.clearAllMocks();
			const modifiers = {
				metaKey: command === "next-waiting-agent" ? isMacPlatform : command !== "new-task",
				ctrlKey: command === "next-waiting-agent" && !isMacPlatform,
				altKey: command === "new-task",
				shiftKey,
			};
			const event = new KeyboardEvent("keydown", {
				key: command === "new-task" ? "ç" : key,
				code: `Key${key.toUpperCase()}`,
				...modifiers,
				bubbles: true,
				cancelable: true,
			});
			act(() => focus.dispatchEvent(event));
			expect(handlers[handler]).not.toHaveBeenCalled();
			expect(event.defaultPrevented).toBe(false);
			act(() => {
				deliver?.({ runtimeGeneration: "current", command });
				focus.dispatchEvent(new KeyboardEvent("keyup", { key, ...modifiers, bubbles: true }));
			});
			expect(handlers[handler]).toHaveBeenCalledTimes(1);
			for (const [name, action] of Object.entries(handlers))
				if (name !== handler) expect(action).not.toHaveBeenCalled();
		}
	});
	it("captures Alt+C before terminal input when the optional native command bridge is unavailable", () => {
		act(() => root.unmount());
		root = createRoot(container);
		Reflect.deleteProperty(window, "quarterdeckDesktop");
		act(() => root.render(<Harness />));
		const terminal = container.querySelector("textarea");
		if (!terminal) throw new Error("Expected terminal input");
		terminal.focus();
		const encodeTerminalInput = vi.fn((event: KeyboardEvent) => event.stopPropagation());
		terminal.addEventListener("keydown", encodeTerminalInput);
		for (const modifiers of [{}, { ctrlKey: true }, { metaKey: true }, { altKey: true, shiftKey: true }]) {
			act(() => terminal.dispatchEvent(new KeyboardEvent("keydown", { key: "c", code: "KeyC", ...modifiers })));
		}
		expect(encodeTerminalInput).toHaveBeenCalledTimes(4);
		expect(handlers.newTask).not.toHaveBeenCalled();
		for (const repeat of [false, true]) {
			const event = new KeyboardEvent("keydown", {
				key: "ç",
				code: "KeyC",
				altKey: true,
				repeat,
				bubbles: true,
				cancelable: true,
			});
			act(() => terminal.dispatchEvent(event));
			expect(event.defaultPrevented).toBe(true);
		}
		expect(encodeTerminalInput).toHaveBeenCalledTimes(4);
		expect(handlers.newTask).toHaveBeenCalledOnce();
	});
	it("captures Next Waiting Agent before the focused terminal with no native bridge", () => {
		act(() => root.unmount());
		root = createRoot(container);
		Reflect.deleteProperty(window, "quarterdeckDesktop");
		act(() => root.render(<Harness />));
		const terminal = container.querySelector("textarea");
		if (!terminal) throw new Error("Expected terminal input");
		terminal.focus();
		const encodeTerminalInput = vi.fn();
		terminal.addEventListener("keydown", encodeTerminalInput);
		for (const repeat of [false, true]) {
			const event = new KeyboardEvent("keydown", {
				code: "KeyJ",
				key: "J",
				metaKey: isMacPlatform,
				ctrlKey: !isMacPlatform,
				shiftKey: true,
				repeat,
				bubbles: true,
				cancelable: true,
			});
			act(() => terminal.dispatchEvent(event));
			expect(event.defaultPrevented).toBe(true);
		}
		expect(encodeTerminalInput).not.toHaveBeenCalled();
		expect(handlers.nextWaitingAgent).toHaveBeenCalledOnce();
	});
	it("keeps renderer shortcuts active when the optional native command bridge is unavailable", () => {
		act(() => root.unmount());
		root = createRoot(container);
		Reflect.deleteProperty(window, "quarterdeckDesktop");
		act(() => root.render(<Harness />));
		const input = container.querySelector("input");
		if (!input) throw new Error("Expected editor input");
		input.focus();
		for (const [command, key, shiftKey, handler] of cases.filter(([command]) =>
			["file-finder", "text-search"].includes(command),
		)) {
			vi.clearAllMocks();
			act(() => {
				input.dispatchEvent(
					new KeyboardEvent("keydown", {
						key,
						code: `Key${key.toUpperCase()}`,
						metaKey: true,
						shiftKey,
						bubbles: true,
						cancelable: true,
					}),
				);
				input.dispatchEvent(
					new KeyboardEvent("keyup", {
						key,
						code: `Key${key.toUpperCase()}`,
						metaKey: true,
						shiftKey,
						bubbles: true,
					}),
				);
			});
			expect(handlers[handler], command).toHaveBeenCalledTimes(1);
		}
	});
});
