// Reusable form controls for the settings dialog.
import * as RadixCheckbox from "@radix-ui/react-checkbox";
import * as RadixSwitch from "@radix-ui/react-switch";
import { Check } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { cn } from "@/components/ui/cn";

interface SettingsControlProps {
	id: string;
	disabled: boolean;
	"aria-labelledby": string;
	"aria-describedby"?: string;
}

/** Preferences have one visible name beside the control; standalone forms use floating fields. */
export function SettingsControlRow({
	id,
	disabled,
	label,
	description,
	descriptionId = `${id}-description`,
	className,
	children,
}: {
	id: string;
	disabled: boolean;
	label: React.ReactNode;
	description?: React.ReactNode;
	descriptionId?: string;
	className?: string;
	children: (props: SettingsControlProps) => React.ReactElement;
}): React.ReactElement {
	const labelId = `${id}-label`;

	return (
		<div
			className={cn(
				"settings-control-row flex min-w-0 items-center justify-between gap-x-4 gap-y-2 border-b border-border py-2",
				className,
			)}
		>
			<div className="min-w-0 flex-[1_1_14rem]">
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
			{children({
				id,
				disabled,
				"aria-labelledby": labelId,
				"aria-describedby": description != null ? descriptionId : undefined,
			})}
		</div>
	);
}

export function SettingsSwitch({
	checked,
	onCheckedChange,
	...row
}: {
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	disabled: boolean;
	label: React.ReactNode;
	description?: React.ReactNode;
	className?: string;
}): React.ReactElement {
	const id = useId();
	return (
		<SettingsControlRow id={id} {...row}>
			{(control) => (
				<RadixSwitch.Root
					{...control}
					checked={checked}
					onCheckedChange={onCheckedChange}
					className="relative h-[18px] w-8 shrink-0 cursor-pointer rounded-full bg-surface-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus disabled:cursor-default disabled:opacity-40 data-[state=checked]:bg-action-primary"
				>
					<RadixSwitch.Thumb className="block size-3.5 translate-x-0.5 rounded-full bg-text-secondary transition-transform data-[state=checked]:translate-x-4 data-[state=checked]:bg-accent-foreground" />
				</RadixSwitch.Root>
			)}
		</SettingsControlRow>
	);
}

const valueClass =
	"settings-value h-8 max-w-full rounded-md border border-border-bright bg-surface-2 px-2 text-[13px] text-text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-border-focus disabled:cursor-default disabled:text-readable-gray pointer-coarse:min-h-11";

export function SettingsSelect({
	id,
	label,
	description,
	descriptionId = `${id}-help`,
	disabled,
	...select
}: {
	id: string;
	label: string;
	description: string;
	descriptionId?: string;
	disabled: boolean;
} & Pick<React.ComponentPropsWithoutRef<"select">, "name" | "value" | "onChange" | "children">): React.ReactElement {
	return (
		<SettingsControlRow
			id={id}
			label={label}
			description={description}
			descriptionId={descriptionId}
			disabled={disabled}
			className="flex-wrap"
		>
			{(control) => <select {...control} {...select} className={cn(valueClass, "min-w-[min(100%,11rem)]")} />}
		</SettingsControlRow>
	);
}

export function SettingsCheckbox({
	id,
	checked,
	onCheckedChange,
	disabled,
	className,
	...aria
}: {
	id?: string;
	"aria-labelledby"?: string;
	"aria-describedby"?: string;
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	disabled: boolean;
	className?: string;
}): React.ReactElement {
	return (
		<RadixCheckbox.Root
			{...aria}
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
		<SettingsControlRow id={id} label={label} description={description} disabled={disabled}>
			{(control) => (
				<input
					{...control}
					ref={inputRef}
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
					className={cn(valueClass, "w-20 shrink-0 tabular-nums")}
				/>
			)}
		</SettingsControlRow>
	);
}
