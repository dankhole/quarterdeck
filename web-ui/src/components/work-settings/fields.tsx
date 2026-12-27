import { ChevronRight } from "lucide-react";
import { type ComponentProps, type ReactNode, useId, useState } from "react";
import type { SettingsProject } from "@/components/settings/settings-navigation";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { FloatingInput, FloatingSelect, FloatingTextarea } from "@/components/ui/floating-field";

export const fieldGrid = "grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,20rem),1fr))] items-start gap-3";
export const rowActions = "flex flex-wrap items-center gap-2";
export const helpText = "text-[13px] leading-5 text-readable-gray wrap-anywhere";

export function WorkError({ children }: { children: ReactNode }) {
	return (
		<p role="alert" className="text-[13px] leading-5 text-readable-status-red wrap-anywhere">
			{children}
		</p>
	);
}

interface TextProps extends Pick<ComponentProps<"input">, "placeholder" | "maxLength" | "type" | "disabled"> {
	label: string;
	value: string;
	description?: string;
	onChange: (value: string) => void;
}

function FieldHelp({ id, description }: { id: string; description?: string }) {
	return description ? (
		<p id={`${id}-description`} className={helpText}>
			{description}
		</p>
	) : null;
}

export function TextField({ label, description, onChange, ...input }: TextProps) {
	const id = useId();
	const props: ComponentProps<"input"> = {
		...input,
		id,
		"aria-describedby": description ? `${id}-description` : undefined,
		onChange: (e) => onChange(e.target.value),
	};
	return (
		<div className="min-w-0 space-y-1">
			<FloatingInput {...props} label={label} />
			<FieldHelp id={id} description={description} />
		</div>
	);
}

export function CommaListField({
	value,
	onChange,
	description = "Separate entries with commas.",
	...props
}: Omit<TextProps, "value" | "onChange"> & {
	value: string[];
	onChange: (values: string[]) => void;
}) {
	return (
		<TextField
			{...props}
			description={description}
			value={value.join(",")}
			onChange={(value) => onChange(value.split(","))}
		/>
	);
}

export function TextArea({
	label,
	onChange,
	value,
	placeholder,
	readOnly,
	maxLength,
	description,
}: Omit<TextProps, "type" | "disabled"> & { readOnly?: boolean }) {
	const id = useId();
	const descriptionId = description ? `${id}-description` : undefined;
	return (
		<div className="min-w-0 space-y-1">
			<FloatingTextarea
				label={label}
				id={id}
				rows={3}
				value={value}
				placeholder={placeholder}
				readOnly={readOnly}
				maxLength={maxLength}
				spellCheck={false}
				aria-describedby={descriptionId}
				className="min-h-20"
				onChange={(e) => onChange(e.target.value)}
			/>
			<FieldHelp id={id} description={description} />
		</div>
	);
}

export function NumberField({
	label,
	value,
	min,
	max,
	step = 1,
	description,
	placeholder,
	onChange,
}: {
	label: string;
	value: number | null;
	min: number;
	max: number;
	step?: number;
	description?: string;
	placeholder?: string;
	onChange: (value: number | null) => void;
}) {
	const id = useId();
	const range = max === Number.MAX_SAFE_INTEGER ? `Minimum: ${min}.` : `Range: ${min}–${max}.`;
	return (
		<div className="min-w-0 space-y-1">
			<FloatingInput
				label={label}
				id={id}
				aria-describedby={`${id}-description`}
				type="number"
				min={min}
				max={max}
				step={step}
				placeholder={placeholder}
				value={value === null || Number.isNaN(value) ? "" : value}
				onChange={(e) => onChange(e.target.value === "" ? null : e.target.valueAsNumber)}
			/>
			<FieldHelp id={id} description={description ? `${description} ${range}` : range} />
		</div>
	);
}

export function SelectField<T extends string>({
	label,
	choices,
	value,
	onChange,
	disabled,
}: {
	label: string;
	choices: readonly { value: T; label: string }[];
	value: T;
	onChange: (value: T) => void;
	disabled?: boolean;
}) {
	return (
		<FloatingSelect
			label={label}
			value={value}
			disabled={disabled}
			onChange={(e) => {
				const next = choices.find((choice) => choice.value === e.target.value);
				if (next) onChange(next.value);
			}}
		>
			{choices.map((choice) => (
				<option key={choice.value} value={choice.value}>
					{choice.label}
				</option>
			))}
		</FloatingSelect>
	);
}

