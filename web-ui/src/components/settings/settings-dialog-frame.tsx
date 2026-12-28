import { Settings } from "lucide-react";
import { type ComponentProps, type ReactNode, useRef, useState } from "react";
import { Dialog, DialogHeader } from "@/components/ui/dialog";

interface SettingsDialogFrameProps {
	title: "Settings" | "Prompt Shortcuts";
	onOpenChange: (open: boolean) => void;
	onCloseAutoFocus?: ComponentProps<typeof Dialog>["onCloseAutoFocus"];
	children: (onSavingChange: (saving: boolean) => void) => ReactNode;
}

/** Keep one focus scope and close button for the entire opening, including import failures and retries. */
export function SettingsDialogFrame({ title, onOpenChange, onCloseAutoFocus, children }: SettingsDialogFrameProps) {
	const opener = useRef<HTMLElement | null>(null);
	// The form reports its first save state on mount. Until then the frame can still be dismissed.
	const [saving, setSaving] = useState<boolean | null>(null);
	const settings = title === "Settings";
	return (
		<Dialog
			open
			onOpenChange={(next) => !saving && onOpenChange(next)}
			onOpenAutoFocus={() => {
				const active = document.activeElement;
				opener.current = active instanceof HTMLElement && active !== document.body ? active : null;
			}}
			onCloseAutoFocus={
				onCloseAutoFocus ??
				((event) => {
					event.preventDefault();
					if (opener.current?.isConnected && document.activeElement === document.body) {
						opener.current.focus({ preventScroll: true });
					}
				})
			}
			contentClassName={settings ? "overflow-hidden rounded-xl md:top-[48px] md:bottom-auto md:my-0" : undefined}
			contentStyle={
				settings
					? { width: "calc(100vw - 32px)", maxWidth: 1100, height: "min(820px, calc(100dvh - 48px))" }
					: { maxWidth: "47rem" }
			}
			contentAriaDescribedBy={!settings && saving !== null ? "prompt-shortcut-editor-description" : undefined}
		>
			<DialogHeader
				title={saving === null ? `Opening ${title}…` : title}
				icon={settings ? <Settings size={16} /> : undefined}
				variant={settings ? "divided" : "default"}
			/>
			{children(setSaving)}
		</Dialog>
	);
}
