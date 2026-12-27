// Settings section: project-scoped shell command shortcuts.
import * as RadixPopover from "@radix-ui/react-popover";
import { runtimeProjectShortcutKindSchema, runtimeProjectShortcutPreviewSchema } from "@runtime-contract";
import { getProjectShortcutLabelError } from "@runtime-shortcuts";
import { ArrowDown, ArrowUp, ChevronDown, Plus, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import {
	getRuntimeShortcutIconComponent,
	getRuntimeShortcutPickerOption,
	RUNTIME_SHORTCUT_ICON_OPTIONS,
	type RuntimeShortcutPickerIconId,
} from "@/components/shared/runtime-shortcut-icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { FloatingInput, FloatingSelect } from "@/components/ui/floating-field";
import { getNextShortcutLabel, PROJECT_SHORTCUT_LABEL_GUIDANCE } from "@/hooks/settings/shortcut-actions";
import type { RuntimeProjectShortcut } from "@/runtime/types";
import type { SettingsSectionProps } from "./settings-section-props";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ShortcutIconComponent({ icon, size = 14 }: { icon: string | undefined; size?: number }): React.ReactElement {
	const Component = getRuntimeShortcutIconComponent(icon);
	return <Component size={size} />;
}

// ---------------------------------------------------------------------------
// Icon picker
// ---------------------------------------------------------------------------

function ShortcutIconPicker({
	value,
	onSelect,
	disabled,
}: {
	value: string | undefined;
	onSelect: (icon: RuntimeShortcutPickerIconId) => void;
	disabled: boolean;
}): React.ReactElement {
	const [open, setOpen] = useState(false);
	const selectedOption = getRuntimeShortcutPickerOption(value);

	return (
		<RadixPopover.Root open={open} onOpenChange={setOpen}>
			<div className="kb-floating-field kb-floating-picker w-20">
				<span className="kb-floating-label">Icon</span>
				<RadixPopover.Trigger asChild>
					<button
						type="button"
						aria-label={`Shortcut icon: ${selectedOption.label}`}
						disabled={disabled}
						className="inline-flex items-center justify-between gap-1 rounded-md border border-border bg-surface-2 text-text-primary hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus disabled:opacity-40"
					>
						<ShortcutIconComponent icon={value} size={14} />
						<ChevronDown size={12} />
					</button>
				</RadixPopover.Trigger>
			</div>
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

const classicControlClass =
	"mt-1 h-9 w-full rounded-md border border-border bg-field px-2 text-sm font-ui text-text-primary kb-meta-placeholder focus:border-border-focus focus:outline-none disabled:opacity-40";
const labelClass = "min-w-0 text-sm font-ui leading-5 text-text-primary";
const defaultPreviewPort = 3000;

function ShortcutPreviewFields({
	preview,
	disabled,
	onChange,
}: {
	preview: RuntimeProjectShortcut["preview"];
	disabled: boolean;
	onChange: (preview: RuntimeProjectShortcut["preview"]) => void;
}): React.ReactElement {
	return (
		<div className="space-y-3">
			<label className="flex items-center gap-2 text-sm text-text-primary">
				<input
					type="checkbox"
					checked={preview !== undefined}
					disabled={disabled}
					onChange={(event) => onChange(event.target.checked ? { port: defaultPreviewPort } : undefined)}
				/>
				Enable local preview for task runs
			</label>
			{preview ? (
				<div className="space-y-3 border-l border-border pl-3">
					<div className="flex flex-wrap items-end gap-3">
						<FloatingSelect
							label="Port assignment"
							wrapperClassName="min-w-0 w-full sm:w-44"
							value={preview.taskPort ? "allocate" : "fixed"}
							disabled={disabled}
							onChange={(event) => {
								const taskPort = event.target.value === "allocate";
								const portIsValid = runtimeProjectShortcutPreviewSchema.shape.port.safeParse(
									preview.port,
								).success;
								onChange({
									...preview,
									port: taskPort && !portIsValid ? defaultPreviewPort : preview.port,
									taskPort: taskPort || undefined,
								});
							}}
						>
							<option value="fixed">Fixed port</option>
							<option value="allocate">Allocate a port</option>
						</FloatingSelect>
						{!preview.taskPort ? (
							<FloatingInput
								label="Port"
								wrapperClassName="w-28"
								classic={{ wrapperClassName: cn(labelClass, "w-24"), className: classicControlClass }}
								type="number"
								min={1}
								max={65535}
								value={Number.isNaN(preview.port) ? "" : preview.port}
								disabled={disabled}
								onChange={(event) => onChange({ ...preview, port: event.target.valueAsNumber })}
							/>
						) : null}
						<FloatingInput
							label="Path (optional)"
							wrapperClassName="flex-1 basis-36"
							classic={{
								wrapperClassName: cn(labelClass, "flex-1 basis-32"),
								className: cn(classicControlClass, "font-mono"),
							}}
							value={preview.path ?? ""}
							placeholder="/"
							disabled={disabled}
							className="font-mono"
							onChange={(event) => onChange({ ...preview, path: event.target.value || undefined })}
						/>
					</div>
					<details className="max-w-prose text-sm leading-5 text-text-secondary [overflow-wrap:anywhere]">
						<summary className="cursor-pointer font-ui text-text-primary">What your app must implement</summary>
						<p className="mt-2 mb-0">
							Listen on <code>127.0.0.1</code> at <code>QUARTERDECK_PREVIEW_PORT</code>. On that server, handle{" "}
							<code>GET /.well-known/quarterdeck-preview?nonce=…</code>.
						</p>
						<p className="mt-2 mb-0">
							Return HTTP 200 with the lowercase hex HMAC-SHA256 of the <code>nonce</code> query value, using{" "}
							<code>QUARTERDECK_PREVIEW_TOKEN</code> as the string key. Do not send the key, redirect, or add a
							newline. Quarterdeck only offers the preview link after verifying this response.
						</p>
					</details>
				</div>
			) : null}
		</div>
	);
}

export function ShortcutsSection({ fields, setField, disabled }: SettingsSectionProps): React.ReactElement {
	const { shortcuts } = fields;
	const hintId = useId();
	const allLabels = shortcuts.map(({ label }) => label);
	const [pendingFocusId, setPendingFocusId] = useState<string | null>(null);
	const rowRefs = useRef(new Map<string, HTMLDivElement>());

	useEffect(() => {
		if (!pendingFocusId) return;
		const frame = window.requestAnimationFrame(() => {
			const target = rowRefs.current.get(pendingFocusId);
			if (!target) return;
			target.scrollIntoView({ block: "nearest", behavior: "smooth" });
			target.querySelector("input")?.focus();
			setPendingFocusId(null);
		});
		return () => window.cancelAnimationFrame(frame);
	}, [pendingFocusId, shortcuts]);

	const updateShortcut = (index: number, patch: Partial<RuntimeProjectShortcut>) => {
		setField(
			"shortcuts",
			shortcuts.map((item, i) => (i === index ? { ...item, ...patch } : item)),
		);
	};
	const moveShortcut = (index: number, offset: number) => {
		const nextIndex = index + offset;
		const current = shortcuts[index];
		const neighbor = shortcuts[nextIndex];
		if (!current || !neighbor) return;
		const reordered = [...shortcuts];
		reordered[index] = neighbor;
		reordered[nextIndex] = current;
		setField("shortcuts", reordered);
	};

	return (
		<section aria-labelledby="settings-command-shortcuts-heading" className="space-y-4">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<h3 id="settings-command-shortcuts-heading" className="kb-meta-text text-[13px] font-ui m-0">
					Shell command shortcuts
				</h3>
				<Button
					variant="ghost"
					size="sm"
					icon={<Plus size={14} />}
					onClick={() => {
						const id = crypto.randomUUID();
						setPendingFocusId(id);
						setField("shortcuts", [
							...shortcuts,
							{ id, label: getNextShortcutLabel("Run", allLabels), command: "", icon: "play", kind: "run" },
						]);
					}}
					disabled={disabled}
				>
					Add command
				</Button>
			</div>
			<p className="m-0 max-w-prose text-sm leading-6 text-text-secondary">
				Run these commands from the project's top bar. They are separate from global prompt shortcuts and do not run
				when a worktree is created. Command changes take effect after Save changes.
			</p>
			{shortcuts.length > 0 ? (
				<p id={hintId} className="m-0 text-xs kb-meta-text">
					{PROJECT_SHORTCUT_LABEL_GUIDANCE}
				</p>
			) : null}

			{shortcuts.map((shortcut, index) => {
				const rowKey = shortcut.id ?? `index:${index}`;
				const name = shortcut.label.trim() || `shortcut ${index + 1}`;
				const labelError = getProjectShortcutLabelError(
					shortcut.label,
					allLabels.filter((_, i) => i !== index),
				);
				const labelErrorId = `${hintId}-error-${index}`;
				const commandProps = {
					name: `project-shortcut-command-${index}`,
					disabled,
					value: shortcut.command,
					onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
						updateShortcut(index, { command: event.target.value }),
					placeholder: "e.g. npm run dev",
				};
				return (
					<div
						key={rowKey}
						role="group"
						aria-label={`Command shortcut ${index + 1}`}
						ref={(node) => {
							if (node) rowRefs.current.set(rowKey, node);
							else rowRefs.current.delete(rowKey);
						}}
						className="min-w-0 space-y-3 border-t border-border pt-4"
					>
						<div className="flex flex-wrap items-end gap-2">
							<ShortcutIconPicker
								value={shortcut.icon}
								disabled={disabled}
								onSelect={(icon) => updateShortcut(index, { icon })}
							/>
							<FloatingInput
								label="Button label"
								wrapperClassName="flex-1 basis-36"
								classic={{
									wrapperClassName: cn(labelClass, "flex-1 basis-36"),
									className: classicControlClass,
								}}
								name={`project-shortcut-label-${index}`}
								disabled={disabled}
								value={shortcut.label}
								aria-invalid={Boolean(labelError)}
								aria-describedby={labelError ? `${hintId} ${labelErrorId}` : hintId}
								onChange={(event) => updateShortcut(index, { label: event.target.value })}
							/>
							<FloatingSelect
								label="Kind"
								wrapperClassName="min-w-0 w-24"
								value={shortcut.kind ?? "run"}
								disabled={disabled}
								onChange={(event) => {
									const kind = runtimeProjectShortcutKindSchema.parse(event.target.value);
									updateShortcut(index, { kind });
								}}
							>
								<option value="run">Run</option>
								<option value="test">Test</option>
							</FloatingSelect>
							<div className="ml-auto flex h-(--qd-field-height) items-center gap-1">
								{shortcuts.length > 1 ? (
									<>
										<Button
											variant="ghost"
											size="sm"
											icon={<ArrowUp size={14} />}
											aria-label={`Move ${name} up`}
											disabled={disabled || index === 0}
											onClick={() => moveShortcut(index, -1)}
										/>
										<Button
											variant="ghost"
											size="sm"
											icon={<ArrowDown size={14} />}
											aria-label={`Move ${name} down`}
											disabled={disabled || index === shortcuts.length - 1}
											onClick={() => moveShortcut(index, 1)}
										/>
									</>
								) : null}
								<Button
									variant="ghost"
									size="sm"
									icon={<X size={14} />}
									aria-label={`Remove ${name}`}
									disabled={disabled}
									onClick={() =>
										setField(
											"shortcuts",
											shortcuts.filter((_, i) => i !== index),
										)
									}
								/>
							</div>
						</div>
						{labelError ? (
							<p id={labelErrorId} className="m-0 text-xs text-readable-status-red">
								{labelError}
							</p>
						) : null}
						<FloatingInput
							classic={{
								wrapperClassName: cn(labelClass, "block"),
								className: cn(classicControlClass, "kb-search-code font-mono"),
							}}
							{...commandProps}
							label="Shell command"
							wrapperClassName="mt-5"
							className="kb-search-code font-mono"
						/>
						<ShortcutPreviewFields
							preview={shortcut.preview}
							disabled={disabled}
							onChange={(preview) => updateShortcut(index, { preview })}
						/>
					</div>
				);
			})}
			{shortcuts.length === 0 ? (
				<p className="m-0 text-sm leading-6 text-text-secondary">No shell command shortcuts configured.</p>
			) : null}
		</section>
	);
}
