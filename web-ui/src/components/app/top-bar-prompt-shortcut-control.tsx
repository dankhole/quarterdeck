import * as RadixPopover from "@radix-ui/react-popover";
import { Check, ChevronDown, ClipboardPaste, MessageSquare, Settings } from "lucide-react";
import { useRef } from "react";
import {
	topBarActionLabelClass,
	topBarSplitActionClass,
	topBarSplitMenuClass,
} from "@/components/app/top-bar-control-styles";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import type { PromptShortcut } from "@/runtime/types";

export function TopBarPromptShortcutControl({
	selectedTaskId,
	promptShortcuts,
	activePromptShortcut,
	onSelectPromptShortcutLabel,
	isPromptShortcutRunning,
	onRunPromptShortcut,
	onManagePromptShortcuts,
	overflowTrigger,
}: {
	selectedTaskId?: string | null;
	promptShortcuts?: PromptShortcut[];
	activePromptShortcut?: PromptShortcut | null;
	onSelectPromptShortcutLabel?: (label: string) => void;
	isPromptShortcutRunning?: boolean;
	onRunPromptShortcut?: (taskId: string, shortcutLabel: string) => void;
	onManagePromptShortcuts?: () => void;
	overflowTrigger?: React.RefObject<HTMLButtonElement | null>;
}): React.ReactElement | null {
	const promptShortcutItems = promptShortcuts ?? [];
	const trigger = useRef<HTMLButtonElement>(null);

	if (!selectedTaskId || !activePromptShortcut || !onRunPromptShortcut) {
		return null;
	}

	return (
		<div className="flex shrink-0">
			<Button
				variant="ghost"
				size="sm"
				icon={isPromptShortcutRunning ? <Spinner size={12} /> : <ClipboardPaste size={14} />}
				disabled={isPromptShortcutRunning}
				aria-label={`Paste prompt shortcut: ${activePromptShortcut.label}`}
				title={`Paste “${activePromptShortcut.label}” into the agent terminal. Review or edit the draft, then press Enter to send.`}
				onMouseDown={(event) => {
					if (event.button === 0) event.preventDefault();
				}}
				onKeyDown={(event) => {
					// Do not focus the terminal while Enter is still held and can repeat there.
					if (event.key === "Enter") event.preventDefault();
				}}
				onKeyUp={(event) => {
					if (event.key === "Enter" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
						event.currentTarget.click();
					}
				}}
				onClick={(event) => {
					if (event.detail <= 1) onRunPromptShortcut(selectedTaskId, activePromptShortcut.label);
				}}
				className={cn(topBarSplitActionClass, "max-w-48")}
			>
				<span className={topBarActionLabelClass}>{activePromptShortcut.label}</span>
			</Button>
			<RadixPopover.Root>
				<RadixPopover.Trigger asChild>
					<Button
						size="sm"
						variant="ghost"
						icon={<ChevronDown size={14} />}
						ref={trigger}
						aria-label="Select prompt shortcut"
						disabled={isPromptShortcutRunning}
						title="Select prompt shortcut"
						className={topBarSplitMenuClass}
					/>
				</RadixPopover.Trigger>
				<RadixPopover.Portal>
					<RadixPopover.Content
						className="z-50 rounded-lg border border-border bg-surface-2 p-1 shadow-xl"
						style={{ animation: "kb-tooltip-show 100ms ease" }}
						sideOffset={5}
						align="end"
					>
						<div className="min-w-[180px]">
							{promptShortcutItems.map((shortcut, shortcutIndex) => {
								const isActive = shortcut.label === activePromptShortcut.label;
								return (
									<button
										type="button"
										key={`${shortcut.label}:${shortcutIndex}`}
										className={cn(
											"flex w-full items-center gap-2 px-2.5 py-1.5 text-[13px] text-text-primary rounded-md hover:bg-surface-3 text-left",
											isActive && "bg-surface-3",
										)}
										onClick={() => onSelectPromptShortcutLabel?.(shortcut.label)}
									>
										<MessageSquare size={14} />
										<span className="flex-1">{shortcut.label}</span>
										{isActive ? <Check size={14} className="text-text-secondary" /> : null}
									</button>
								);
							})}
							{onManagePromptShortcuts ? (
								<>
									<div className="h-px bg-border my-1" />
									<button
										type="button"
										className="flex w-full items-center gap-2 px-2.5 py-1.5 text-[13px] text-text-primary rounded-md hover:bg-surface-3 text-left"
										onClick={() => {
											// The popover item disappears. Give the editor a stable focus return target.
											(overflowTrigger ?? trigger).current?.focus({ preventScroll: true });
											onManagePromptShortcuts();
										}}
									>
										<Settings size={14} />
										<span>Manage shortcuts...</span>
									</button>
								</>
							) : null}
						</div>
					</RadixPopover.Content>
				</RadixPopover.Portal>
			</RadixPopover.Root>
		</div>
	);
}
