import * as RadixAlertDialog from "@radix-ui/react-alert-dialog";
import * as RadixDialog from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { type ComponentPropsWithoutRef, type CSSProperties, type ElementRef, forwardRef, type ReactNode } from "react";

import { cn } from "@/components/ui/cn";

/* ------------------------------------------------------------------ */
/* Dialog                                                              */
/* ------------------------------------------------------------------ */

const VIEWPORT_DIALOG_WIDTH = "calc(100vw - 2rem)";
const DEFAULT_ALERT_DIALOG_WIDTH = "500px";
const DIALOG_FRAME =
	"kb-dialog-frame fixed inset-0 z-50 m-auto flex flex-col rounded-lg border border-border-bright bg-dialog shadow-2xl focus:outline-none";
const DIALOG_FOOTER =
	"kb-dialog-footer flex shrink-0 flex-wrap items-center justify-end gap-2 rounded-b-lg border-t border-border bg-dialog-chrome px-4 py-3";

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
					data-window-no-drag
					className="kb-dialog-overlay fixed inset-0 z-50 bg-scrim"
					style={{ animation: "kb-overlay-show 150ms ease" }}
				/>
				<RadixDialog.Content
					aria-describedby={contentAriaDescribedBy}
					aria-label={contentAriaLabel}
					onOpenAutoFocus={onOpenAutoFocus}
					onCloseAutoFocus={onCloseAutoFocus}
					className={cn(DIALOG_FRAME, contentClassName)}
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
	variant = "default",
	className,
}: {
	className?: string;
	title: string;
	icon?: ReactNode;
	children?: ReactNode;
	variant?: "default" | "divided" | "plain";
}): React.ReactElement {
	return (
		<div
			className={cn(
				"kb-dialog-header flex min-h-10 shrink-0 items-center gap-2 rounded-t-[inherit] border-b border-border bg-dialog-chrome px-2 py-2",
				variant === "plain" && "border-b-0",
				className,
			)}
		>
			<RadixDialog.Title className="kb-dialog-title flex min-w-0 flex-1 items-center gap-2 text-sm font-ui text-text-primary">
				{icon ? (
					<span className="shrink-0 text-text-secondary [&>svg]:size-3.5" aria-hidden>
						{icon}
					</span>
				) : null}
				<span className="truncate" title={title}>
					{title}
				</span>
			</RadixDialog.Title>
			{children}
			<RadixDialog.Close
				aria-label="Close dialog"
				title="Close dialog"
				className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md text-text-secondary enabled:hover:bg-surface-3 enabled:hover:text-text-primary disabled:cursor-default disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-border-focus"
			>
				<X size={16} aria-hidden="true" />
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
	return <div className={cn("p-4 overflow-y-auto flex-1 min-h-0 bg-dialog wrap-anywhere", className)}>{children}</div>;
}

export function DialogFooter({ children, className }: { children: ReactNode; className?: string }): React.ReactElement {
	return <div className={cn(DIALOG_FOOTER, className)}>{children}</div>;
}

/* ------------------------------------------------------------------ */
/* AlertDialog (for destructive confirmations)                         */
/* ------------------------------------------------------------------ */

export function AlertDialog({
	open,
	onOpenChange,
	children,
	maxWidth = DEFAULT_ALERT_DIALOG_WIDTH,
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
					data-window-no-drag
					className="kb-dialog-overlay fixed inset-0 z-50 bg-scrim"
					style={{ animation: "kb-overlay-show 150ms ease" }}
				/>
				<RadixAlertDialog.Content
					className={cn(DIALOG_FRAME, "rounded-xl")}
					style={{ ...BASE_DIALOG_STYLE, maxWidth: clampDialogWidth(`min(${maxWidth}, calc(100vw - 48px))`) }}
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
		<div
			className={cn(
				"kb-dialog-header flex min-h-10 min-w-0 shrink-0 items-center rounded-t-xl bg-dialog-chrome px-4 py-2 [&_svg]:size-3.5",
				className,
			)}
		>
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
				"kb-alert-dialog-body flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto wrap-anywhere px-4 pt-1 pb-6 text-[13.5px] leading-5 text-readable-gray [&_strong]:font-emphasis [&_strong]:text-text-primary",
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
	return <div className={cn(DIALOG_FOOTER, className)}>{children}</div>;
}

export const AlertDialogTitle = forwardRef<
	ElementRef<typeof RadixAlertDialog.Title>,
	ComponentPropsWithoutRef<typeof RadixAlertDialog.Title>
>(function AlertDialogTitle({ className, ...props }, ref) {
	return (
		<RadixAlertDialog.Title
			ref={ref}
			className={cn(
				"kb-dialog-title line-clamp-2 min-w-0 wrap-anywhere text-sm font-ui text-text-primary",
				className,
			)}
			{...props}
		/>
	);
});

export const AlertDialogDescription = forwardRef<
	ElementRef<typeof RadixAlertDialog.Description>,
	ComponentPropsWithoutRef<typeof RadixAlertDialog.Description>
>(function AlertDialogDescription({ className, ...props }, ref) {
	return <RadixAlertDialog.Description ref={ref} className={className} {...props} />;
});

export const AlertDialogAction = RadixAlertDialog.Action;
export const AlertDialogCancel = RadixAlertDialog.Cancel;
