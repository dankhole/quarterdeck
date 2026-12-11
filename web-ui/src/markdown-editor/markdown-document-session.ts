import type {
	MarkdownDocumentBridge,
	MarkdownDocumentError,
	MarkdownDocumentInfo,
	MarkdownDocumentLoadResult,
	MarkdownDocumentSaveResult,
	MarkdownDocumentSnapshot,
} from "../../../src/shared/markdown-document-contract";

interface Buffer {
	readonly document: MarkdownDocumentInfo;
	readonly value: string;
	readonly saved: string;
	readonly generation: number;
}

type Activity =
	| { readonly kind: "loading" | "idle" | "confirming-reload" | "reloading" }
	| { readonly kind: "saving"; readonly value: string };

export interface MarkdownDocumentState {
	readonly buffer: Buffer | null;
	readonly activity: Activity;
	readonly locked: boolean;
	readonly conflict: boolean;
	readonly error: string | null;
	readonly notice: string | null;
}

export function isMarkdownDocumentDirty({ buffer, activity }: MarkdownDocumentState, value = buffer?.value): boolean {
	if (!buffer) return false;
	// While Save can still commit, keep the native close guard dirty if either outcome leaves unsaved edits.
	return value !== buffer.saved || (activity.kind === "saving" && value !== activity.value);
}

export function canSaveMarkdownDocument(state: MarkdownDocumentState, saveAs: boolean): boolean {
	return (
		!state.locked &&
		state.activity.kind === "idle" &&
		state.buffer !== null &&
		(saveAs || (!state.conflict && (state.buffer.document.untitled || isMarkdownDocumentDirty(state))))
	);
}

export function canReloadMarkdownDocument({ locked, activity, buffer }: MarkdownDocumentState): boolean {
	return !locked && activity.kind === "idle" && buffer !== null && !buffer.document.untitled;
}

export function canEditMarkdownDocument({ locked, activity, buffer }: MarkdownDocumentState): boolean {
	return !locked && buffer !== null && (activity.kind === "idle" || activity.kind === "saving");
}

function errorMessage(error: MarkdownDocumentError, action: "open" | "save" | "reload"): string | null {
	switch (error.kind) {
		case "cancelled":
			return null;
		case "conflict":
			return action === "save" ? null : "The file changed again. Try reloading it again, or use Save As.";
		case "exists":
			return "That file already exists or is open. Choose a different name or location.";
		case "too-large":
			return "This document exceeds the 2 MiB size limit.";
		case "invalid-file":
			return "Choose a regular .md or .markdown file containing UTF-8 text.";
		case "unavailable":
			return `The native window could not ${action} this document right now.`;
		case "failed":
			return `Could not ${action} the document. Try again.`;
	}
}

function loadedBuffer({ content, ...document }: MarkdownDocumentSnapshot, generation: number): Buffer {
	return { document, value: content, saved: content, generation };
}

