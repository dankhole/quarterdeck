import { Trash2 } from "lucide-react";
import type { ReactElement } from "react";
import type { ProjectIdentityValue } from "@/components/shared/project-identity";
import { ConfirmationDialog } from "@/components/ui/confirmation-dialog";
import { AlertDialogDescription } from "@/components/ui/dialog";
import type { RuntimeTaskRepositoryInfoResponse } from "@/runtime/types";
import { formatPathForDisplay } from "@/utils/path-display";

export interface TaskTrashWarningViewModel {
	taskTitle: string;
	project?: ProjectIdentityValue;
	fileCount: number;
	worktreeInfo: RuntimeTaskRepositoryInfoResponse | null;
	isNonIsolated: boolean;
}

export function TaskTrashWarningDialog({
	open,
	warning,
	onCancel,
	onConfirm,
}: {
	open: boolean;
	warning: TaskTrashWarningViewModel | null;
	onCancel: () => void;
	onConfirm: () => void;
}): ReactElement {
	const hasChanges = (warning?.fileCount ?? 0) > 0;
	const title = hasChanges && !warning?.isNonIsolated ? "Trash task with uncommitted changes" : "Trash task";

	return (
		<ConfirmationDialog
			open={open}
			title={`${title}?`}
			project={warning?.project}
			warning
			confirmLabel="Move to Trash"
			confirmIcon={<Trash2 size={13} aria-hidden />}
			confirmVariant="danger"
			onCancel={onCancel}
			onConfirm={onConfirm}
		>
			{warning?.isNonIsolated ? (
				<>
					<AlertDialogDescription>
						<strong>{warning.taskTitle}</strong> has an active session in the shared project folder. Moving it to
						Trash stops the session. Restore the task to resume it.
					</AlertDialogDescription>
				</>
			) : warning && hasChanges ? (
				<>
					<AlertDialogDescription>
						<strong>{warning.taskTitle}</strong> has {warning.fileCount} uncommitted{" "}
						{warning.fileCount === 1 ? "file" : "files"}. Moving it to Trash stops the agent session. The isolated
						worktree and its changes are kept, so you can restore the task later.
					</AlertDialogDescription>
					{warning.worktreeInfo?.path ? (
						<pre className="overflow-auto rounded-md bg-surface-0 p-3 font-mono text-xs text-text-secondary whitespace-pre-wrap">
							{formatPathForDisplay(warning.worktreeInfo.path)}
						</pre>
					) : null}
				</>
			) : (
				<AlertDialogDescription>
					Moving {warning?.taskTitle ?? "this task"} to Trash will stop its session and keep its worktree. Restore
					the task to resume it.
				</AlertDialogDescription>
			)}
		</ConfirmationDialog>
	);
}