export function ProjectPicker({
	projects,
	label = "Quarterdeck project",
	emptyLabel,
	value,
	onChange,
}: {
	projects: readonly SettingsProject[];
	label?: string;
	emptyLabel: string;
	value: string | null;
	onChange: (value: string | null) => void;
}) {
	const choices = [
		{ value: "", label: emptyLabel },
		...projects.map((project) => ({ value: project.id, label: project.displayName ?? project.name })),
	];
	if (value && !projects.some((project) => project.id === value))
		choices.push({ value, label: "Project no longer available" });
	return (
		<SelectField label={label} choices={choices} value={value ?? ""} onChange={(next) => onChange(next || null)} />
	);
}

export function CheckField({
	label,
	checked,
	onChange,
	disabled,
	description,
}: {
	label: string;
	checked: boolean;
	onChange: (value: boolean) => void;
	disabled?: boolean;
	description?: string;
}) {
	const id = useId();
	return (
		<div>
			<label
				className="flex w-fit items-start gap-2 text-[13px] font-emphasis leading-5 text-text-primary"
				htmlFor={id}
			>
				<input
					id={id}
					type="checkbox"
					className="mt-0.5 size-4 shrink-0 accent-accent focus-visible:outline-2 focus-visible:outline-border-focus"
					checked={checked}
					disabled={disabled}
					aria-describedby={description ? `${id}-description` : undefined}
					onChange={(e) => onChange(e.target.checked)}
				/>
				{label}
			</label>
			{description ? (
				<p id={`${id}-description`} className={cn(helpText, "ml-6")}>
					{description}
				</p>
			) : null}
		</div>
	);
}

export function SettingsDisclosure({
	title,
	children,
	onOpenChange,
	initiallyOpen = false,
}: {
	title: string;
	children: ReactNode;
	onOpenChange?: (open: boolean) => void;
	initiallyOpen?: boolean;
}) {
	const [open, setOpen] = useState(initiallyOpen);
	return (
		<details
			className="min-w-0 border-t border-border [&[open]>summary>svg]:rotate-90"
			open={open}
			onToggle={(e) => {
				setOpen(e.currentTarget.open);
				onOpenChange?.(e.currentTarget.open);
			}}
		>
			<summary className="flex cursor-pointer list-none items-center gap-2 rounded-sm py-2.5 text-sm font-emphasis text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus [&::-webkit-details-marker]:hidden">
				<ChevronRight aria-hidden size={14} className="shrink-0 text-readable-gray" />
				<span className="min-w-0 wrap-anywhere">{title}</span>
			</summary>
			<div className="space-y-3 pt-1 pb-3">{children}</div>
		</details>
	);
}

export function WorkGroup({
	title,
	children,
	onRemove,
	removeLabel = "Remove",
	removeAfter = false,
	disclosure,
}: {
	title: string;
	children: ReactNode;
	onRemove?: () => void;
	removeLabel?: string;
	removeAfter?: boolean;
	disclosure?: "open" | "closed";
}) {
	const id = useId();
	const remove = onRemove && (
		<Button size="dialog" variant="ghost" onClick={onRemove}>
			{removeLabel}
		</Button>
	);
	if (disclosure) {
		return (
			<section aria-label={title}>
				<SettingsDisclosure title={title} initiallyOpen={disclosure === "open"}>
					{children}
					{remove}
				</SettingsDisclosure>
			</section>
		);
	}
	return (
		<section aria-labelledby={id} className="min-w-0 space-y-3 border-t border-border pt-2">
			<div className="flex flex-wrap items-baseline justify-between gap-1.5">
				<h4 id={id} className="min-w-0 text-[13px] font-emphasis text-text-primary wrap-anywhere">
					{title}
				</h4>
				{!removeAfter && remove}
			</div>
			{children}
			{removeAfter && remove}
		</section>
	);
}
