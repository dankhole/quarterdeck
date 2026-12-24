import { DEFAULT_PROMPT_SHORTCUTS } from "@runtime-config-defaults";
import { useEffect, useRef, useState } from "react";
import { showAppToast } from "@/components/app-toaster";
import { Button } from "@/components/ui/button";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogBody,
	AlertDialogCancel,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/dialog";
import { fetchRuntimeConfig, saveRuntimeConfig } from "@/runtime/runtime-config-query";
import type { PromptShortcut, RuntimeConfigResponse } from "@/runtime/types";
import { useTrpcQuery } from "@/runtime/use-trpc-query";
import { toErrorMessage } from "@/utils/to-error-message";
import { PromptShortcutEditorDialog } from "./prompt-shortcut-editor-dialog";

const normalizeShortcutLabel = (label: string) => label.trim().toLowerCase();
const defaultLabels = new Set(DEFAULT_PROMPT_SHORTCUTS.map((shortcut) => normalizeShortcutLabel(shortcut.label)));
const defaultNames = DEFAULT_PROMPT_SHORTCUTS.map((shortcut) => shortcut.label).join(", ");

function readPromptFields(config: RuntimeConfigResponse) {
	return {
		shortcuts: config.promptShortcuts ?? [],
		hiddenDefaults: config.hiddenDefaultPromptShortcuts ?? [],
	};
}

async function loadPromptFields() {
	return readPromptFields(await fetchRuntimeConfig(null));
}

