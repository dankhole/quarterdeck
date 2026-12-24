/** Window-local Markdown editor bridge. Only native main may choose a filesystem path. */
export const MARKDOWN_DOCUMENT_ORIGIN = "app://quarterdeck-markdown";
export const MARKDOWN_DOCUMENT_URL = `${MARKDOWN_DOCUMENT_ORIGIN}/index.html`;
export const MARKDOWN_DOCUMENT_MAX_BYTES = 2 * 1024 * 1024;

export const MARKDOWN_DOCUMENT_CHANNELS = {
	load: "quarterdeck-markdown:load",
	save: "quarterdeck-markdown:save",
	reload: "quarterdeck-markdown:reload",
	dirty: "quarterdeck-markdown:dirty",
	command: "quarterdeck-markdown:command",
} as const;

export interface MarkdownDocumentInfo {
	readonly name: string;
	readonly untitled: boolean;
}

export interface MarkdownDocumentSnapshot extends MarkdownDocumentInfo {
	readonly content: string;
}

export type MarkdownDocumentError =
	| { readonly kind: "conflict" | "exists" | "too-large" | "invalid-file" | "unavailable" | "failed" }
	| { readonly kind: "cancelled" };

export type MarkdownDocumentLoadResult =
	| { readonly kind: "loaded"; readonly document: MarkdownDocumentSnapshot }
	| MarkdownDocumentError;
export type MarkdownDocumentSaveResult =
	| { readonly kind: "saved"; readonly document: MarkdownDocumentInfo }
	| MarkdownDocumentError;

export type MarkdownDocumentCommand =
	| { readonly kind: "save" | "save-as" }
	| { readonly kind: "locked"; readonly value: boolean };

export interface MarkdownDocumentBridge {
	load(): Promise<MarkdownDocumentLoadResult>;
	save(content: string, saveAs: boolean): Promise<MarkdownDocumentSaveResult>;
	reload(): Promise<MarkdownDocumentLoadResult>;
	/** Synchronously acknowledge the dirty state; false means the native document is locked. */
	setDirty(dirty: boolean): boolean;
	onCommand(listener: (command: MarkdownDocumentCommand) => void): () => void;
}
