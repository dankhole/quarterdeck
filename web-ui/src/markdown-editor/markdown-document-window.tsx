import { markdown } from "@codemirror/lang-markdown";
import { Component, type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import { SourceEditorCore } from "@/components/editor/source-editor-core";
import { MarkdownPreview } from "@/components/shared/markdown-preview";
import { Button } from "@/components/ui/button";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog";
import { AlertDialogDescription } from "@/components/ui/dialog";
import type { MarkdownDocumentBridge } from "../../../src/shared/markdown-document-contract";
import {
	canEditMarkdownDocument,
	canReloadMarkdownDocument,
	canSaveMarkdownDocument,
	isMarkdownDocumentDirty,
	MarkdownDocumentSession,
} from "./markdown-document-session";

const markdownLanguage = markdown();

class MarkdownPreviewBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
	state = { failed: false };

	static getDerivedStateFromError() {
		return { failed: true };
	}

	render() {
		return this.state.failed ? (
			<p role="alert">This document could not be previewed. Turn off Preview to edit the source.</p>
		) : (
			this.props.children
		);
	}
}

export function MarkdownDocumentWindow({ bridge }: { bridge: MarkdownDocumentBridge }) {
	const [session] = useState(() => new MarkdownDocumentSession(bridge));
	const state = useSyncExternalStore(session.subscribe, session.getSnapshot);
	const [preview, setPreview] = useState(false);
	useEffect(session.connect, [session]);

	const { buffer, activity, locked, conflict, error, notice } = state;
	const dirty = isMarkdownDocumentDirty(state);
	const status = locked
		? "Editing is paused while Quarterdeck waits to close."
		: activity.kind === "loading"
			? "Opening document…"
			: activity.kind === "saving"
				? "Saving…"
				: activity.kind === "reloading"
					? "Reloading…"
					: (notice ?? (dirty ? "Unsaved changes" : ""));

	return (
		<main className="flex h-full min-w-0 flex-col bg-surface-1">
			<header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-surface-0 px-3 py-2">
				<h1 className="min-w-32 flex-1 truncate text-sm font-medium" title={buffer?.document.name}>
					{buffer?.document.name ?? "Markdown Document"}
				</h1>
				{buffer && (
					<div role="group" aria-label="Markdown document actions" className="flex flex-wrap gap-1.5">
						<Button size="sm" aria-pressed={preview} onClick={() => setPreview(!preview)}>
							Preview
						</Button>
						<Button
							size="sm"
							disabled={!canSaveMarkdownDocument(state, false)}
							onClick={() => void session.save(false)}
						>
							Save
						</Button>
						<Button
							size="sm"
							aria-label="Save As"
							disabled={!canSaveMarkdownDocument(state, true)}
							onClick={() => void session.save(true)}
						>
							Save As…
						</Button>
						{!buffer.document.untitled && (
							<Button
								size="sm"
								aria-label="Reload from Disk"
								disabled={!canReloadMarkdownDocument(state)}
								onClick={session.requestReload}
							>
								Reload from Disk…
							</Button>
						)}
					</div>
				)}
			</header>
			{conflict && (
				<p role="alert" className="border-b border-border px-3 py-2 text-sm text-status-orange">
					The file changed on disk. Your edits are still here. Use Save As to keep them in another file, or Reload
					from Disk to replace them with the current file.
				</p>
			)}
			{error && (
				<div className="flex items-center gap-2 border-b border-border px-3 py-2 text-sm text-readable-status-red">
					<p role="alert">{error}</p>
					{!buffer && (
						<Button size="sm" disabled={locked} onClick={session.retryLoad}>
							Retry
						</Button>
					)}
				</div>
			)}
			{buffer && (
				<>
					<div hidden={preview} className="min-h-0 flex-1">
						<div className="flex h-full flex-col">
							<SourceEditorCore
								key={buffer.generation}
								path="document.md"
								languageExtension={markdownLanguage}
								ariaLabel="Markdown source"
								value={buffer.value}
								readOnly={!canEditMarkdownDocument(state)}
								wordWrap
								allowFileDrop={false}
								onBeforeChange={session.allowChange}
								onChange={session.change}
							/>
						</div>
					</div>
					{preview && (
						<section aria-label="Markdown preview" className="min-h-0 flex-1 overflow-auto overscroll-contain">
							<div className="kb-markdown-rendered mx-auto max-w-4xl break-words px-6 py-4">
								<MarkdownPreviewBoundary key={buffer.generation}>
									<MarkdownPreview content={buffer.value} scope="standalone" />
								</MarkdownPreviewBoundary>
							</div>
						</section>
					)}
				</>
			)}
			<footer
				role="status"
				className="min-h-7 border-t border-border bg-surface-0 px-3 py-1 text-xs text-text-secondary"
			>
				{status}
			</footer>
			<ConfirmationDialog
				open={activity.kind === "confirming-reload"}
				title="Reload from Disk?"
				confirmLabel="Reload from Disk"
				confirmVariant={dirty ? "danger" : "primary"}
				onCancel={session.cancelReload}
				onConfirm={() => void session.confirmReload()}
			>
				<AlertDialogDescription>
					{dirty
						? "Your unsaved edits will be discarded and replaced with the file on disk."
						: "Replace the editor contents with the current file on disk?"}
				</AlertDialogDescription>
			</ConfirmationDialog>
		</main>
	);
}
