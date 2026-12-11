import {
	type BrowserWindow,
	dialog,
	type MessageBoxOptions,
	type OpenDialogOptions,
	type SaveDialogOptions,
} from "electron";
import type { MarkdownDocumentError } from "../../src/shared/markdown-document-contract.js";

const markdownFilters = [{ name: "Markdown", extensions: ["md", "markdown"] }];

/** Synthetic launches have no unscripted dialogs. The isolated main-process driver may stub Electron's methods. */
export class MarkdownWindowDialogs {
	private readonly nativeOpen = dialog.showOpenDialog;
	private readonly nativeSave = dialog.showSaveDialog;
	private readonly nativeMessage = dialog.showMessageBox;

	constructor(private readonly synthetic: boolean) {}

	async chooseOpen(parent: BrowserWindow | null): Promise<string | null> {
		if (this.synthetic && dialog.showOpenDialog === this.nativeOpen) return null;
		const options: OpenDialogOptions = {
			title: "Open Markdown Document",
			properties: ["openFile"],
			filters: markdownFilters,
		};
		const result = await (parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options));
		return result.canceled ? null : (result.filePaths[0] ?? null);
	}

	async chooseSave(parent: BrowserWindow, defaultPath: string): Promise<string | null> {
		if (this.synthetic && dialog.showSaveDialog === this.nativeSave) return null;
		const options: SaveDialogOptions = {
			title: "Save Markdown Document",
			message: "Choose a new filename. Quarterdeck does not replace existing files with Save As.",
			defaultPath,
			properties: ["createDirectory"],
			filters: markdownFilters,
		};
		const result = await dialog.showSaveDialog(parent, options);
		return result.canceled ? null : (result.filePath ?? null);
	}

	async confirmDiscard(parent: BrowserWindow, name: string, quitCount?: number): Promise<boolean> {
		const quitting = quitCount !== undefined;
		const documents =
			quitCount !== undefined && quitCount > 1 ? `${quitCount} Markdown documents have` : `“${name}” has`;
		const response = await this.message(parent, {
			type: "warning",
			buttons: ["Keep Open", quitting ? "Discard and Quit" : "Discard Changes"],
			cancelId: 0,
			defaultId: 0,
			message: quitting ? "Discard unsaved changes and quit?" : "Discard unsaved changes?",
			detail: `${documents} unsaved changes. To save, choose Keep Open and save in the editor. Discarding can't be undone.`,
		});
		return response === 1;
	}

	async showOpenFailure(parent: BrowserWindow | null, error: MarkdownDocumentError["kind"]): Promise<void> {
		const detail =
			error === "too-large"
				? "Markdown documents can be up to 2 MiB."
				: error === "invalid-file"
					? "Choose a regular UTF-8 file ending in .md or .markdown."
					: "Check that the file is available and that Quarterdeck has permission to read it.";
		await this.message(parent, {
			type: "warning",
			buttons: ["OK"],
			message: "Could not open Markdown document",
			detail,
		});
	}

	async showWindowLimit(parent: BrowserWindow | null): Promise<void> {
		await this.message(parent, {
			type: "info",
			buttons: ["OK"],
			message: "Too many Markdown documents are open",
			detail: "Close a Markdown document and try again.",
		});
	}

	private async message(parent: BrowserWindow | null, options: MessageBoxOptions): Promise<number> {
		if (this.synthetic && dialog.showMessageBox === this.nativeMessage) return options.cancelId ?? 0;
		const result = await (parent && !parent.isDestroyed()
			? dialog.showMessageBox(parent, options)
			: dialog.showMessageBox(options));
		return result.response;
	}
}
