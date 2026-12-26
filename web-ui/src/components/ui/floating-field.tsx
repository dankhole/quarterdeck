import { type ComponentPropsWithoutRef, forwardRef, type ReactElement, useId } from "react";
import { cn } from "@/components/ui/cn";
import { useClassicStyle } from "@/theme/classic-style";

interface FloatingFieldProps {
	label: string;
	wrapperClassName?: string;
	compact?: boolean;
	classic?: { wrapperClassName: string; className: string };
}

/** Also used on composite fields whose native editor must remain the completion anchor. */
export function FloatingLabel({ htmlFor, children }: { htmlFor: string; children: string }) {
	return (
		<label htmlFor={htmlFor} className="kb-floating-label">
			{children}
		</label>
	);
}

type FieldLayoutProps = FloatingFieldProps & {
	picker?: boolean;
	id?: string;
	className?: string;
	placeholder?: string;
	children: (control: { id: string; className: string; placeholder?: string }) => ReactElement;
};

// :placeholder-shown tracks native edits, form resets and programmatically supplied values.
function FieldLayout({
	id,
	label,
	wrapperClassName,
	compact,
	picker,
	classic,
	className,
	placeholder,
	children,
}: FieldLayoutProps) {
	const generatedId = useId();
	const controlId = id ?? generatedId;
	if (useClassicStyle() && classic) {
		return (
			<label className={classic.wrapperClassName} htmlFor={controlId}>
				{label}
				{children({ id: controlId, className: classic.className, placeholder })}
			</label>
		);
	}
	return (
		<div
			className={cn(
				"kb-floating-field",
				picker && "kb-floating-picker",
				compact && "kb-floating-compact",
				wrapperClassName,
			)}
		>
			{children({
				id: controlId,
				className: cn("kb-floating-control", className),
				placeholder: picker ? undefined : placeholder || " ",
			})}
			<FloatingLabel htmlFor={controlId}>{label}</FloatingLabel>
		</div>
	);
}

export const FloatingInput = forwardRef<HTMLInputElement, FloatingFieldProps & ComponentPropsWithoutRef<"input">>(
	function FloatingInput({ label, wrapperClassName, compact, classic, className, id, placeholder, ...props }, ref) {
		return (
			<FieldLayout {...{ label, wrapperClassName, compact, classic, className, id, placeholder }}>
				{(control) => <input {...props} ref={ref} {...control} />}
			</FieldLayout>
		);
	},
);

export const FloatingSelect = forwardRef<
	HTMLSelectElement,
	Pick<FloatingFieldProps, "label" | "wrapperClassName"> & ComponentPropsWithoutRef<"select">
>(function FloatingSelect({ label, wrapperClassName, className, id, ...props }, ref) {
	return (
		<FieldLayout picker {...{ label, wrapperClassName, className, id }}>
			{(control) => <select {...props} ref={ref} {...control} />}
		</FieldLayout>
	);
});

export const FloatingTextarea = forwardRef<
	HTMLTextAreaElement,
	FloatingFieldProps & ComponentPropsWithoutRef<"textarea">
>(function FloatingTextarea({ label, wrapperClassName, compact, classic, className, id, placeholder, ...props }, ref) {
	return (
		<FieldLayout {...{ label, wrapperClassName, compact, classic, className, id, placeholder }}>
			{(control) => <textarea {...props} ref={ref} {...control} />}
		</FieldLayout>
	);
});