/** Uses a fresh global baseline per Settings session, independent of its opening project. */
export function PromptShortcutDefaultsSection({
	disabled,
	onSaved,
}: {
	disabled: boolean;
	onSaved: () => void;
}): React.ReactElement {
	const {
		data: promptFields,
		setData: setPromptFields,
		isError,
		refetch,
	} = useTrpcQuery({
		enabled: true,
		queryFn: loadPromptFields,
	});
	const [editorOpen, setEditorOpen] = useState(false);
	const [confirmOpen, setConfirmOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const editorOpenerRef = useRef<HTMLButtonElement | null>(null);
	const restoreButtonRef = useRef<HTMLButtonElement | null>(null);
	const headingRef = useRef<HTMLHeadingElement | null>(null);
	const wasConfirmationOpenRef = useRef(false);
	const shortcuts = promptFields?.shortcuts ?? [];
	const needsRestore =
		promptFields?.hiddenDefaults.some((label) => defaultLabels.has(normalizeShortcutLabel(label))) ||
		DEFAULT_PROMPT_SHORTCUTS.some((defaultShortcut) => {
			const match = shortcuts.find(
				(shortcut) => normalizeShortcutLabel(shortcut.label) === normalizeShortcutLabel(defaultShortcut.label),
			);
			return match !== undefined && match.prompt !== defaultShortcut.prompt;
		});

	// This confirmation has no Radix Trigger. Restore focus explicitly to a
	// stable element even when the saved response makes the restore button disabled.
	useEffect(() => {
		if (wasConfirmationOpenRef.current && !confirmOpen) {
			const button = restoreButtonRef.current;
			if (button && !button.disabled) button.focus();
			else headingRef.current?.focus();
		}
		wasConfirmationOpenRef.current = confirmOpen;
	}, [confirmOpen]);

	const savePromptFields = async (nextShortcuts: PromptShortcut[], hiddenDefaults: string[]) => {
		const saved = await saveRuntimeConfig(null, {
			promptShortcuts: nextShortcuts,
			hiddenDefaultPromptShortcuts: hiddenDefaults,
		});
		// Apply the server's merged defaults and custom shortcuts before another editor can open.
		setPromptFields(readPromptFields(saved));
		onSaved();
	};

	const saveEditor = async (nextShortcuts: PromptShortcut[], hiddenDefaults: string[]) => {
		try {
			await savePromptFields(nextShortcuts, hiddenDefaults);
			return true;
		} catch (cause) {
			showAppToast({ intent: "danger", message: `Could not save prompt shortcuts: ${toErrorMessage(cause)}` });
			return false;
		}
	};

	const restoreDefaults = async () => {
		if (busy || disabled || !promptFields) return;
		setBusy(true);
		setError(null);
		try {
			await savePromptFields(
				shortcuts.filter((shortcut) => !defaultLabels.has(normalizeShortcutLabel(shortcut.label))),
				[],
			);
			setConfirmOpen(false);
			showAppToast({ intent: "success", message: "Default prompt shortcuts restored.", timeout: 3000 });
		} catch (cause) {
			setError(`Could not restore default prompt shortcuts: ${toErrorMessage(cause)}`);
		} finally {
			setBusy(false);
		}
	};

	return (
		<section className="space-y-4 text-sm leading-6">
			<div className="space-y-3">
				<p className="m-0 text-text-secondary">
					Prompt shortcuts paste reusable prompts into the task's agent terminal. Review or edit the draft, then
					press Enter to send.
				</p>
				<Button
					size="dialog"
					variant="primary"
					ref={editorOpenerRef}
					disabled={disabled || busy || !promptFields}
					onClick={() => setEditorOpen(true)}
				>
					Manage prompt shortcuts
				</Button>
				{!promptFields &&
					(isError ? (
						<div className="space-y-2">
							<p role="alert" className="m-0 text-readable-status-red">
								Could not load prompt shortcuts.
							</p>
							<Button size="dialog" onClick={() => void refetch()}>
								Retry loading prompt shortcuts
							</Button>
						</div>
					) : (
						<p role="status" className="m-0 text-text-secondary">
							Loading prompt shortcuts…
						</p>
					))}
			</div>
			<div className="space-y-2 border-t border-border pt-4">
				<h3
					ref={headingRef}
					tabIndex={-1}
					className="m-0 text-[13px] font-semibold text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus"
				>
					Built-in prompt shortcuts
				</h3>
				<Button
					ref={restoreButtonRef}
					size="dialog"
					disabled={disabled || busy || !needsRestore}
					onClick={() => {
						setError(null);
						setConfirmOpen(true);
					}}
				>
					Restore defaults now…
				</Button>
				<p className="m-0 text-text-secondary">
					{!needsRestore && promptFields
						? "You're already using the built-in defaults."
						: "Restores the built-in shortcuts for all projects immediately. Custom shortcuts with other names are preserved."}
				</p>
			</div>
			{editorOpen && promptFields && (
				<PromptShortcutEditorDialog
					open
					onOpenChange={setEditorOpen}
					shortcuts={promptFields.shortcuts}
					hiddenDefaultPromptShortcuts={promptFields.hiddenDefaults}
					onSave={saveEditor}
					onCloseAutoFocus={(event) => {
						event.preventDefault();
						editorOpenerRef.current?.focus({ preventScroll: true });
					}}
				/>
			)}
			<AlertDialog open={confirmOpen} onOpenChange={(next) => !busy && setConfirmOpen(next)}>
				<AlertDialogHeader>
					<AlertDialogTitle>Restore default prompt shortcuts?</AlertDialogTitle>
				</AlertDialogHeader>
				<AlertDialogBody>
					<AlertDialogDescription>
						This immediately restores the built-in defaults ({defaultNames}) for all projects, replacing
						customizations to those names. Your other custom prompt shortcuts and unsaved Settings changes are not
						affected.
					</AlertDialogDescription>
					{error ? (
						<p role="alert" className="text-readable-status-red m-0">
							{error}
						</p>
					) : null}
				</AlertDialogBody>
				<AlertDialogFooter>
					<AlertDialogCancel asChild>
						<Button disabled={busy}>Cancel</Button>
					</AlertDialogCancel>
					<AlertDialogAction asChild>
						<Button
							variant="primary"
							disabled={busy}
							onClick={(event) => {
								event.preventDefault();
								void restoreDefaults();
							}}
						>
							{busy ? "Restoring…" : "Restore and save now"}
						</Button>
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialog>
		</section>
	);
}
