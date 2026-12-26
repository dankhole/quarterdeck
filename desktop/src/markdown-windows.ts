import { realpath } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { BrowserWindow, type IpcMain, type IpcMainEvent, type Session } from "electron";
import { isFileSystemPathWithin } from "../../src/core/path-comparison.js";
import {
	MARKDOWN_DOCUMENT_CHANNELS as channels,
	MARKDOWN_DOCUMENT_MAX_BYTES,
	MARKDOWN_DOCUMENT_URL,
	type MarkdownDocumentCommand,
	type MarkdownDocumentError,
	type MarkdownDocumentInfo,
	type MarkdownDocumentLoadResult,
	type MarkdownDocumentSaveResult,
} from "../../src/shared/markdown-document-contract.js";
import {
	createMarkdownFile,
	hasMarkdownSuffix,
	MarkdownFileError,
	readMarkdownFile,
	resolveMarkdownDestination,
	saveMarkdownFile,
} from "./markdown-document-files.js";
import { installMarkdownStaticSession } from "./markdown-static-session.js";
import { MarkdownWindowDialogs } from "./markdown-window-dialogs.js";

const windowLimit = 8;
const pendingOpenLimit = 16;
const untitledName = "Untitled.md";
const unavailable = { kind: "unavailable" } as const;

type MarkdownFile = Awaited<ReturnType<typeof readMarkdownFile>>;
type DocumentWindow = {
	window: BrowserWindow;
	file: MarkdownFile | null;
	ready: boolean;
	dirty: boolean;
	busy: boolean;
	closing: boolean;
};
type QuitLease = { accepted: boolean; committed: boolean };

interface MarkdownWindowsOptions {
	ipc: Pick<IpcMain, "handle" | "removeHandler" | "on" | "off">;
	session: Session;
	assetsPath: string;
	preloadPath: string;
	showWindow: boolean;
	synthetic: boolean;
	/** The canonical temp root already validated by the Agent Lab launcher. */
	syntheticRoot?: string;
	onFocusChanged: () => void;
	dialogs?: Pick<
		MarkdownWindowDialogs,
		"chooseOpen" | "chooseSave" | "confirmDiscard" | "showOpenFailure" | "showWindowLimit"
	>;
}

function documentInfo(file: MarkdownFile | null): MarkdownDocumentInfo {
	return file ? { name: basename(file.path), untitled: false } : { name: untitledName, untitled: true };
}

function documentSnapshot(file: MarkdownFile | null): MarkdownDocumentLoadResult {
	return { kind: "loaded", document: { ...documentInfo(file), content: file?.content ?? "" } };
}

function fileError(error: unknown): MarkdownDocumentError {
	return error instanceof MarkdownFileError ? { kind: error.kind } : { kind: "failed" };
}

/** Owns standalone windows and their file capabilities. Never calls project or runtime services. */
export class DesktopMarkdownWindows {
	private readonly documents = new Map<number, DocumentWindow>();
	private readonly opening = new Set<string>();
	private readonly writingPaths = new Map<string, DocumentWindow>();
	private readonly dialogs: NonNullable<MarkdownWindowsOptions["dialogs"]>;
	private readonly removeProtocol: () => void;
	private openPicker = false;
	private active = 0;
	private quit: QuitLease | null = null;
	private disposed = false;

