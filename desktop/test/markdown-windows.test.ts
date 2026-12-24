import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	BrowserWindow,
	BrowserWindowConstructorOptions,
	IpcMain,
	IpcMainEvent,
	IpcMainInvokeEvent,
	Session,
} from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	MARKDOWN_DOCUMENT_CHANNELS as channels,
	MARKDOWN_DOCUMENT_MAX_BYTES,
	MARKDOWN_DOCUMENT_URL,
} from "../../src/shared/markdown-document-contract.js";
import {
	createMarkdownFile,
	type MarkdownDiskFile,
	MarkdownFileError,
	readMarkdownFile,
	resolveMarkdownDestination,
	saveMarkdownFile,
} from "../src/markdown-document-files.js";
import { DesktopMarkdownWindows } from "../src/markdown-windows.js";

const native = vi.hoisted(() => ({ windows: [] as FakeWindow[], focused: null as FakeWindow | null, nextId: 0 }));

class FakeWindow extends EventEmitter {
	private destroyed = false;
	private visible = false;
	readonly show = vi.fn(() => {
		this.visible = true;
	});
	readonly focus = vi.fn();
	readonly setTitle = vi.fn();
	readonly setDocumentEdited = vi.fn();
	readonly webContents = Object.assign(new EventEmitter(), {
		id: ++native.nextId,
		mainFrame: { url: "about:blank" },
		isDestroyed: () => this.isDestroyed(),
		setWindowOpenHandler: vi.fn(),
		send: vi.fn(),
		loadURL: async (url: string) => {
			this.webContents.mainFrame.url = url;
		},
	});

	constructor(readonly options: BrowserWindowConstructorOptions) {
		super();
		native.windows.push(this);
	}

	static getFocusedWindow(): FakeWindow | null {
		return native.focused;
	}

	isMinimized(): boolean {
		return false;
	}

	isVisible(): boolean {
		return this.visible;
	}

	isDestroyed(): boolean {
		return this.destroyed;
	}

	close(): void {
		const event = { preventDefault: vi.fn() };
		this.emit("close", event);
		if (!event.preventDefault.mock.calls.length) this.destroy();
	}

	destroy(): void {
		if (this.destroyed) return;
		this.destroyed = true;
		this.emit("closed");
	}
}

vi.mock("electron", () => ({
	BrowserWindow: Object.assign(
		function createWindow(options: BrowserWindowConstructorOptions) {
			return new FakeWindow(options);
		},
		{ getFocusedWindow: () => FakeWindow.getFocusedWindow() },
	),
}));
vi.mock("../src/markdown-document-files.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/markdown-document-files.js")>();
	return {
		...original,
		readMarkdownFile: vi.fn(),
		saveMarkdownFile: vi.fn(),
		createMarkdownFile: vi.fn(),
		resolveMarkdownDestination: vi.fn(async (path: string) => ({ path })),
	};
});

const ownerInstances: DesktopMarkdownWindows[] = [];

afterEach(() => {
	for (const owner of ownerInstances.splice(0)) owner.dispose();
	native.windows.length = 0;
	native.focused = null;
	vi.resetAllMocks();
});

function setup({ synthetic = false, syntheticRoot }: { synthetic?: boolean; syntheticRoot?: string } = {}) {
	const handlers = new Map<string, Parameters<IpcMain["handle"]>[1]>();
	const handle = (channel: string, handler: Parameters<IpcMain["handle"]>[1]) => handlers.set(channel, handler);
	const events = new EventEmitter();
	const ipc = {
		handle,
		removeHandler: (channel: string) => handlers.delete(channel),
		on: events.on.bind(events),
		off: events.off.bind(events),
	} as unknown as Pick<IpcMain, "handle" | "removeHandler" | "on" | "off">;
	const dialogs = {
		chooseOpen: vi.fn<() => Promise<string | null>>().mockResolvedValue(null),
		chooseSave: vi.fn<() => Promise<string | null>>().mockResolvedValue(null),
		confirmDiscard: vi.fn<() => Promise<boolean>>().mockResolvedValue(false),
		showOpenFailure: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
		showWindowLimit: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
	};
	const onFocusChanged = vi.fn();
	const session = {
		protocol: { handle: vi.fn(), unhandle: vi.fn() },
		webRequest: { onBeforeRequest: vi.fn() },
		setPermissionCheckHandler: vi.fn(),
		setPermissionRequestHandler: vi.fn(),
		setDevicePermissionHandler: vi.fn(),
		setDisplayMediaRequestHandler: vi.fn(),
		on: vi.fn(),
	} as unknown as Session;
	const owner = new DesktopMarkdownWindows({
		ipc,
		session,
		preloadPath: "/bundled/markdown-preload.cjs",
		assetsPath: "/bundled/markdown",
		synthetic,
		syntheticRoot,
		showWindow: true,
		onFocusChanged,
		dialogs,
	});
	ownerInstances.push(owner);
	const invoke = (channel: string, event: IpcMainInvokeEvent, ...args: unknown[]): Promise<unknown> => {
		const handler = handlers.get(channel);
		if (!handler) throw new Error(`Missing ${channel}`);
		return Promise.resolve(handler(event, ...args));
	};
	const markDirty = (window: FakeWindow, value: unknown, ...extra: unknown[]): unknown => {
		const event = ipcEvent(window) as IpcMainEvent;
		events.emit(channels.dirty, event, value, ...extra);
		return event.returnValue;
	};
	return { owner, dialogs, invoke, markDirty, session, onFocusChanged };
}

