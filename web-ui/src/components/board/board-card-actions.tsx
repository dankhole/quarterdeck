import { Pencil, Play, RotateCcw, RotateCw, Trash2 } from "lucide-react";
import type { MouseEvent } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import type { BoardColumnId } from "@/types";

function stopEvent(event: MouseEvent<HTMLElement>) {
	event.preventDefault();
	event.stopPropagation();
}

export function BoardCardActions({
	cardId,
	columnId,
	canStart,
	isHovered,
	isSessionDead,
	isSessionRestartable,
	isMoveToTrashLoading,
	onStart,
	onEdit,
	onRestartSession,
	onMoveToTrash,
	onRestoreFromTrash,
	onHardDelete,
}: {
	cardId: string;
	columnId: BoardColumnId;
	canStart: boolean;
	isHovered: boolean;
	isSessionDead: boolean;
	isSessionRestartable: boolean;
	isMoveToTrashLoading: boolean;
	onStart?: (taskId: string) => void;
	onEdit?: (taskId: string) => void;
	onRestartSession?: (taskId: string) => void;
	onMoveToTrash?: (taskId: string) => void;
	onRestoreFromTrash?: (taskId: string) => void;
	onHardDelete?: (taskId: string) => void;
}): React.ReactElement | null {
	if (columnId === "in_progress") {
		return (
			<>
				{!isSessionDead && isHovered ? (
					<>
						{onRestartSession ? (
							<Tooltip content="Force restart session">
								<Button
									icon={<RotateCw size={12} />}
									variant="ghost"
									size="sm"
									className="text-status-orange hover:text-text-primary"
									aria-label="Force restart agent session"
									onMouseDown={stopEvent}
									onClick={(event) => {
										stopEvent(event);
										onRestartSession(cardId);
									}}
								/>
							</Tooltip>
						) : null}
						<Tooltip content="Force trash task">
							<Button
								icon={isMoveToTrashLoading ? <Spinner size={13} /> : <Trash2 size={13} />}
								variant="ghost"
								size="sm"
								className="text-status-red hover:text-text-primary"
								disabled={isMoveToTrashLoading}
								aria-label="Force move task to trash"
								onMouseDown={stopEvent}
								onClick={(event) => {
									stopEvent(event);
									onMoveToTrash?.(cardId);
								}}
							/>
						</Tooltip>
					</>
				) : null}
			</>
		);
	}

	if (canStart) {
		return (
			<>
				{onEdit ? (
					<Tooltip content="Edit prompt">
						<Button
							icon={<Pencil size={12} />}
							variant="ghost"
							size="sm"
							aria-label="Edit prompt"
							onMouseDown={stopEvent}
							onClick={(event) => {
								stopEvent(event);
								onEdit(cardId);
							}}
						/>
					</Tooltip>
				) : null}
				{onStart ? (
					<Tooltip content="Start task">
						<Button
							icon={<Play size={14} />}
							variant="ghost"
							size="sm"
							aria-label="Start task"
							onMouseDown={stopEvent}
							onClick={(event) => {
								stopEvent(event);
								onStart(cardId);
							}}
						/>
					</Tooltip>
				) : null}
				<Tooltip content="Move to Trash">
					<Button
						icon={isMoveToTrashLoading ? <Spinner size={13} /> : <Trash2 size={13} />}
						variant="ghost"
						size="sm"
						className="text-status-red hover:text-text-primary"
						disabled={isMoveToTrashLoading}
						aria-label="Move task to trash"
						onMouseDown={stopEvent}
						onClick={(event) => {
							stopEvent(event);
							onMoveToTrash?.(cardId);
						}}
					/>
				</Tooltip>
			</>
		);
	}

	if (columnId === "review") {
		return (
			<>
				{(isSessionRestartable || (isHovered && !isSessionDead)) && onRestartSession ? (
					<Tooltip content="Restart session">
						<Button
							icon={<RotateCw size={12} />}
							variant="ghost"
							size="sm"
							aria-label="Restart agent session"
							onMouseDown={stopEvent}
							onClick={(event) => {
								stopEvent(event);
								onRestartSession(cardId);
							}}
						/>
					</Tooltip>
				) : null}
				<Button
					icon={isMoveToTrashLoading ? <Spinner size={13} /> : <Trash2 size={13} />}
					variant="ghost"
					size="sm"
					disabled={isMoveToTrashLoading}
					aria-label="Move task to trash"
					onMouseDown={stopEvent}
					onClick={(event) => {
						stopEvent(event);
						onMoveToTrash?.(cardId);
					}}
				/>
			</>
		);
	}

	if (columnId === "trash") {
		return (
			<>
				<Tooltip side="bottom" content="Restore task from Trash">
					<Button
						icon={<RotateCcw size={12} />}
						variant="ghost"
						size="sm"
						aria-label="Restore task from trash"
						onMouseDown={stopEvent}
						onClick={(event) => {
							stopEvent(event);
							onRestoreFromTrash?.(cardId);
						}}
					/>
				</Tooltip>
				{onHardDelete ? (
					<Tooltip side="bottom" content="Delete permanently">
						<Button
							icon={<Trash2 size={12} />}
							variant="ghost"
							size="sm"
							className="text-status-red hover:text-status-red"
							aria-label="Delete task permanently"
							onMouseDown={stopEvent}
							onClick={(event) => {
								stopEvent(event);
								onHardDelete?.(cardId);
							}}
						/>
					</Tooltip>
				) : null}
			</>
		);
	}

	return null;
}