	constructor(private readonly options: MarkdownWindowsOptions) {
		this.dialogs = options.dialogs ?? new MarkdownWindowDialogs(options.synthetic);
		this.removeProtocol = installMarkdownStaticSession(
			options.session,
			options.assetsPath,
			(id) => this.documents.get(id)?.window.webContents,
			!options.synthetic,
		);
		options.ipc.handle(channels.load, (event, ...args: unknown[]): MarkdownDocumentLoadResult => {
			const entry = this.sender(event);
			return entry && args.length === 0 && !entry.busy ? documentSnapshot(entry.file) : unavailable;
		});
		options.ipc.handle(channels.save, async (event, ...args: unknown[]): Promise<MarkdownDocumentSaveResult> => {
			const entry = this.sender(event);
			if (
				!entry ||
				args.length !== 2 ||
				typeof args[0] !== "string" ||
				typeof args[1] !== "boolean" ||
				this.locked(entry) ||
				entry.busy
			)
				return unavailable;
			const [content, saveAs] = args;
			if (content.length > MARKDOWN_DOCUMENT_MAX_BYTES || Buffer.byteLength(content) > MARKDOWN_DOCUMENT_MAX_BYTES)
				return { kind: "too-large" };
			return this.runDocumentOperation(entry, () => this.save(entry, content, saveAs));
		});
		options.ipc.handle(channels.reload, async (event, ...args: unknown[]): Promise<MarkdownDocumentLoadResult> => {
			const entry = this.sender(event);
			const file = entry?.file;
			if (!entry || !file || args.length !== 0 || this.locked(entry) || entry.busy) return unavailable;
			return this.runDocumentOperation(entry, async () => {
				try {
					const current = await this.readFile(file.path);
					// A replacement alias must not retarget this capability or share another window's file.
					if (current.path !== file.path || this.findByPath(current.path, entry)) return { kind: "conflict" };
					if (entry.window.isDestroyed()) return unavailable;
					entry.file = current;
					return documentSnapshot(current);
				} catch (error) {
					return fileError(error);
				}
			});
		});
		options.ipc.on(channels.dirty, this.onDirty);
	}

	async open(path: string): Promise<void> {
		if (this.disposed || this.quit) return;
		const current = this.findByPath(path);
		if (current) {
			this.show(current);
			return;
		}
		if (this.opening.has(path) || this.opening.size >= pendingOpenLimit) return;
		this.opening.add(path);
		try {
			await this.track(async () => {
				try {
					const file = await this.readFile(path);
					if (this.disposed) return;
					const current = this.writingPaths.get(file.path) ?? this.findByPath(file.path);
					if (current) this.show(current);
					else await this.createWindow(file);
				} catch (error) {
					await this.reportOpenFailure(fileError(error));
				}
			});
		} finally {
			this.opening.delete(path);
		}
	}

	async chooseOpen(): Promise<void> {
		if (this.disposed || this.quit || this.openPicker) return;
		this.openPicker = true;
		try {
			await this.track(async () => {
				try {
					const path = await this.dialogs.chooseOpen(BrowserWindow.getFocusedWindow());
					if (path) await this.open(path);
				} catch {
					await this.reportOpenFailure({ kind: "failed" });
				}
			});
		} finally {
			this.openPicker = false;
		}
	}

	async newDocument(): Promise<void> {
		if (this.disposed || this.quit) return;
		await this.track(async () => {
			try {
				await this.createWindow(null);
			} catch (error) {
				await this.reportOpenFailure(fileError(error));
			}
		});
	}

	hasDocuments(): boolean {
		return this.documents.size > 0;
	}

	hasVisibleDocuments(): boolean {
		return [...this.documents.values()].some(
			({ window }) => !window.isDestroyed() && window.isVisible() && !window.isMinimized(),
		);
	}

	isDocumentWindow(window: BrowserWindow | null): boolean {
		return Boolean(window && !window.isDestroyed() && this.documents.get(window.webContents.id)?.window === window);
	}

	dispatch(kind: "save" | "save-as"): void {
		const focused = BrowserWindow.getFocusedWindow();
		if (!focused || focused.isDestroyed()) return;
		const entry = this.documents.get(focused.webContents.id);
		if (entry?.window === focused && !this.locked(entry) && !entry.busy) this.send(entry, { kind });
	}

	/** Freeze all documents before any async prompt. Do not discard until the app commits its own quit. */
	async beginQuit(): Promise<boolean> {
		if (this.disposed || this.quit || this.active > 0) return false;
		const lease: QuitLease = { accepted: false, committed: false };
		this.quit = lease;
		for (const entry of this.documents.values()) this.send(entry, { kind: "locked", value: true });
		const dirty = [...this.documents.values()].filter((entry) => entry.dirty);
		const focused = BrowserWindow.getFocusedWindow();
		const first = dirty.find(({ window }) => window === focused) ?? dirty[0];
		try {
			if (first) {
				this.show(first);
				const approved = await this.track(() =>
					this.dialogs.confirmDiscard(first.window, documentInfo(first.file).name, dirty.length),
				);
				if (!approved) return false;
			}
			if (this.disposed || this.quit !== lease) return false;
			lease.accepted = true;
			return true;
		} catch {
			return false;
		} finally {
			if (!lease.accepted && this.quit === lease) this.cancelQuit();
		}
	}

