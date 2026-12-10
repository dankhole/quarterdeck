import * as RadixAlertDialog from "@radix-ui/react-alert-dialog";
import * as RadixDialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { type ComponentPropsWithoutRef, type CSSProperties, type ElementRef, forwardRef, type ReactNode } from "react";

import { cn } from "@/components/ui/cn";

/* ------------------------------------------------------------------ */
/* Dialog                                                              */
/* ------------------------------------------------------------------ */

const VIEWPORT_DIALOG_WIDTH = "calc(100vw - 2rem)";

function clampDialogWidth(maxWidth?: CSSProperties["maxWidth"]): string {
	if (maxWidth == null) return VIEWPORT_DIALOG_WIDTH;
	const limit = typeof maxWidth === "number" ? `${maxWidth}px` : maxWidth;
	return `min(${limit}, ${VIEWPORT_DIALOG_WIDTH})`;
}

const BASE_DIALOG_STYLE: CSSProperties = {
	animation: "kb-dialog-show 150ms ease",
	width: "max-content",
	maxWidth: VIEWPORT_DIALOG_WIDTH,
	maxHeight: "85vh",
	height: "fit-content",
};

export function Dialog({
	open,
	onOpenChange,
	children,
	contentClassName,
	contentAriaDescribedBy,
	contentAriaLabel,
	contentStyle,
	onOpenAutoFocus,
	onCloseAutoFocus,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	children: ReactNode;
	contentClassName?: string;
	contentAriaDescribedBy?: string;
	contentAriaLabel?: string;
	contentStyle?: CSSProperties;
	onOpenAutoFocus?: ComponentPropsWithoutRef<typeof RadixDialog.Content>["onOpenAutoFocus"];
	onCloseAutoFocus?: ComponentPropsWithoutRef<typeof RadixDialog.Content>["onCloseAutoFocus"];
}): React.ReactElement {
	return (
		<RadixDialog.Root open={open} onOpenChange={onOpenChange}>
			<RadixDialog.Portal>
				<RadixDialog.Overlay
					className="fixed inset-0 z-50 bg-black/60"
					style={{ animation: "kb-overlay-show 150ms ease" }}
				/>
				<RadixDialog.Content
					aria-describedby={contentAriaDescribedBy}
					aria-label={contentAriaLabel}
					onOpenAutoFocus={onOpenAutoFocus}
					onCloseAutoFocus={onCloseAutoFocus}
					className={cn(
						"fixed inset-0 z-50 m-auto flex flex-col rounded-lg border border-border-bright bg-surface-1 shadow-2xl focus:outline-none",
						contentClassName,
					)}
					style={{
						...BASE_DIALOG_STYLE,
						width: VIEWPORT_DIALOG_WIDTH,
						...contentStyle,
						maxWidth: clampDialogWidth(contentStyle?.maxWidth ?? "32rem"),
					}}
				>
					{children}
				</RadixDialog.Content>
			</RadixDialog.Portal>
		</RadixDialog.Root>
	);
}

export function DialogHeader({
	title,
	icon,
	children,
}: {
	title: string;
	icon?: ReactNode;
	children?: ReactNode;
}): React.ReactElement {
	return (
		<div className="flex items-center justify-between px-2 py-2 bg-surface-2 border-b border-border-bright shrink-0 rounded-t-lg">
			<RadixDialog.Title className="flex min-w-0 items-center gap-2 text-sm font-semibold text-text-primary wrap-anywhere">
				{icon ? <span className="text-text-secondary">{icon}</span> : null}
				{title}
			</RadixDialog.Title>
			{children}
			<RadixDialog.Close
				aria-label="Close dialog"
				className="shrink-0 p-1 rounded-md text-text-tertiary hover:text-text-primary hover:bg-surface-3 cursor-pointer"
			>
				<X size={16} />
			</RadixDialog.Close>
		</div>
	);
}

