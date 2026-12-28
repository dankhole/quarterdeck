import { Undo2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Tooltip } from "@/components/ui/tooltip";
import { useRevertCommit } from "@/hooks/git/use-revert-commit";
import type { RuntimeGitCommit, RuntimeGitRef } from "@/runtime/types";

export function RevertCommitAction({
	projectId,
	taskScope,
	commit,
	headRef,
	onRefresh,
	compact = false,
}: {
	projectId: string;
	taskScope: { taskId: string; baseRef: string } | null;
	commit: RuntimeGitCommit;
	headRef: RuntimeGitRef | null;
	onRefresh: () => void;
	compact?: boolean;
}): React.ReactElement {
	const { target, pending, error, open, close, confirm } = useRevertCommit({
		projectId,
		taskScope,
		commit,
		onRefresh,
	});
	const isMerge = commit.parentHashes.length > 1;
	const unavailableReason = isMerge
		? "Reverting merge commits requires a mainline choice and is not supported here."
		: !headRef
			? "Check out a branch before reverting."
			: undefined;
	const revertLabel = "Revert commit";
	const revertButton = (
		<Button
			size="sm"
			className={compact ? "kb-git-commit-header-revert" : undefined}
			icon={<Undo2 size={12} aria-hidden />}
			aria-label={compact ? revertLabel : undefined}
			disabled={!!unavailableReason || pending}
			title={
				compact
					? unavailableReason
					: (unavailableReason ?? "Undo this commit with a new commit on the checked-out branch")
			}
			onClick={() => open(headRef)}
		>
			{compact ? <span className="kb-git-commit-header-action-label">Revert</span> : revertLabel}
		</Button>
	);
	return (
		<>
			{compact ? (
				<Tooltip content={unavailableReason ?? (pending ? "Reverting…" : revertLabel)} side="bottom">
					<span className="inline-flex">{revertButton}</span>
				</Tooltip>
			) : (
				revertButton
			)}
			<Dialog
				open={target !== null}
				onOpenChange={(open) => {
					if (!open) close();
				}}
			>
				<DialogHeader title="Revert commit" />
				<DialogBody>
					<p className="text-sm text-readable-gray">
						Create a new commit on <strong>{target?.name}</strong> that undoes <code>{commit.shortHash}</code>?
					</p>
					<p className="mt-2 text-sm text-text-primary">{commit.message}</p>
					<p className="mt-2 text-xs text-readable-gray">
						Existing history is preserved. Commit or stash working changes first. If conflicts occur, resolve them
						in Git, then complete or abort the revert.
					</p>
					{error && (
						<p role="alert" className="mt-2 text-sm text-readable-status-red">
							{error}
						</p>
					)}
				</DialogBody>
				<DialogFooter>
					<Button disabled={pending} onClick={close}>
						Cancel
					</Button>
					<Button variant="primary" disabled={pending} onClick={() => void confirm()}>
						{pending ? "Reverting…" : "Create revert commit"}
					</Button>
				</DialogFooter>
			</Dialog>
		</>
	);
}
