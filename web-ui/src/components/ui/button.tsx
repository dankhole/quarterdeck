import { type ButtonHTMLAttributes, forwardRef, type ReactNode } from "react";

import { cn } from "@/components/ui/cn";

export type ButtonVariant = "default" | "primary" | "danger" | "ghost";
export type ButtonSize = "sm" | "md" | "dialog";

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
	variant?: ButtonVariant;
	size?: ButtonSize;
	icon?: ReactNode;
	iconRight?: ReactNode;
	fill?: boolean;
}

const variantStyles: Record<ButtonVariant, string> = {
	default:
		"bg-surface-2 border border-border-bright text-text-primary hover:bg-surface-3 hover:border-border-bright active:bg-surface-4",
	primary:
		"bg-action-primary text-accent-foreground border border-transparent hover:bg-action-primary-hover active:brightness-90",
	danger:
		"bg-status-red/10 text-readable-status-red border border-status-red/30 hover:bg-status-red/20 active:bg-status-red/30",
	ghost: "bg-transparent text-text-secondary border border-transparent hover:text-text-primary hover:bg-surface-3 active:bg-surface-4",
};

const sizeStyles: Record<ButtonSize, string> = {
	sm: "h-7 text-xs gap-1.5",
	md: "h-8 text-[13px] gap-2",
	dialog: "h-7 shrink-0 gap-1.5 whitespace-nowrap text-[13px]",
};

const labelPadding: Record<ButtonSize, string> = {
	sm: "px-2",
	md: "px-3",
	dialog: "px-2.5",
};

const dialogVariantStyles: Partial<Record<ButtonVariant, string>> = {
	ghost: `${variantStyles.ghost} kb-meta-text hover:text-text-primary!`,
	primary:
		"bg-readable-action text-accent-foreground border border-transparent hover:bg-readable-action-hover active:brightness-90",
	danger:
		"border border-status-red/35 bg-status-red/12 text-readable-danger hover:bg-status-red/16 active:bg-status-red/18",
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
	{ variant = "default", size = "md", icon, iconRight, fill, children, className, disabled, ...props },
	ref,
) {
	const iconOnly = !children && !!(icon || iconRight);
	const buttonType = props.type ?? "button";
	const isDialog = size === "dialog";
	const isPrimary = variant === "primary";

	return (
		<button
			ref={ref}
			type={buttonType}
			data-action-size={!iconOnly ? size : undefined}
			data-action-variant={variant}
			className={cn(
				"inline-flex items-center justify-center rounded-md cursor-pointer select-none",
				"disabled:opacity-40 disabled:pointer-events-none",
				"focus-visible:outline-2 focus-visible:outline-offset-[-2px]",
				"font-ui",
				isPrimary
					? isDialog
						? "focus-visible:outline-accent-foreground"
						: "focus-visible:outline-action-primary-focus"
					: "focus-visible:outline-accent",
				(isDialog && dialogVariantStyles[variant]) || variantStyles[variant],
				sizeStyles[size],
				fill && "w-full",
				// Never give an icon-only button label padding: the SVG would shrink to fit it.
				iconOnly ? "shrink-0 px-0 aspect-square [&>svg]:shrink-0" : labelPadding[size],
				className,
			)}
			disabled={disabled}
			{...props}
		>
			{icon}
			{children}
			{iconRight}
		</button>
	);
});
