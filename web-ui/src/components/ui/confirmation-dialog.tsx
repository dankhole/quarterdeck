import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useRef } from "react";

import { ProjectIdentity, type ProjectIdentityValue } from "@/components/shared/project-identity";
import { Button, type ButtonVariant } from "@/components/ui/button";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogBody,
	AlertDialogCancel,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";

interface ConfirmationDialogProps {
	open: boolean;
	title: string;
	/** Optional project scope, displayed beside the action title. */
	project?: ProjectIdentityValue;
	children: ReactNode;
	confirmLabel: string;
	maxWidth?: string;
	confirmVariant?: ButtonVariant;
	confirmIcon?: ReactNode;
	/** Explicit warning, independent of whether the action is destructive. */
	warning?: boolean;
	cancelLabel?: string;
	onCancel: () => void;
	onConfirm: () => void;
	/** Shows spinner inside confirm button and disables both buttons. */
	isLoading?: boolean;
	/** Disables both buttons without showing a spinner. */
	disabled?: boolean;
}

/**
 * Reusable confirmation dialog built on AlertDialog. Handles the Radix
 * AlertDialog double-fire gotcha internally — callers don't need a
 * `confirmFiredRef` guard.
 */
export function ConfirmationDialog({
	open,
	title,
	project,
	children,
	confirmLabel,
	maxWidth,
	confirmVariant = "danger",
	confirmIcon,
	warning = false,
	cancelLabel = "Cancel",
	onCancel,
	onConfirm,
	isLoading,
	disabled,
}: ConfirmationDialogProps): React.ReactElement {
	const isDisabled = isLoading || disabled;
	// Guard against Radix AlertDialog's onOpenChange(false) firing after Action onClick.
	// The ref prevents the cancel path from running after a confirm click.
	const confirmFiredRef = useRef(false);

	const handleConfirm = useCallback(() => {
		confirmFiredRef.current = true;
		onConfirm();
	}, [onConfirm]);

	const handleCancel = useCallback(() => {
		if (confirmFiredRef.current) {
			confirmFiredRef.current = false;
			return;
		}
		if (!isDisabled) {
			onCancel();
		}
	}, [isDisabled, onCancel]);

	return (
		<AlertDialog
			maxWidth={maxWidth}
			open={open}
			onOpenChange={(isOpen) => {
				if (!isOpen) handleCancel();
			}}
		>
			<AlertDialogHeader className="flex items-center gap-2.5">
				{warning ? <TriangleAlert aria-hidden size={13} className="shrink-0 text-status-orange" /> : null}
				<AlertDialogTitle
					title={title}
					aria-label={project ? `${title} — ${project.name}` : undefined}
					className={project ? "min-w-0 flex-1 line-clamp-none" : undefined}
				>
					{title}
				</AlertDialogTitle>
				{project && <ProjectIdentity project={project} variant="badge" />}
			</AlertDialogHeader>
			<AlertDialogBody>{children}</AlertDialogBody>
			<AlertDialogFooter>
				<AlertDialogCancel asChild>
					<Button size="dialog" variant="default" disabled={isDisabled}>
						{cancelLabel}
					</Button>
				</AlertDialogCancel>
				<AlertDialogAction asChild>
					<Button
						size="dialog"
						variant={confirmVariant}
						disabled={isDisabled}
						icon={isLoading ? <Spinner size={14} /> : confirmIcon}
						onClick={handleConfirm}
					>
						{confirmLabel}
					</Button>
				</AlertDialogAction>
			</AlertDialogFooter>
		</AlertDialog>
	);
}
