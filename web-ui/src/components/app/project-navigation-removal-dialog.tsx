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
import type { RuntimeProjectSummary } from "@/runtime/types";

export function ProjectNavigationRemovalDialog({
	pendingProjectRemoval,
	pendingProjectTaskCount,
	isProjectRemovalPending,
	onClearPendingProjectRemoval,
	onConfirmProjectRemoval,
}: {
	pendingProjectRemoval: RuntimeProjectSummary | null;
	pendingProjectTaskCount: number;
	isProjectRemovalPending: boolean;
	onClearPendingProjectRemoval: () => void;
	onConfirmProjectRemoval: () => Promise<void>;
}): React.ReactElement {
	return (
		<AlertDialog
			open={pendingProjectRemoval !== null}
			onOpenChange={(open) => {
				if (!open && !isProjectRemovalPending) {
					onClearPendingProjectRemoval();
				}
			}}
		>
			<AlertDialogHeader>
				<AlertDialogTitle>Remove Project</AlertDialogTitle>
			</AlertDialogHeader>
			<AlertDialogBody>
				<AlertDialogDescription asChild>
					<p>
						Removing{" "}
						<strong className="font-semibold text-text-primary">
							{pendingProjectRemoval ? pendingProjectRemoval.name : "this project"}
						</strong>{" "}
						deletes all of its tasks ({pendingProjectTaskCount}), removes their worktrees and stops any running
						processes. This can't be undone.
					</p>
				</AlertDialogDescription>
			</AlertDialogBody>
			<AlertDialogFooter>
				<AlertDialogCancel asChild>
					<Button
						variant="default"
						size="dialog"
						disabled={isProjectRemovalPending}
						onClick={() => {
							if (!isProjectRemovalPending) {
								onClearPendingProjectRemoval();
							}
						}}
					>
						Cancel
					</Button>
				</AlertDialogCancel>
				<AlertDialogAction asChild>
					<Button
						variant="danger"
						size="dialog"
						disabled={isProjectRemovalPending}
						onClick={onConfirmProjectRemoval}
					>
						{isProjectRemovalPending ? (
							<>
								<Spinner size={14} />
								Removing...
							</>
						) : (
							"Remove Project"
						)}
					</Button>
				</AlertDialogAction>
			</AlertDialogFooter>
		</AlertDialog>
	);
}