export const DialogDescription = forwardRef<
	ElementRef<typeof RadixDialog.Description>,
	ComponentPropsWithoutRef<typeof RadixDialog.Description>
>(function DialogDescription({ className, ...props }, ref) {
	return <RadixDialog.Description ref={ref} className={className} {...props} />;
});

export function DialogBody({ children, className }: { children: ReactNode; className?: string }): React.ReactElement {
	return <div className={cn("p-4 overflow-y-auto flex-1 min-h-0 bg-surface-1 wrap-anywhere", className)}>{children}</div>;
}

export function DialogFooter({ children }: { children: ReactNode }): React.ReactElement {
	return (
		<div className="flex flex-wrap justify-end gap-2 px-2 py-2 bg-surface-2 border-t border-border-bright shrink-0 rounded-b-lg">
			{children}
		</div>
	);
}

/* ------------------------------------------------------------------ */
/* AlertDialog (for destructive confirmations)                         */
/* ------------------------------------------------------------------ */

export function AlertDialog({
	open,
	onOpenChange,
	children,
	maxWidth,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	children: ReactNode;
	maxWidth?: string;
}): React.ReactElement {
	return (
		<RadixAlertDialog.Root open={open} onOpenChange={onOpenChange}>
			<RadixAlertDialog.Portal>
				<RadixAlertDialog.Overlay
					className="fixed inset-0 z-50 bg-black/60"
					style={{ animation: "kb-overlay-show 150ms ease" }}
				/>
				<RadixAlertDialog.Content
					className="fixed inset-0 z-50 m-auto flex flex-col rounded-lg border border-border-bright bg-surface-1 shadow-2xl focus:outline-none"
					style={{ ...BASE_DIALOG_STYLE, maxWidth: clampDialogWidth(maxWidth) }}
				>
					{children}
				</RadixAlertDialog.Content>
			</RadixAlertDialog.Portal>
		</RadixAlertDialog.Root>
	);
}

export function AlertDialogHeader({
	children,
	className,
}: {
	children: ReactNode;
	className?: string;
}): React.ReactElement {
	return (
		<div className={cn("px-2 py-2 bg-surface-2 border-b border-border-bright shrink-0 rounded-t-lg", className)}>
			{children}
		</div>
	);
}

export function AlertDialogBody({
	children,
	className,
}: {
	children: ReactNode;
	className?: string;
}): React.ReactElement {
	return (
		<div
			className={cn(
				"flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto wrap-anywhere bg-surface-1 p-4 text-[13px] text-text-secondary",
				className,
			)}
		>
			{children}
		</div>
	);
}

export function AlertDialogFooter({
	children,
	className,
}: {
	children: ReactNode;
	className?: string;
}): React.ReactElement {
	return (
		<div
			className={cn(
				"flex flex-wrap justify-end gap-2 px-2 py-2 bg-surface-2 border-t border-border-bright shrink-0 rounded-b-lg",
				className,
			)}
		>
			{children}
		</div>
	);
}

export const AlertDialogTitle = forwardRef<
	ElementRef<typeof RadixAlertDialog.Title>,
	ComponentPropsWithoutRef<typeof RadixAlertDialog.Title>
>(function AlertDialogTitle({ className, ...props }, ref) {
	return (
		<RadixAlertDialog.Title
			ref={ref}
			className={cn("text-sm font-semibold text-text-primary wrap-anywhere", className)}
			{...props}
		/>
	);
});

export const AlertDialogDescription = forwardRef<
	ElementRef<typeof RadixAlertDialog.Description>,
	ComponentPropsWithoutRef<typeof RadixAlertDialog.Description>
>(function AlertDialogDescription({ className, ...props }, ref) {
	return (
		<RadixAlertDialog.Description ref={ref} className={cn("text-[13px] text-text-secondary", className)} {...props} />
	);
});

export const AlertDialogAction = RadixAlertDialog.Action;
export const AlertDialogCancel = RadixAlertDialog.Cancel;
