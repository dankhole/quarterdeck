import * as RadixPopover from "@radix-ui/react-popover";
import { getProjectShortcutLabelError } from "@runtime-shortcuts";
import { Check, ChevronDown, Play, Plus } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import {
	topBarActionLabelClass,
	topBarOutlineActionClass,
	topBarSplitActionClass,
	topBarSplitMenuClass,
} from "@/components/app/top-bar-control-styles";
import { preventRepeatedActivation } from "@/components/shared/command-activation";
import {
	getRuntimeShortcutIconComponent,
	getRuntimeShortcutPickerOption,
	RUNTIME_SHORTCUT_ICON_OPTIONS,
	type RuntimeShortcutPickerIconId,
} from "@/components/shared/runtime-shortcut-icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import {
	findProjectShortcutsByLabel,
	PROJECT_SHORTCUT_LABEL_GUIDANCE,
	type ProjectShortcutSelection,
	type ProjectShortcutTarget,
	resolveProjectShortcutSelection,
} from "@/hooks/settings/shortcut-actions";
import type { RuntimeProjectShortcut } from "@/runtime/types";

interface TopBarProjectShortcutControlProps {
	shortcuts?: RuntimeProjectShortcut[];
	selection?: ProjectShortcutSelection;
	inOverflow?: boolean;
	onSelectShortcut?: (id: string) => void;
	runningShortcutLabel?: string | null;
	onRunShortcut?: (target: ProjectShortcutTarget) => void;
	onCreateFirstShortcut?: (shortcut: RuntimeProjectShortcut) => Promise<{ ok: boolean; message?: string }>;
	onOpenSettings?: (section?: "shortcuts") => void;
}

function FirstShortcutIconPicker({
	value,
	onSelect,
}: {
	value: RuntimeShortcutPickerIconId;
	onSelect: (icon: RuntimeShortcutPickerIconId) => void;
}): React.ReactElement {
	const [open, setOpen] = useState(false);
	const selectedOption = getRuntimeShortcutPickerOption(value);
	const SelectedIconComponent = getRuntimeShortcutIconComponent(value);

	return (
		<RadixPopover.Root open={open} onOpenChange={setOpen}>
			<RadixPopover.Trigger asChild>
				<button
					type="button"
					aria-label={`Shortcut icon: ${selectedOption.label}`}
					className="inline-flex items-center gap-1 h-8 px-2 rounded-md border border-border bg-surface-2 text-text-primary hover:bg-surface-3"
				>
					<SelectedIconComponent size={14} />
					<ChevronDown size={12} />
				</button>
			</RadixPopover.Trigger>
			<RadixPopover.Portal>
				<RadixPopover.Content
					side="bottom"
					align="start"
					sideOffset={4}
					className="z-50 rounded-md border border-border bg-surface-2 p-1 shadow-lg"
					style={{ animation: "kb-tooltip-show 100ms ease" }}
				>
					<div className="flex gap-0.5">
						{RUNTIME_SHORTCUT_ICON_OPTIONS.map((option) => {
							const IconComponent = getRuntimeShortcutIconComponent(option.value);
							return (
								<button
									key={option.value}
									type="button"
									aria-label={option.label}
									className={cn(
										"p-1.5 rounded hover:bg-surface-3",
										selectedOption.value === option.value && "bg-surface-3",
									)}
									onClick={() => {
										onSelect(option.value);
										setOpen(false);
									}}
								>
									<IconComponent size={14} />
								</button>
							);
						})}
					</div>
				</RadixPopover.Content>
			</RadixPopover.Portal>
		</RadixPopover.Root>
	);
}

