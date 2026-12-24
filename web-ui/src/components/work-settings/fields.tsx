import { ChevronRight } from "lucide-react";
import { type ComponentProps, type ReactNode, useId, useState } from "react";
import type { SettingsProject } from "@/components/settings/settings-navigation";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { DIALOG_FIELD_LABEL_CLASS, DIALOG_INPUT_CLASS } from "@/components/ui/dialog-form-styles";

export const fieldGrid = "grid min-w-0 grid-cols-1 gap-3 lg:grid-cols-2";
export const rowActions = "flex flex-wrap items-center gap-2";
export const helpText = "m-0 text-[13px] leading-5 text-text-secondary wrap-anywhere";

export function WorkError({ children }: { children: ReactNode }) {
	return (
		<p role="alert" className="m-0 text-[13px] leading-5 text-readable-status-red wrap-anywhere">
			{children}
		</p>
	);
}

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
	return (
		<div className="min-w-0 space-y-1">
			<label className={cn(DIALOG_FIELD_LABEL_CLASS, "wrap-anywhere")} htmlFor={id}>
				{label}
			</label>
			{children}
		</div>
	);
}

interface TextProps extends Pick<ComponentProps<"input">, "placeholder" | "maxLength" | "type" | "disabled"> {
	label: string;
	value: string;
	description?: string;
	onChange: (value: string) => void;
}

export function TextField({ label, description, onChange, ...input }: TextProps) {
	const id = useId();
	const descriptionId = description ? `${id}-description` : undefined;
	return (
		<Field id={id} label={label}>
			<input
				{...input}
				id={id}
				aria-describedby={descriptionId}
				className={DIALOG_INPUT_CLASS}
				onChange={(e) => onChange(e.target.value)}
			/>
			{description && (
				<p id={descriptionId} className={helpText}>
					{description}
				</p>
			)}
		</Field>
	);
}

export function CommaListField({
	value,
	onChange,
	...props
}: Omit<TextProps, "value" | "onChange"> & {
	value: string[];
	onChange: (values: string[]) => void;
}) {
	return <TextField {...props} value={value.join(",")} onChange={(value) => onChange(value.split(","))} />;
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
		<Field id={id} label={label}>
			<textarea
				id={id}
				rows={3}
				value={value}
				placeholder={placeholder}
				readOnly={readOnly}
				maxLength={maxLength}
				spellCheck={false}
				aria-describedby={descriptionId}
				className={cn(DIALOG_INPUT_CLASS, "h-auto min-h-20 py-2")}
				onChange={(e) => onChange(e.target.value)}
			/>
			{description && (
				<p id={descriptionId} className={helpText}>
					{description}
				</p>
			)}
		</Field>
	);
}

export function NumberField({
	label,
	value,
	min,
	max,
	step = 1,
	placeholder,
	onChange,
}: {
	label: string;
	value: number | null;
	min: number;
	max: number;
	step?: number;
	placeholder?: string;
	onChange: (value: number | null) => void;
}) {
	const id = useId();
	return (
		<Field id={id} label={label}>
			<input
				id={id}
				className={DIALOG_INPUT_CLASS}
				type="number"
				min={min}
				max={max}
				step={step}
				placeholder={placeholder}
				value={value === null || Number.isNaN(value) ? "" : value}
				onChange={(e) => onChange(e.target.value === "" ? null : e.target.valueAsNumber)}
			/>
		</Field>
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
	const id = useId();
	return (
		<Field id={id} label={label}>
			<select
				id={id}
				className={cn(DIALOG_INPUT_CLASS, "truncate")}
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
			</select>
		</Field>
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
			<label className="flex w-fit items-start gap-2 text-[13px] leading-5 text-text-primary" htmlFor={id}>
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
			<summary className="flex cursor-pointer list-none items-center gap-2 rounded-sm py-2.5 text-sm font-semibold text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus [&::-webkit-details-marker]:hidden">
				<ChevronRight aria-hidden size={14} className="shrink-0 text-text-secondary" />
				<span className="min-w-0 wrap-anywhere">{title}</span>
			</summary>
			<div className="space-y-3 pb-4">{children}</div>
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
		<section aria-labelledby={id} className="min-w-0 space-y-2 border-t border-border pt-2">
			<div className="flex flex-wrap items-baseline justify-between gap-1.5">
				<h4 id={id} className="m-0 min-w-0 text-[13px] font-semibold text-text-primary wrap-anywhere">
					{title}
				</h4>
				{!removeAfter && remove}
			</div>
			{children}
			{removeAfter && remove}
		</section>
	);
}