/** One buffer, disk baseline, and acknowledged native dirty flag per document window. */
export class MarkdownDocumentSession {
	#state: MarkdownDocumentState = {
		buffer: null,
		activity: { kind: "loading" },
		locked: false,
		conflict: false,
		error: null,
		notice: null,
	};
	#bridge: MarkdownDocumentBridge;
	#listeners = new Set<() => void>();
	#started = false;
	#acknowledgedDirty = false;

	constructor(bridge: MarkdownDocumentBridge) {
		this.#bridge = bridge;
	}

	getSnapshot = (): MarkdownDocumentState => this.#state;

	subscribe = (listener: () => void): (() => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	connect = (): (() => void) => {
		const unsubscribe = this.#bridge.onCommand((command) => {
			if (command.kind === "locked") {
				const state = this.#state;
				const activity =
					command.value && state.activity.kind === "confirming-reload"
						? { kind: "idle" as const }
						: state.activity;
				this.#reconcileDirty({ ...state, activity, locked: command.value });
			} else {
				void this.save(command.kind === "save-as");
			}
		});
		if (!this.#started) {
			this.#started = true;
			void this.#load();
		}
		return unsubscribe;
	};

	retryLoad = (): void => {
		const { buffer, locked, activity } = this.#state;
		if (!buffer && !locked && activity.kind === "idle") void this.#load();
	};

	async #load(): Promise<void> {
		this.#publish({ ...this.#state, error: null, activity: { kind: "loading" } });
		let result: MarkdownDocumentLoadResult;
		try {
			result = await this.#bridge.load();
		} catch {
			result = { kind: "failed" };
		}
		this.#publish({
			...this.#state,
			activity: { kind: "idle" },
			buffer: result.kind === "loaded" ? loadedBuffer(result.document, 0) : null,
			error: result.kind === "loaded" ? null : (errorMessage(result, "open") ?? "The document is not open."),
		});
	}

	allowChange = (value: string): boolean => {
		if (!canEditMarkdownDocument(this.#state)) return false;
		if (this.#acknowledgeDirty(isMarkdownDocumentDirty(this.#state, value))) return true;
		// A rejected native dirty transition must not reach CodeMirror's buffer or history.
		this.#publish({ ...this.#state, locked: true });
		return false;
	};

	change = (value: string): void => {
		const { buffer } = this.#state;
		if (!buffer || value === buffer.value) return;
		this.#publish({ ...this.#state, buffer: { ...buffer, value }, notice: null });
	};

	save = async (saveAs: boolean): Promise<void> => {
		const state = this.#state;
		if (!state.buffer || !canSaveMarkdownDocument(state, saveAs)) return;
		const { value } = state.buffer;
		this.#publish({ ...state, activity: { kind: "saving", value }, error: null, notice: null });
		let result: MarkdownDocumentSaveResult;
		try {
			result = await this.#bridge.save(value, saveAs || state.buffer.document.untitled);
		} catch {
			result = { kind: "failed" };
		}
		const latest = this.#state;
		if (result.kind === "saved" && latest.buffer) {
			this.#reconcileDirty({
				...latest,
				activity: { kind: "idle" },
				buffer: { ...latest.buffer, document: result.document, saved: value },
				conflict: false,
				notice: latest.buffer.value === value ? "Saved." : "Saved. Newer edits are unsaved.",
			});
		} else if (result.kind !== "saved") {
			this.#reconcileDirty({
				...latest,
				activity: { kind: "idle" },
				conflict: latest.conflict || result.kind === "conflict",
				error: errorMessage(result, "save"),
			});
		}
	};

	requestReload = (): void => {
		if (!canReloadMarkdownDocument(this.#state)) return;
		this.#publish({ ...this.#state, activity: { kind: "confirming-reload" } });
	};

	cancelReload = (): void => {
		if (this.#state.activity.kind !== "confirming-reload") return;
		this.#publish({ ...this.#state, activity: { kind: "idle" } });
	};

	confirmReload = async (): Promise<void> => {
		const state = this.#state;
		if (state.locked || state.activity.kind !== "confirming-reload" || !state.buffer) return;
		const generation = state.buffer.generation + 1;
		this.#publish({ ...state, activity: { kind: "reloading" }, error: null, notice: null });
		let result: MarkdownDocumentLoadResult;
		try {
			result = await this.#bridge.reload();
		} catch {
			result = { kind: "failed" };
		}
		const latest = this.#state;
		this.#reconcileDirty(
			result.kind === "loaded"
				? {
						...latest,
						activity: { kind: "idle" },
						buffer: loadedBuffer(result.document, generation),
						conflict: false,
						notice: "Reloaded from disk.",
					}
				: { ...latest, activity: { kind: "idle" }, error: errorMessage(result, "reload") },
		);
	};

	#acknowledgeDirty(dirty: boolean): boolean {
		if (this.#acknowledgedDirty === dirty) return true;
		try {
			if (!this.#bridge.setDirty(dirty)) return false;
		} catch {
			return false;
		}
		this.#acknowledgedDirty = dirty;
		return true;
	}

	#reconcileDirty(state: MarkdownDocumentState): void {
		// A successful write or a confirmed reload changes the disk baseline even if a native
		// close guard has since locked the window. Reconcile the flag when main unlocks again.
		const locked = state.locked || !this.#acknowledgeDirty(isMarkdownDocumentDirty(state));
		this.#publish({ ...state, locked });
	}

	#publish(state: MarkdownDocumentState): void {
		this.#state = state;
		for (const listener of this.#listeners) listener();
	}
}