function ipcEvent(window: FakeWindow): IpcMainInvokeEvent {
	return { sender: window.webContents, senderFrame: window.webContents.mainFrame } as unknown as IpcMainInvokeEvent;
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((finish) => {
		resolve = finish;
	});
	return { promise, resolve };
}

const existing = { path: "/fixture/notes.md", content: "Original" };
const unavailable = { kind: "unavailable" };

describe("standalone Markdown windows", () => {
	it("deduplicates canonical paths and filesystem aliases without replacing a dirty editor", async () => {
		const { owner, invoke, markDirty, session } = setup();
		const pending = deferred<MarkdownDiskFile>();
		vi.mocked(readMarkdownFile)
			.mockReturnValueOnce(pending.promise)
			.mockResolvedValueOnce({ ...existing, content: "External" });
		const opening = owner.open(existing.path);
		await owner.open(existing.path);
		expect(readMarkdownFile).toHaveBeenCalledOnce();
		pending.resolve(existing);
		await opening;
		const [window] = native.windows;
		expect(owner.hasDocuments()).toBe(true);
		expect(owner.hasVisibleDocuments()).toBe(true);
		expect(owner.isDocumentWindow(window as unknown as BrowserWindow)).toBe(true);
		expect(window.options.webPreferences).toMatchObject({
			session,
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false,
			preload: "/bundled/markdown-preload.cjs",
		});
		expect(markDirty(window, true)).toBe(true);
		await owner.open("/fixture/NOTES.md");
		expect(native.windows).toHaveLength(1);
		expect(window.focus).toHaveBeenCalledTimes(2);
		expect(await invoke(channels.load, ipcEvent(window))).toEqual({
			kind: "loaded",
			document: { content: "Original", name: "notes.md", untitled: false },
		});
	});

	it("opens the new name of a moved file without taking over the old path's draft", async () => {
		const { owner, invoke, markDirty } = setup();
		const moved = { ...existing, path: "/fixture/moved.md" };
		vi.mocked(readMarkdownFile).mockResolvedValueOnce(existing).mockResolvedValueOnce(moved);
		await owner.open(existing.path);
		const [oldWindow] = native.windows;
		expect(markDirty(oldWindow, true)).toBe(true);
		await owner.open(moved.path);
		expect(native.windows).toHaveLength(2);
		expect(oldWindow.setDocumentEdited).toHaveBeenLastCalledWith(true);
		expect(await invoke(channels.load, ipcEvent(native.windows[1]))).toEqual({
			kind: "loaded",
			document: { content: "Original", name: "moved.md", untitled: false },
		});
	});

	it("admits only the registered exact main frame and does not take renderer paths", async () => {
		const { owner, invoke, markDirty } = setup();
		await owner.newDocument();
		const [window] = native.windows;
		const renderer = ipcEvent(window);
		const wrongWindow = new FakeWindow({});
		wrongWindow.webContents.mainFrame.url = MARKDOWN_DOCUMENT_URL;
		for (const event of [
			ipcEvent(wrongWindow),
			{ ...renderer, senderFrame: { ...renderer.senderFrame } } as IpcMainInvokeEvent,
		]) {
			expect(await invoke(channels.load, event)).toEqual(unavailable);
			expect(await invoke(channels.save, event, "data", true)).toEqual(unavailable);
		}
		expect(await invoke(channels.load, renderer, "/renderer/path.md")).toEqual(unavailable);
		expect(await invoke(channels.save, renderer, "data", true, "/renderer/path.md")).toEqual(unavailable);
		expect(await invoke(channels.save, renderer, "é".repeat(MARKDOWN_DOCUMENT_MAX_BYTES), false)).toEqual({
			kind: "too-large",
		});
		expect(markDirty(window, true, "extra argument")).toBe(false);
		window.webContents.mainFrame.url = `${MARKDOWN_DOCUMENT_URL}#other`;
		expect(await invoke(channels.load, renderer)).toEqual(unavailable);
		expect(markDirty(window, true)).toBe(false);
		expect(createMarkdownFile).not.toHaveBeenCalled();
	});

	it("keeps close and Quit blocked on a pending write and leaves newer edits dirty", async () => {
		const { owner, dialogs, invoke, markDirty } = setup();
		vi.mocked(readMarkdownFile).mockResolvedValue(existing);
		const saving = deferred<MarkdownDiskFile>();
		vi.mocked(saveMarkdownFile).mockReturnValue(saving.promise);
		await owner.open(existing.path);
		const [window] = native.windows;
		const renderer = ipcEvent(window);
		markDirty(window, true);
		const result = invoke(channels.save, renderer, "First", false);
		const overlapping = await invoke(channels.save, renderer, "Second", false);
		expect(overlapping).toEqual(unavailable);
		expect(await invoke(channels.reload, renderer)).toEqual(unavailable);
		expect(await owner.beginQuit()).toBe(false);
		window.close();
		expect(window.isDestroyed()).toBe(false);
		expect(dialogs.confirmDiscard).not.toHaveBeenCalled();
		expect(markDirty(window, true)).toBe(true);
		saving.resolve({ ...existing, content: "First" });
		expect(await result).toEqual({ kind: "saved", document: { name: "notes.md", untitled: false } });
		expect(window.setDocumentEdited.mock.calls).toEqual([[true]]);
		expect(markDirty(window, false)).toBe(true);
		window.close();
		expect(owner.hasDocuments()).toBe(false);
	});

	it("uses native pickers, protects open and pending Save As targets, and switches only after save", async () => {
		const { owner, dialogs, invoke } = setup();
		dialogs.chooseOpen.mockResolvedValue(existing.path);
		vi.mocked(readMarkdownFile).mockResolvedValue(existing);
		await owner.chooseOpen();
		await owner.newDocument();
		await owner.newDocument();
		const [opened, first, second] = native.windows;
		native.focused = opened;
		owner.dispatch("save-as");
		expect(opened.webContents.send).toHaveBeenCalledWith(channels.command, { kind: "save-as" });
		const event = ipcEvent(first);
		expect(await invoke(channels.save, event, "Draft", false)).toEqual({ kind: "cancelled" });
		expect(dialogs.chooseSave).toHaveBeenCalledWith(first, "Untitled.md");
		dialogs.chooseSave.mockResolvedValue(existing.path);
		expect(await invoke(channels.save, event, "Draft", true)).toEqual({ kind: "exists" });
		expect(createMarkdownFile).not.toHaveBeenCalled();
		const newPath = "/fixture/new.markdown";
		const pending = deferred<MarkdownDiskFile>();
		dialogs.chooseSave.mockResolvedValue(newPath);
		vi.mocked(createMarkdownFile).mockReturnValue(pending.promise);
		const result = invoke(channels.save, event, "Draft", true);
		await vi.waitFor(() =>
			expect(createMarkdownFile).toHaveBeenCalledExactlyOnceWith({ path: newPath }, "Draft", undefined),
		);
		expect(await invoke(channels.save, ipcEvent(second), "Other draft", false)).toEqual({ kind: "exists" });
		expect(first.setTitle).not.toHaveBeenCalled();
		pending.resolve({ path: newPath, content: "Draft" });
		expect(await result).toEqual({ kind: "saved", document: { name: "new.markdown", untitled: false } });
		expect(first.setTitle).toHaveBeenCalledWith("new.markdown");
		vi.mocked(saveMarkdownFile).mockRejectedValue(new MarkdownFileError("conflict"));
		expect(await invoke(channels.save, event, "Newer draft", false)).toEqual({ kind: "conflict" });
		const source = { path: newPath, content: "Draft" };
		expect(saveMarkdownFile).toHaveBeenCalledWith(source, "Newer draft");
		const copyPath = "/fixture/copy.md";
		dialogs.chooseSave.mockResolvedValueOnce(copyPath);
		vi.mocked(createMarkdownFile).mockResolvedValueOnce({ path: copyPath, content: "Newer draft" });
		expect(await invoke(channels.save, event, "Newer draft", true)).toMatchObject({ kind: "saved" });
		expect(createMarkdownFile).toHaveBeenLastCalledWith({ path: copyPath }, "Newer draft", source);
	});

	it("reloads the current file only and never follows a replacement alias into a different document", async () => {
		const { owner, invoke, markDirty } = setup();
		vi.mocked(readMarkdownFile)
			.mockResolvedValueOnce(existing)
			.mockResolvedValueOnce({ path: "/fixture/other.md", content: "Misdirected" })
			.mockResolvedValueOnce({ ...existing, content: "New disk contents" });
		await owner.open(existing.path);
		const [window] = native.windows;
		const event = ipcEvent(window);
		markDirty(window, true);
		expect(await invoke(channels.reload, event, "/fixture/other.md")).toEqual(unavailable);
		expect(await invoke(channels.reload, event)).toEqual({ kind: "conflict" });
		expect(await invoke(channels.load, event)).toEqual({
			kind: "loaded",
			document: { content: "Original", name: "notes.md", untitled: false },
		});
		expect(await invoke(channels.reload, event)).toEqual({
			kind: "loaded",
			document: { content: "New disk contents", name: "notes.md", untitled: false },
		});
		expect(vi.mocked(readMarkdownFile).mock.calls).toEqual([[existing.path], [existing.path], [existing.path]]);
		expect(window.setDocumentEdited.mock.calls).toEqual([[true]]);
	});

	it("freezes native close and IPC until the Quit lease is cancelled or committed", async () => {
		const { owner, dialogs, markDirty, invoke } = setup();
		await owner.newDocument();
		await owner.newDocument();
		const [dirty, clean] = native.windows;
		markDirty(dirty, true);
		const confirmation = deferred<boolean>();
		dialogs.confirmDiscard.mockReturnValueOnce(confirmation.promise);
		const preflight = owner.beginQuit();
		expect(dialogs.confirmDiscard).toHaveBeenCalledWith(dirty, "Untitled.md", 1);
		expect(dirty.webContents.send).toHaveBeenLastCalledWith(channels.command, { kind: "locked", value: true });
		expect(clean.webContents.send).toHaveBeenLastCalledWith(channels.command, { kind: "locked", value: true });
		expect(markDirty(clean, true)).toBe(false);
		expect(await invoke(channels.save, ipcEvent(dirty), "Draft", true)).toEqual(unavailable);
		confirmation.resolve(true);
		expect(await preflight).toBe(true);
		dirty.close();
		clean.close();
		expect(dirty.isDestroyed() || clean.isDestroyed()).toBe(false);
		owner.cancelQuit();
		expect(dirty.webContents.send).toHaveBeenLastCalledWith(channels.command, { kind: "locked", value: false });
		expect(await owner.beginQuit()).toBe(false); // Default prompt is Keep Open.
		dialogs.confirmDiscard.mockResolvedValue(true);
		expect(await owner.beginQuit()).toBe(true);
		owner.commitQuit();
		dirty.close();
		clean.close();
		expect(owner.hasDocuments()).toBe(false);
	});

	it("limits synthesized open and Save As intents to the validated temporary root", async () => {
		const fixture = await mkdtemp(join(await realpath(tmpdir()), "markdown-root-"));
		try {
			const syntheticRoot = join(fixture, "sandbox");
			await mkdir(syntheticRoot);
			const outside = join(fixture, "outside.md");
			const inside = join(syntheticRoot, "inside.markdown");
			await writeFile(outside, "Outside");
			await writeFile(inside, "Inside");
			const { owner, dialogs, invoke } = setup({ synthetic: true, syntheticRoot });
			await owner.open(outside);
			if (process.platform !== "win32") {
				const alias = join(syntheticRoot, "alias.md");
				await symlink(outside, alias);
				await owner.open(alias);
			}
			expect(owner.hasDocuments()).toBe(false);
			expect(readMarkdownFile).not.toHaveBeenCalled();
			vi.mocked(readMarkdownFile).mockResolvedValueOnce({ path: inside, content: "Inside" });
			await owner.open(inside);
			expect(readMarkdownFile).toHaveBeenCalledExactlyOnceWith(inside);
			const event = ipcEvent(native.windows[0]);
			dialogs.chooseSave
				.mockResolvedValueOnce(outside)
				.mockResolvedValueOnce(join(syntheticRoot, "fixture-alias", "new.md"));
			vi.mocked(resolveMarkdownDestination).mockResolvedValueOnce({ path: join(fixture, "new.md") });
			expect(await invoke(channels.save, event, "New", true)).toEqual({ kind: "invalid-file" });
			expect(await invoke(channels.save, event, "New", true)).toEqual({ kind: "invalid-file" });
			expect(createMarkdownFile).not.toHaveBeenCalled();
		} finally {
			await rm(fixture, { recursive: true, force: true });
		}
	});

	it("keeps a dirty window open on cancelled close and destroys only the explicitly discarded window", async () => {
		const { owner, dialogs, markDirty } = setup();
		await owner.newDocument();
		await owner.newDocument();
		const [dirty, other] = native.windows;
		markDirty(dirty, true);
		dirty.close();
		expect(markDirty(dirty, false)).toBe(false);
		await vi.waitFor(() =>
			expect(dirty.webContents.send).toHaveBeenLastCalledWith(channels.command, { kind: "locked", value: false }),
		);
		expect(dirty.isDestroyed()).toBe(false);
		dialogs.confirmDiscard.mockResolvedValue(true);
		dirty.close();
		await vi.waitFor(() => expect(dirty.isDestroyed()).toBe(true));
		expect(other.isDestroyed()).toBe(false);
	});
});