	commitQuit(): void {
		if (this.quit?.accepted) this.quit.committed = true;
	}

	cancelQuit(): void {
		if (!this.quit || this.quit.committed) return;
		this.quit = null;
		for (const entry of this.documents.values()) this.send(entry, { kind: "locked", value: false });
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const entry of this.documents.values()) if (!entry.window.isDestroyed()) entry.window.destroy();
		this.removeProtocol();
		for (const channel of [channels.load, channels.save, channels.reload]) this.options.ipc.removeHandler(channel);
		this.options.ipc.off(channels.dirty, this.onDirty);
	}

	private readonly onDirty = (event: IpcMainEvent, ...args: unknown[]): void => {
		const entry = this.sender(event);
		if (!entry || args.length !== 1 || typeof args[0] !== "boolean" || this.locked(entry)) {
			event.returnValue = false;
			return;
		}
		if (entry.dirty !== args[0]) {
			entry.dirty = args[0];
			entry.window.setDocumentEdited(entry.dirty);
		}
		event.returnValue = true;
	};

	private sender(event: Pick<IpcMainEvent, "sender" | "senderFrame">): DocumentWindow | undefined {
		if (this.disposed || event.sender.isDestroyed() || !event.senderFrame) return undefined;
		const entry = this.documents.get(event.sender.id);
		if (!entry || entry.window.isDestroyed() || entry.window.webContents !== event.sender) return undefined;
		return event.senderFrame === event.sender.mainFrame && event.senderFrame.url === MARKDOWN_DOCUMENT_URL
			? entry
			: undefined;
	}

	private locked(entry: DocumentWindow): boolean {
		return this.disposed || Boolean(this.quit) || entry.closing;
	}

	private findByPath(path: string, except?: DocumentWindow): DocumentWindow | undefined {
		// The filesystem supplies canonical spelling. Do not deduplicate by inode: an external
		// rename can move that inode to a new path while the old editor still holds a draft.
		return [...this.documents.values()].find((entry) => entry !== except && entry.file?.path === path);
	}

	private send(entry: DocumentWindow, command: MarkdownDocumentCommand): void {
		if (entry.window.isDestroyed() || entry.window.webContents.mainFrame.url !== MARKDOWN_DOCUMENT_URL) return;
		entry.window.webContents.send(channels.command, command);
	}

	private show({ window, ready }: DocumentWindow): void {
		if (!ready || !this.options.showWindow || window.isDestroyed()) return;
		if (window.isMinimized()) window.restore();
		window.show();
		window.focus();
	}

	private allowedPath(path: string): boolean {
		if (!this.options.synthetic) return true;
		const root = this.options.syntheticRoot;
		return Boolean(root && isAbsolute(path) && isFileSystemPathWithin(root, path));
	}

	private async readFile(path: string): Promise<MarkdownFile> {
		if (!this.options.synthetic) return readMarkdownFile(path);
		if (!this.allowedPath(path) || !hasMarkdownSuffix(path)) throw new MarkdownFileError("invalid-file");
		// A fixture-local alias can still point at the user's real filesystem.
		const canonical = await realpath(path).catch(() => null);
		if (!canonical || !this.allowedPath(canonical)) throw new MarkdownFileError("invalid-file");
		const file = await readMarkdownFile(canonical);
		if (!this.allowedPath(file.path)) throw new MarkdownFileError("invalid-file");
		return file;
	}

	private async reportOpenFailure(error: MarkdownDocumentError): Promise<void> {
		if (!this.disposed)
			await this.dialogs.showOpenFailure(BrowserWindow.getFocusedWindow(), error.kind).catch(() => undefined);
	}

	private async createWindow(file: MarkdownFile | null): Promise<void> {
		if (this.documents.size >= windowLimit) {
			await this.dialogs.showWindowLimit(BrowserWindow.getFocusedWindow());
			return;
		}
		const { session, preloadPath, onFocusChanged } = this.options;
		const window = new BrowserWindow({
			width: 900,
			height: 700,
			minWidth: 460,
			minHeight: 350,
			show: false,
			title: documentInfo(file).name,
			webPreferences: {
				session,
				preload: preloadPath,
				contextIsolation: true,
				sandbox: true,
				nodeIntegration: false,
				webSecurity: true,
				allowRunningInsecureContent: false,
				webviewTag: false,
				spellcheck: false,
			},
		});
		const contents = window.webContents;
		const contentsId = contents.id;
		const entry: DocumentWindow = { window, file, ready: false, dirty: false, busy: false, closing: false };
		this.documents.set(contentsId, entry);
		window.on("focus", onFocusChanged);
		window.on("blur", onFocusChanged);
		window.on("close", (event) => {
			if (this.quit?.committed) return;
			if (this.locked(entry) || entry.busy) {
				event.preventDefault();
				return;
			}
			if (entry.dirty) {
				event.preventDefault();
				void this.confirmClose(entry);
			}
		});
		window.once("closed", () => {
			this.documents.delete(contentsId);
			onFocusChanged();
		});
		contents.setWindowOpenHandler(() => ({ action: "deny" }));
		contents.on("will-frame-navigate", (event) => event.preventDefault());
		contents.on("will-redirect", (event) => event.preventDefault());
		contents.on("will-attach-webview", (event) => event.preventDefault());
		// An admitted native close cannot be vetoed by a renderer unload handler.
		contents.on("will-prevent-unload", (event) => event.preventDefault());
		contents.on("render-process-gone", (_event, { reason }) => {
			if (reason !== "clean-exit" && !window.isDestroyed()) window.destroy();
		});
		window.on("page-title-updated", (event) => event.preventDefault());
		try {
			await contents.loadURL(MARKDOWN_DOCUMENT_URL);
			entry.ready = true;
			this.show(entry);
		} catch (error) {
			if (!window.isDestroyed()) window.destroy();
			throw error;
		}
	}

	private async confirmClose(entry: DocumentWindow): Promise<void> {
		entry.closing = true;
		this.send(entry, { kind: "locked", value: true });
		try {
			const discard = await this.track(() =>
				this.dialogs.confirmDiscard(entry.window, documentInfo(entry.file).name),
			);
			if (discard && !entry.window.isDestroyed()) entry.window.destroy();
		} catch {
			// A failed native prompt preserves the document and returns control to its editor.
		} finally {
			entry.closing = false;
			this.send(entry, { kind: "locked", value: false });
		}
	}

	private async save(entry: DocumentWindow, content: string, saveAs: boolean): Promise<MarkdownDocumentSaveResult> {
		try {
			const original = entry.file;
			let path: string;
			let write: () => Promise<MarkdownFile>;
			if (!original || saveAs) {
				const picked = await this.dialogs.chooseSave(entry.window, original?.path ?? untitledName);
				if (!picked) return { kind: "cancelled" };
				if (!this.allowedPath(picked)) return { kind: "invalid-file" };
				const destination = await resolveMarkdownDestination(picked);
				path = destination.path;
				if (!this.allowedPath(path)) return { kind: "invalid-file" };
				if (this.findByPath(path) || this.writingPaths.has(path)) return { kind: "exists" };
				write = () => createMarkdownFile(destination, content, original ?? undefined);
			} else {
				path = original.path;
				write = () => saveMarkdownFile(original, content);
			}
			if (this.disposed || entry.window.isDestroyed()) return unavailable;
			this.writingPaths.set(path, entry);
			try {
				const file = await write();
				if (entry.window.isDestroyed()) return unavailable;
				entry.file = file;
				const document = documentInfo(file);
				entry.window.setTitle(document.name);
				// Only the renderer can acknowledge that it hasn't made newer edits during the write.
				return { kind: "saved", document };
			} finally {
				this.writingPaths.delete(path);
			}
		} catch (error) {
			return fileError(error);
		}
	}

	private async runDocumentOperation<T>(entry: DocumentWindow, operation: () => Promise<T>): Promise<T> {
		entry.busy = true;
		try {
			return await this.track(operation);
		} finally {
			entry.busy = false;
		}
	}

	private async track<T>(operation: () => Promise<T>): Promise<T> {
		this.active++;
		try {
			return await operation();
		} finally {
			this.active--;
		}
	}
}