function FirstShortcutDialog({
	open,
	onOpenChange,
	onCreateFirstShortcut,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onCreateFirstShortcut?: (shortcut: RuntimeProjectShortcut) => Promise<{ ok: boolean; message?: string }>;
}): React.ReactElement {
	const [isSaving, setIsSaving] = useState(false);
	const [createShortcutError, setCreateShortcutError] = useState<string | null>(null);
	const [newShortcutIcon, setNewShortcutIcon] = useState<RuntimeShortcutPickerIconId>("play");
	const [newShortcutLabel, setNewShortcutLabel] = useState("Run");
	const [newShortcutCommand, setNewShortcutCommand] = useState("");
	const labelHelpId = useId();
	const labelError = getProjectShortcutLabelError(newShortcutLabel, []);
	const canSaveNewShortcut = !labelError && newShortcutCommand.trim().length > 0;

	return (
		<Dialog
			open={open}
			contentAriaDescribedBy={undefined}
			onOpenChange={(nextOpen) => {
				if (isSaving) {
					return;
				}
				if (nextOpen) {
					setCreateShortcutError(null);
					setNewShortcutIcon("play");
					setNewShortcutLabel("Run");
					setNewShortcutCommand("");
				}
				onOpenChange(nextOpen);
			}}
		>
			<DialogHeader title="Set up your first script shortcut" icon={<Play size={16} />} />
			<DialogBody>
				<p className="text-text-secondary text-[13px] mt-0 mb-2">
					Script shortcuts run a command in the bottom terminal so you can quickly run and test your project.
				</p>
				<p className="text-text-secondary text-[13px] mt-0 mb-3">
					You can always open Settings to add and manage more shortcuts later.
				</p>
				<div className="grid gap-2" style={{ gridTemplateColumns: "max-content 1fr 2fr" }}>
					<FirstShortcutIconPicker value={newShortcutIcon} onSelect={setNewShortcutIcon} />
					<input
						name="first-shortcut-label"
						value={newShortcutLabel}
						onChange={(event) => setNewShortcutLabel(event.target.value)}
						placeholder="Label"
						aria-label="Button label"
						aria-describedby={labelHelpId}
						aria-invalid={Boolean(labelError)}
						disabled={isSaving}
						className="h-8 w-full rounded-md border border-border bg-surface-2 px-2 text-xs text-text-primary placeholder:text-text-secondary focus:border-border-focus focus:outline-none disabled:opacity-60"
					/>
					<input
						name="first-shortcut-command"
						value={newShortcutCommand}
						onChange={(event) => setNewShortcutCommand(event.target.value)}
						placeholder="npm run dev"
						aria-label="Shell command"
						disabled={isSaving}
						className="h-8 w-full rounded-md border border-border bg-surface-2 px-2 text-xs text-text-primary placeholder:text-text-secondary focus:border-border-focus focus:outline-none disabled:opacity-60"
					/>
				</div>
				<p
					id={labelHelpId}
					className={cn("mt-2 mb-0 text-xs", labelError ? "text-readable-status-red" : "kb-meta-text")}
				>
					{labelError ?? PROJECT_SHORTCUT_LABEL_GUIDANCE}
				</p>
				{createShortcutError ? (
					<p className="text-readable-status-red text-[13px] mt-3 mb-0">{createShortcutError}</p>
				) : null}
			</DialogBody>
			<DialogFooter>
				<Button
					onClick={() => {
						if (!isSaving) {
							onOpenChange(false);
							setCreateShortcutError(null);
						}
					}}
					disabled={isSaving}
				>
					Cancel
				</Button>
				<Button
					variant="primary"
					onClick={() => {
						if (!onCreateFirstShortcut || !canSaveNewShortcut || isSaving) {
							return;
						}
						void (async () => {
							setCreateShortcutError(null);
							setIsSaving(true);
							const result = await onCreateFirstShortcut({
								label: newShortcutLabel.trim(),
								command: newShortcutCommand.trim(),
								icon: newShortcutIcon,
							});
							setIsSaving(false);
							if (!result.ok) {
								setCreateShortcutError(result.message ?? "Could not save shortcut.");
								return;
							}
							onOpenChange(false);
						})();
					}}
					disabled={!canSaveNewShortcut || isSaving}
				>
					{isSaving ? (
						<>
							<Spinner size={12} />
							Saving...
						</>
					) : (
						"Save"
					)}
				</Button>
			</DialogFooter>
		</Dialog>
	);
}

const shortcutOptionClass =
	"flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] text-text-primary hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus disabled:opacity-50";

function fitsToolbar(label: HTMLElement | null, wrapper: HTMLElement | null): boolean {
	if (!label || !wrapper) return true;
	if (label.scrollWidth > label.clientWidth) return false;
	const bar = wrapper.parentElement;
	if (!bar?.classList.contains("kb-top-bar") || !bar.clientWidth) return true;
	const style = getComputedStyle(bar);
	const pixels = (value: string) => Number.parseFloat(value) || 0;
	let available = bar.clientWidth - pixels(style.paddingLeft) - pixels(style.paddingRight);
	available -= (bar.children.length - 1) * pixels(style.columnGap);
	for (const sibling of bar.children) {
		if (sibling === wrapper) continue;
		available -= sibling.getBoundingClientRect().width;
		// Leave a readable portion of the task title even if flex has already squeezed it.
		const title =
			sibling === bar.firstElementChild
				? sibling.querySelector<HTMLElement>(":scope > [data-window-no-drag]")
				: null;
		if (title) available += title.getBoundingClientRect().width - Math.min(title.scrollWidth, 128);
	}
	// The label button has its natural width in either mode; the arrow needs a separate small target.
	return (label.parentElement?.getBoundingClientRect().width ?? 0) + 28 <= available;
}

