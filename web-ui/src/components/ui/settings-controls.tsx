// Reusable form controls for the settings dialog.
import * as RadixCheckbox from "@radix-ui/react-checkbox";
import * as RadixSwitch from "@radix-ui/react-switch";
import { Check } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { cn } from "@/components/ui/cn";

export function SettingsSwitch({
	checked,
	onCheckedChange,
	disabled,
	label,
	description,
	className,
}: {
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	disabled: boolean;
	label: React.ReactNode;
	description?: React.ReactNode;
	className?: string;
}): React.ReactElement {
	const id = useId();
	const labelId = `${id}-label`;
	const descriptionId = `${id}-description`;

	return (
		<div className={cn("flex min-w-0 items-center justify-between gap-4 border-b border-border py-3", className)}>
			<div className="min-w-0">
				<label
					id={labelId}
					htmlFor={id}
					className={cn("block text-[13.5px] leading-5 text-text-primary", !disabled && "cursor-pointer")}
				>
					{label}
				</label>
				{description != null ? (
					<p id={descriptionId} className="m-0 text-xs leading-[18px] text-text-secondary">
						{description}
					</p>
				) : null}
			</div>
			<RadixSwitch.Root
				id={id}
				aria-labelledby={labelId}
				aria-describedby={description != null ? descriptionId : undefined}
				checked={checked}
				disabled={disabled}
				onCheckedChange={onCheckedChange}
				className="relative h-[18px] w-8 shrink-0 cursor-pointer rounded-full bg-surface-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus disabled:cursor-default disabled:opacity-40 data-[state=checked]:bg-action-primary"
			>
				<RadixSwitch.Thumb className="block size-3.5 translate-x-0.5 rounded-full bg-text-secondary transition-transform data-[state=checked]:translate-x-4 data-[state=checked]:bg-accent-foreground" />
			</RadixSwitch.Root>
		</div>
	);
}

export function SettingsCheckbox({
	id,
	checked,
	onCheckedChange,
	disabled,
	className,
}: {
	id?: string;
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	disabled: boolean;
	className?: string;
}): React.ReactElement {
	return (
		<RadixCheckbox.Root
			id={id}
			checked={checked}
			disabled={disabled}
			onCheckedChange={(v) => onCheckedChange(v === true)}
			className={cn(
				"flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded border border-border bg-surface-2 data-[state=checked]:bg-accent data-[state=checked]:border-accent focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-border-focus disabled:cursor-default disabled:opacity-40",
				className,
			)}
		>
			<RadixCheckbox.Indicator>
				<Check size={12} className="text-accent-foreground" />
			</RadixCheckbox.Indicator>
		</RadixCheckbox.Root>
	);
}

export function NumericSettingsInput({
	id,
	label,
	description,
	value,
	onChange,
	disabled,
	min,
	max,
}: {
	id: string;
	label: string;
	description?: string;
	value: number;
	onChange: (v: number) => void;
	disabled: boolean;
	min: number;
	max: number;
}): React.ReactElement {
	const [draft, setDraft] = useState(String(value));
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (document.activeElement !== inputRef.current) {
			setDraft(String(value));
		}
	}, [value]);

	const commit = () => {
		const parsed = Number(draft);
		if (Number.isFinite(parsed) && parsed >= min && parsed <= max) {
			onChange(parsed);
			setDraft(String(parsed));
		} else {
			setDraft(String(value));
		}
	};

	return (
		<div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border py-3">
			<div className="min-w-0">
				<label htmlFor={id} className="block text-[13.5px] leading-5 text-text-primary">
					{label}
				</label>
				{description ? (
					<p id={`${id}-description`} className="m-0 text-xs leading-[18px] text-text-secondary">
						{description}
					</p>
				) : null}
			</div>
			<input
				ref={inputRef}
				id={id}
				aria-describedby={description ? `${id}-description` : undefined}
				type="text"
				inputMode="numeric"
				value={draft}
				onChange={(e) => setDraft(e.target.value)}
				onBlur={commit}
				onKeyDown={(e) => {
					if (e.key === "Enter") {
						commit();
						inputRef.current?.blur();
					}
				}}
				disabled={disabled}
				className="h-[30px] w-20 rounded-md border border-border-bright bg-surface-0 px-[9px] text-[13px] text-text-primary tabular-nums focus-visible:outline-2 focus-visible:outline-border-focus disabled:opacity-40"
			/>
		</div>
	);
}
