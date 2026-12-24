import { AlertTriangle, Info } from "lucide-react";
import { useCallback } from "react";
import { showAppToast } from "@/components/app-toaster";
import { Button } from "@/components/ui/button";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogBody,
	AlertDialogCancel,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";

export type CheckoutDialogState =
	| { type: "closed" }
	| { type: "confirm"; branch: string; scope: "home" | "task"; taskId?: string; baseRef?: string }
	| { type: "blocked"; branch: string; taskTitle: string }
	| { type: "dirty_warning"; branch: string; scope: "home" | "task"; taskId?: string; baseRef?: string };

interface CheckoutConfirmationDialogProps {
	state: CheckoutDialogState;
	onClose: () => void;
	onConfirmCheckout: (branch: string, scope: "home" | "task", taskId?: string, baseRef?: string) => void;
	onNavigateToTask?: (taskTitle: string) => void;
	onStashAndCheckout?: () => void;
	isStashingAndCheckingOut?: boolean;
}

export function CheckoutConfirmationDialog({
	state,
	onClose,
	onConfirmCheckout,
	onNavigateToTask,
	onStashAndCheckout,
	isStashingAndCheckingOut,
}: CheckoutConfirmationDialogProps): React.ReactElement | null {
	const handleConfirm = useCallback(() => {
		if (state.type === "confirm" || state.type === "dirty_warning") {
			onConfirmCheckout(state.branch, state.scope, state.taskId, state.baseRef);
		}
	}, [state, onConfirmCheckout]);

	const handleOpenChange = useCallback(
		(open: boolean) => {
			if (!open) onClose();
		},
		[onClose],
	);

	if (state.type === "closed") {
		return null;
	}

	// Branch is locked by another worktree
	if (state.type === "blocked") {
		return (
			<AlertDialog open onOpenChange={handleOpenChange}>
				<AlertDialogHeader className="flex items-center gap-2.5">
					<Info size={13} aria-hidden className="shrink-0 text-status-blue" />
					<AlertDialogTitle>Branch in use</AlertDialogTitle>
				</AlertDialogHeader>
				<AlertDialogBody>
					<AlertDialogDescription>
						<code>{state.branch}</code> is checked out by <strong>Task: {state.taskTitle}</strong>.
					</AlertDialogDescription>
					<p className="text-text-secondary text-xs">
						Git does not allow the same branch to be checked out in multiple worktrees.
					</p>
				</AlertDialogBody>
				<AlertDialogFooter>
					{onNavigateToTask ? (
						<AlertDialogAction asChild>
							<Button variant="primary" size="dialog" onClick={() => onNavigateToTask(state.taskTitle)}>
								Go to task
							</Button>
						</AlertDialogAction>
					) : null}
					<AlertDialogCancel asChild>
						<Button variant="default" size="dialog">
							Close
						</Button>
					</AlertDialogCancel>
				</AlertDialogFooter>
			</AlertDialog>
		);
	}

	// Dirty working tree warning
	if (state.type === "dirty_warning") {
		return (
			<AlertDialog open onOpenChange={handleOpenChange}>
				<AlertDialogHeader className="flex items-center gap-2.5">
					<AlertTriangle size={13} aria-hidden className="shrink-0 text-status-orange" />
					<AlertDialogTitle>Uncommitted changes</AlertDialogTitle>
				</AlertDialogHeader>
				<AlertDialogBody>
					<AlertDialogDescription>
						Switching to <code>{state.branch}</code> would carry your uncommitted changes with it. Proceeding may
						cause merge conflicts or lost changes.
					</AlertDialogDescription>
				</AlertDialogBody>
				<AlertDialogFooter className="max-[419px]:gap-1">
					<AlertDialogCancel asChild>
						<Button
							variant="default"
							size="dialog"
							className={onStashAndCheckout ? "mr-auto" : undefined}
							disabled={isStashingAndCheckingOut}
						>
							Cancel
						</Button>
					</AlertDialogCancel>
					<AlertDialogAction asChild>
						<Button
							variant={onStashAndCheckout ? "ghost" : "primary"}
							size="dialog"
							onClick={handleConfirm}
							disabled={isStashingAndCheckingOut}
						>
							Proceed anyway
						</Button>
					</AlertDialogAction>
					{onStashAndCheckout ? (
						<Button
							variant="primary"
							size="dialog"
							onClick={onStashAndCheckout}
							disabled={isStashingAndCheckingOut}
						>
							{isStashingAndCheckingOut ? <Spinner size={14} /> : null}
							Stash & Switch
						</Button>
					) : null}
				</AlertDialogFooter>
			</AlertDialog>
		);
	}

	// Standard confirmation (confirm type)
	const isHome = state.scope === "home";
	const title = isHome ? "Switch home repository branch" : "Switch task worktree branch";
	const description = isHome
		? "This changes the branch checked out in the home repository."
		: "This changes the working directory for this task only.";

	return (
		<AlertDialog open onOpenChange={handleOpenChange}>
			<AlertDialogHeader>
				<AlertDialogTitle>{title}</AlertDialogTitle>
			</AlertDialogHeader>
			<AlertDialogBody>
				<AlertDialogDescription>
					Switch to <code>{state.branch}</code>? {description}
				</AlertDialogDescription>
			</AlertDialogBody>
			<AlertDialogFooter>
				<AlertDialogCancel asChild>
					<Button variant="default" size="dialog">
						Cancel
					</Button>
				</AlertDialogCancel>
				<AlertDialogAction asChild>
					<Button variant="primary" size="dialog" onClick={handleConfirm}>
						Switch branch
					</Button>
				</AlertDialogAction>
			</AlertDialogFooter>
		</AlertDialog>
	);
}

/**
 * Determines what dialog state to show before a checkout attempt.
 * Keeps the dialog closed when the requested branch is already checked out.
 */
export function resolveCheckoutDialogState(options: {
	branch: string;
	scope: "home" | "task";
	currentBranch: string | null;
	dirtyWorkingTree: boolean;
	worktreeBranches: Map<string, string>;
	taskId?: string;
	baseRef?: string;
}): CheckoutDialogState {
	const { branch, scope, currentBranch, dirtyWorkingTree, worktreeBranches } = options;

	// Already on this branch
	if (currentBranch === branch) {
		showAppToast({ message: `Already on ${branch}` });
		return { type: "closed" };
	}

	// Branch locked by a worktree
	const lockedByTask = worktreeBranches.get(branch);
	if (lockedByTask) {
		return { type: "blocked", branch, taskTitle: lockedByTask };
	}

	// Dirty working tree
	if (dirtyWorkingTree) {
		return {
			type: "dirty_warning",
			branch,
			scope,
			taskId: options.taskId,
			baseRef: options.baseRef,
		};
	}

	return { type: "confirm", branch, scope, taskId: options.taskId, baseRef: options.baseRef };
}