export function TopBarProjectShortcutControl({
	shortcuts = [],
	selection = { kind: "natural" },
	inOverflow = false,
	onSelectShortcut,
	runningShortcutLabel,
	onRunShortcut,
	onCreateFirstShortcut,
	onOpenSettings,
}: TopBarProjectShortcutControlProps): React.ReactElement | null {
	const [isCreateShortcutDialogOpen, setIsCreateShortcutDialogOpen] = useState(false);
	const [pickerMode, setPickerMode] = useState<"select" | "run" | null>(null);
	const [clipped, setClipped] = useState(false);
	const pickerHeadingRef = useRef<HTMLHeadingElement>(null);
	const labelRef = useRef<HTMLSpanElement>(null);
	const wrapperRef = useRef<HTMLDivElement>(null);
	const { selected, hint } = resolveProjectShortcutSelection(shortcuts, selection);
	const primary =
		selected?.id && findProjectShortcutsByLabel(shortcuts, selected.label).length === 1 ? selected : undefined;
	const SelectedIcon = getRuntimeShortcutIconComponent(primary?.icon);
	const pickerOnly = !primary || clipped || inOverflow;
	const runPicker = pickerMode === "run";
	const isRunning = Boolean(runningShortcutLabel);
	const changePickerOpen = (open: boolean) => {
		if (!open) setPickerMode(null);
		else if (!isRunning) setPickerMode(pickerOnly ? "run" : "select");
	};

	useLayoutEffect(() => {
		const label = labelRef.current;
		const wrapper = wrapperRef.current;
		const measure = () => setClipped(!fitsToolbar(label, wrapper));
		measure();
		if (!label || !wrapper || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(label);
		const bar = wrapper.parentElement;
		if (bar?.classList.contains("kb-top-bar")) {
			observer.observe(bar);
			for (const sibling of bar.children) if (sibling !== wrapper) observer.observe(sibling);
		}
		return () => observer.disconnect();
	}, [primary?.label, inOverflow]);

	if (!onRunShortcut) return null;

	return (
		<>
			{shortcuts.length > 0 ? (
				<RadixPopover.Root open={pickerMode !== null} onOpenChange={changePickerOpen}>
					<div ref={wrapperRef} className="relative flex shrink-0">
						{primary && !inOverflow ? (
							<Button
								variant="ghost"
								size="sm"
								icon={isRunning ? <Spinner size={12} /> : <SelectedIcon size={14} />}
								disabled={isRunning || pickerOnly}
								onKeyDown={preventRepeatedActivation}
								onClick={() => {
									// A click can arrive after layout changes but before ResizeObserver delivers.
									if (!fitsToolbar(labelRef.current, wrapperRef.current)) {
										setClipped(true);
										setPickerMode("run");
									} else if (primary.id) {
										onRunShortcut({ id: primary.id });
									}
								}}
								aria-label={primary.label}
								aria-hidden={pickerOnly || undefined}
								title={primary.label}
								className={cn(
									topBarSplitActionClass,
									"w-max max-w-none @max-[640px]/top-bar:w-7",
									// An off-flow probe keeps its natural width without reserving space in compact mode.
									pickerOnly && "invisible absolute right-0 top-0",
								)}
							>
								<span ref={labelRef} className={topBarActionLabelClass}>
									<bdi>{primary.label}</bdi>
								</span>
							</Button>
						) : null}
						<RadixPopover.Trigger asChild>
							<Button
								size="sm"
								variant="ghost"
								iconRight={isRunning && pickerOnly ? <Spinner size={12} /> : <ChevronDown size={14} />}
								aria-label={pickerOnly ? "Run a command" : "Select shortcut"}
								aria-disabled={isRunning || undefined}
								onKeyDown={preventRepeatedActivation}
								title={pickerOnly ? "Choose a command to run" : "Select shortcut"}
								className={cn(
									"aria-disabled:cursor-default aria-disabled:opacity-40",
									pickerOnly
										? cn(topBarOutlineActionClass, "@max-[640px]/top-bar:w-auto @max-[640px]/top-bar:px-1.5")
										: topBarSplitMenuClass,
								)}
							>
								{pickerOnly ? "Run" : null}
							</Button>
						</RadixPopover.Trigger>
					</div>
					<RadixPopover.Portal>
						<RadixPopover.Content
							aria-label={runPicker ? "Run a command" : "Select shortcut"}
							onKeyDownCapture={preventRepeatedActivation}
							onOpenAutoFocus={(event) => {
								event.preventDefault();
								pickerHeadingRef.current?.focus();
							}}
							className="z-50 w-max min-w-44 max-h-(--radix-popover-content-available-height) max-w-[min(24rem,var(--radix-popover-content-available-width))] overflow-y-auto rounded-lg border border-border bg-surface-2 p-1 shadow-xl"
							style={{ animation: "kb-tooltip-show 100ms ease" }}
							sideOffset={5}
							align="end"
						>
							<h3
								ref={pickerHeadingRef}
								tabIndex={-1}
								className="m-0 px-2.5 py-1 text-xs kb-meta-text focus:outline-none"
							>
								{runPicker ? "Choose a command to run" : "Choose the default command. Nothing will run yet."}
							</h3>
							{shortcuts.map((shortcut, index) => {
								const duplicate = findProjectShortcutsByLabel(shortcuts, shortcut.label).length > 1;
								const showPreview = runPicker || duplicate || pickerOnly;
								const ShortcutIcon = getRuntimeShortcutIconComponent(shortcut.icon);
								const active = shortcut === selected;
								const kind = shortcut.kind === "test" ? "Test" : "Run";
								return (
									<button
										type="button"
										key={shortcut.id ?? `${shortcut.label}:${index}`}
										className={cn(shortcutOptionClass, active && "bg-surface-3")}
										disabled={!shortcut.id}
										aria-current={active || undefined}
										onClick={() => {
											if (!shortcut.id) return;
											changePickerOpen(false);
											if (runPicker) onRunShortcut({ id: shortcut.id });
											else onSelectShortcut?.(shortcut.id);
										}}
									>
										<ShortcutIcon size={14} className="shrink-0" />
										<span className="min-w-0 flex-1 wrap-anywhere">
											<bdi>{shortcut.label}</bdi>
											{showPreview ? (
												<code dir="ltr" className="block whitespace-pre-wrap text-xs kb-meta-text">
													{shortcut.command}
												</code>
											) : null}
										</span>
										{active ? <Check size={14} className="shrink-0 text-text-secondary" /> : null}
										{shortcut === hint ? (
											<span className="shrink-0 text-xs kb-meta-text">Previous label</span>
										) : showPreview ? (
											<span className="shrink-0 text-xs kb-meta-text">{kind}</span>
										) : null}
									</button>
								);
							})}
							<div className="my-1 h-px bg-border" />
							{(pickerOnly || runPicker) && onSelectShortcut ? (
								<button
									type="button"
									className={shortcutOptionClass}
									onClick={() => setPickerMode(runPicker ? "select" : "run")}
								>
									{runPicker ? <Check size={14} /> : <Play size={14} />}
									{runPicker ? "Set default command" : "Run once instead"}
								</button>
							) : null}
							<RadixPopover.Close asChild>
								<button
									type="button"
									className={shortcutOptionClass}
									onClick={() => onOpenSettings?.("shortcuts")}
								>
									<Plus size={14} />
									<span>Add shortcut</span>
								</button>
							</RadixPopover.Close>
						</RadixPopover.Content>
					</RadixPopover.Portal>
				</RadixPopover.Root>
			) : onCreateFirstShortcut ? (
				<Button
					variant="ghost"
					size="sm"
					icon={<Play size={14} />}
					onClick={() => setIsCreateShortcutDialogOpen(true)}
					className={topBarOutlineActionClass}
					aria-label="Run"
					title="Set up a script shortcut"
				>
					<span className={topBarActionLabelClass}>Run</span>
				</Button>
			) : null}
			{onCreateFirstShortcut ? (
				<FirstShortcutDialog
					open={isCreateShortcutDialogOpen}
					onOpenChange={setIsCreateShortcutDialogOpen}
					onCreateFirstShortcut={onCreateFirstShortcut}
				/>
			) : null}
		</>
	);
}
