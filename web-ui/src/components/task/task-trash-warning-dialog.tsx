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
			<AlertDialogDescription className="flex flex-col gap-2 leading-[1.55]">
				{warning && <span className="text-sm font-normal text-text-primary">{warning.taskTitle}</span>}
				<span>
					{warning?.isNonIsolated ? (
						"This stops the session in the shared folder. Restore the task to resume it."
					) : warning && hasChanges ? (
						<>
							This stops the session but keeps the worktree and {warning.fileCount} uncommitted{" "}
							{warning.fileCount === 1 ? "file" : "files"}. You can restore the task later.
						</>
					) : (
						"This stops the session but keeps the worktree. Restore the task to resume it."
					)}
				</span>
			</AlertDialogDescription>
			{hasChanges && !warning?.isNonIsolated && warning?.worktreeInfo?.path && (
				<pre className="overflow-auto rounded-md bg-surface-0 p-3 font-mono text-xs text-readable-gray whitespace-pre-wrap">
					{formatPathForDisplay(warning.worktreeInfo.path)}
				</pre>
			)}
		</ConfirmationDialog>
	);
}
