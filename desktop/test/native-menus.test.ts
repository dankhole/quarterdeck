import type { MenuItemConstructorOptions } from "electron";
import { describe, expect, it, vi } from "vitest";
import { desktopMenuTemplate } from "../src/native-menus.js";

function items(template: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
	return template.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? items(item.submenu) : [])]);
}

describe("native menus", () => {
	it("routes Markdown commands independently of project readiness and only enables Save for a document", () => {
		const markdown = {
			focused: true,
			newDocument: vi.fn(),
			openDocument: vi.fn(),
			dispatch: vi.fn(),
			showBoard: vi.fn(),
		};
		const actions = {
			platform: "darwin" as const,
			appName: "Quarterdeck",
			productReady: false,
			updateGuidanceAvailable: false,
			dispatch: vi.fn(),
			showUpdateGuidance: vi.fn(),
			reloadWindow: vi.fn(),
			markdown,
		};
		const get = (id: string) => items(desktopMenuTemplate(actions)).find((item) => item.id === id);
		expect(get("desktop.markdownNew")).toMatchObject({ accelerator: "Cmd+N" });
		expect(get("desktop.markdownOpen")).toMatchObject({ accelerator: "Cmd+Shift+O" });
		const save = get("desktop.markdownSave");
		expect(save).toMatchObject({ accelerator: "Cmd+S", enabled: true });
		save?.click?.({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent);
		expect(markdown.dispatch).toHaveBeenCalledExactlyOnceWith("save");
		const saveAs = get("desktop.markdownSaveAs");
		expect(saveAs).toMatchObject({ accelerator: "Cmd+Shift+S", enabled: true });
		saveAs?.click?.({} as Electron.MenuItem, undefined, {} as Electron.KeyboardEvent);
		expect(markdown.dispatch).toHaveBeenLastCalledWith("save-as");
		expect(get("desktop.showBoard")?.click).toBe(markdown.showBoard);
		markdown.focused = false;
		expect(get("desktop.markdownSave")?.enabled).toBe(false);
		expect(
			items(desktopMenuTemplate({ ...actions, platform: "win32" })).some((item) => item.id?.includes("markdown")),
		).toBe(false);
	});

	it("keeps Select All in the Windows menu but leaves Ctrl+A to the focused renderer", () => {
		const actions = {
			appName: "Quarterdeck",
			productReady: true,
			updateGuidanceAvailable: false,
			dispatch: vi.fn(),
			showUpdateGuidance: vi.fn(),
			reloadWindow: vi.fn(),
		};
		expect(items(desktopMenuTemplate({ ...actions, platform: "win32" }))).toContainEqual({
			role: "selectAll",
			registerAccelerator: false,
		});
		expect(items(desktopMenuTemplate({ ...actions, platform: "darwin" }))).toContainEqual({ role: "selectAll" });
	});
	it.each(["darwin", "win32"] as const)("never offers a standalone browser action on %s", (platform) => {
		const flattened = items(
			desktopMenuTemplate({
				platform,
				appName: "Quarterdeck",
				productReady: true,
				runtimeConnected: true,
				availableCommands: ["settings", "new-task", "open-project"],
				updateGuidanceAvailable: false,
				dispatch: vi.fn(),
				showUpdateGuidance: vi.fn(),
				reloadWindow: vi.fn(),
			}),
		);
		expect(flattened.some((item) => item.id === "desktop.openInBrowser" || item.label === "Open in Browser")).toBe(
			false,
		);
	});
	it("shows checked availability and blocks the item during update coordination", () => {
		const actions = {
			appName: "Quarterdeck",
			platform: "darwin" as const,
			productReady: true,
			updateGuidanceAvailable: true,
			updateLabel: "Update available · v0.12.9…",
			dispatch: vi.fn(),
			showUpdateGuidance: vi.fn(),
			reloadWindow: vi.fn(),
		};
		expect(items(desktopMenuTemplate(actions)).find((item) => item.id === "desktop.updateGuidance")).toMatchObject({
			label: "Update available · v0.12.9…",
			enabled: true,
		});
		expect(
			items(desktopMenuTemplate({ ...actions, updateBusy: true })).find(
				(item) => item.id === "desktop.updateGuidance",
			)?.enabled,
		).toBe(false);
	});
	it("opens owner update guidance without download or restart actions", () => {
		const showUpdateGuidance = vi.fn();
		const template = desktopMenuTemplate({
			appName: "Quarterdeck",
			platform: "darwin" as const,
			productReady: false,
			updateGuidanceAvailable: true,
			dispatch: vi.fn(),
			showUpdateGuidance,
			reloadWindow: vi.fn(),
		});
		const flattened = items(template);
		const update = flattened.find((item) => item.id === "desktop.updateGuidance");
		expect(update?.enabled).toBe(true);
		expect(update?.label).toBe("Update Quarterdeck…");
		update?.click?.({} as Electron.MenuItem, {} as Electron.BrowserWindow, {} as Electron.KeyboardEvent);
		expect(showUpdateGuidance).toHaveBeenCalledOnce();
		expect(flattened.some((item) => item.id === "desktop.checkUpdates" || item.id === "desktop.restartUpdate")).toBe(
			false,
		);
	});
	it.each(["darwin", "win32"] as const)("assigns Alt+C only to New Task on %s", (platform) => {
		const dispatch = vi.fn();
		const flattened = items(
			desktopMenuTemplate({
				platform,
				appName: "Quarterdeck",
				productReady: true,
				runtimeConnected: true,
				availableCommands: ["new-task"],
				updateGuidanceAvailable: false,
				dispatch,
				showUpdateGuidance: vi.fn(),
				reloadWindow: vi.fn(),
			}),
		);
		const matches = flattened.filter((item) => item.accelerator === "Alt+C");
		expect(matches).toHaveLength(1);
		expect(matches[0]).toMatchObject({ id: "desktop.newTask", enabled: true });
		if (platform === "win32") expect(flattened.some((item) => /&c/iu.test(item.label ?? ""))).toBe(false);
		matches[0]?.click?.({} as Electron.MenuItem, {} as Electron.BrowserWindow, {} as Electron.KeyboardEvent);
		expect(dispatch).toHaveBeenCalledExactlyOnceWith("new-task");
	});
	it.each([
		["darwin", "Cmd+Shift+J"],
		["win32", "Ctrl+Shift+J"],
	] as const)("routes All tasks, Board, and Next Waiting Agent from View on %s", (platform, accelerator) => {
		const dispatch = vi.fn();
		const template = desktopMenuTemplate({
			platform,
			appName: "Quarterdeck",
			productReady: true,
			availableCommands: ["inbox", "home", "next-waiting-agent"],
			updateGuidanceAvailable: false,
			dispatch,
			showUpdateGuidance: vi.fn(),
			reloadWindow: vi.fn(),
		});
		const view = template.find(({ label }) => label === "View");
		const buttons = Array.isArray(view?.submenu) ? view.submenu : [];
		expect(buttons.slice(0, 5).map(({ label }) => label)).toEqual([
			"All tasks",
			"Board",
			"Files",
			"Git",
			"Agent Terminal",
		]);
		expect(items(template).filter((item) => item.accelerator === accelerator)).toEqual([
			expect.objectContaining({ label: "Next Waiting Agent", enabled: true }),
		]);
		for (const label of ["All tasks", "Board", "Next Waiting Agent"]) {
			const item = buttons.find((button) => button.label === label);
			expect(item?.enabled).toBe(true);
			item?.click?.({} as Electron.MenuItem, {} as Electron.BrowserWindow, {} as Electron.KeyboardEvent);
		}
		expect(dispatch.mock.calls).toEqual([["inbox"], ["home"], ["next-waiting-agent"]]);
	});
	it("routes Settings once without synthesizing a renderer keyboard event", () => {
		const dispatch = vi.fn();
		const template = desktopMenuTemplate({
			appName: "Quarterdeck",
			platform: "darwin" as const,
			productReady: true,
			availableCommands: ["settings"],
			updateGuidanceAvailable: false,
			dispatch,
			showUpdateGuidance: vi.fn(),
			reloadWindow: vi.fn(),
		});
		const settings = items(template).find((item) => item.id === "desktop.settings");
		expect(settings?.accelerator).toBe("Cmd+,");
		settings?.click?.({} as Electron.MenuItem, {} as Electron.BrowserWindow, {} as Electron.KeyboardEvent);
		expect(dispatch).toHaveBeenCalledExactlyOnceWith("settings");
		expect(items(template).some((item) => item.id === "desktop.environment")).toBe(false);
	});
	it("defaults to disabled until publication and preserves only published offline recovery commands", () => {
		const base = {
			appName: "Quarterdeck",
			platform: "darwin" as const,
			productReady: true,
			updateGuidanceAvailable: false,
			dispatch: vi.fn(),
			showUpdateGuidance: vi.fn(),
			reloadWindow: vi.fn(),
		};
		expect(items(desktopMenuTemplate(base)).find((item) => item.id === "desktop.settings")?.enabled).toBe(false);
		const offline = items(
			desktopMenuTemplate({ ...base, availableCommands: ["settings", "diagnostics"], runtimeConnected: false }),
		);
		expect(offline.find((item) => item.id === "desktop.settings")?.enabled).toBe(true);
		expect(offline.find((item) => item.id === "desktop.newTask")?.enabled).toBe(false);
		expect(offline.find((item) => item.id === "desktop.openInBrowser")).toBeUndefined();
	});

	it("keeps product actions unavailable on startup and omits unchecked reload/devtools roles", () => {
		const template = desktopMenuTemplate({
			appName: "Quarterdeck",
			platform: "darwin" as const,
			productReady: false,
			updateGuidanceAvailable: false,
			dispatch: vi.fn(),
			showUpdateGuidance: vi.fn(),
			reloadWindow: vi.fn(),
		});
		const flattened = items(template);
		expect(flattened.find((item) => item.id === "desktop.newTask")?.enabled).toBe(false);
		expect(flattened.find((item) => item.id === "desktop.updateGuidance")?.enabled).toBe(false);
		expect(
			flattened.some(
				(item) => item.role === "reload" || item.role === "forceReload" || item.role === "toggleDevTools",
			),
		).toBe(false);
		expect(flattened.filter((item) => item.accelerator === "Cmd+,")).toHaveLength(1);
		expect(
			flattened.filter((item) => ["Cmd+J", "Cmd+Shift+D", "Cmd+Shift+S"].includes(item.accelerator ?? "")),
		).toHaveLength(0);
		expect(flattened.find((item) => item.role === "minimize")).toBeDefined();
	});
});
