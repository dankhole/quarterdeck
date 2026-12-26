import { Pencil, Pin, PinOff, Play, RotateCcw, RotateCw, TextCursorInput, Trash2 } from "lucide-react";
import type { FocusEvent, MouseEvent, ReactNode } from "react";
import { BoardTaskLinksMenu } from "@/components/integrations/task-links-menu";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import type { BoardCard, BoardColumnId } from "@/types";

export function stopCardActionEvent(event: MouseEvent<HTMLElement>): void {
	event.preventDefault();
	event.stopPropagation();
}

/** Browsers do not scroll a focused control that is already partly visible, which leaves it clipped. */
function revealFocusedAction({ currentTarget: rail, target }: FocusEvent<HTMLElement>): void {
	// Focus inside a portalled menu or dialog also bubbles here through React.
	if (!rail.contains(target)) return;
	const visible = rail.getBoundingClientRect();
	const action = target.getBoundingClientRect();
	if (action.left < visible.left) rail.scrollLeft += action.left - visible.left;
	else if (action.right > visible.right) rail.scrollLeft += action.right - visible.right;
}

/** Hover/focus action row. Narrow cards scroll it instead of wrapping or dropping actions. */
export function CardActionReveal({ children }: { children: ReactNode }): React.ReactElement {
	return (
		<div className="kb-board-card-action-reveal" onFocus={revealFocusedAction}>
			{children}
		</div>
	);
}

export interface BoardCardActionCallbacks {
	onStart?: (taskId: string) => void;
	onEdit?: (taskId: string) => void;
	onRestartSession?: (taskId: string) => void;
	onMoveToTrash?: (taskId: string) => void;
	onRestoreFromTrash?: (taskId: string) => void;
	onHardDelete?: (taskId: string) => void;
	onTogglePin?: (taskId: string) => void;
}

export function TaskAction({
	label,
	tooltip = label,
	icon,
	onClick,
	disabled,
	keepFocusableWhenDisabled = false,
	className,
}: {
	label: string;
	tooltip?: string;
	icon: ReactNode;
	onClick?: () => void;
	disabled?: boolean;
	keepFocusableWhenDisabled?: boolean;
	className?: string;
}): React.ReactElement {
	return (
		<Tooltip content={tooltip}>
			<Button
				icon={icon}
				variant="ghost"
				size="sm"
				aria-label={label}
				className={cn("[&>svg]:shrink-0 size-6! px-0!", className ?? "text-card-icon!")}
				disabled={disabled && !keepFocusableWhenDisabled}
				aria-disabled={disabled && keepFocusableWhenDisabled ? true : undefined}
				onMouseDown={stopCardActionEvent}
				onDoubleClick={stopCardActionEvent}
				onClick={(event) => {
					stopCardActionEvent(event);
					if (!disabled) onClick?.();
				}}
			/>
		</Tooltip>
	);
}

export function EditTaskTitleAction({ onClick }: { onClick: () => void }): React.ReactElement {
	return (
		<TaskAction
			label="Edit title"
			tooltip="Rename task"
			icon={<TextCursorInput size={14} aria-hidden="true" />}
			onClick={onClick}
		/>
	);
}

export function PinTaskAction({
	inTrash = false,
	onClick,
}: {
	inTrash?: boolean;
	onClick: () => void;
}): React.ReactElement {
	return (
		<TaskAction
			label={inTrash ? "Pin task in trash" : "Pin task to top"}
			tooltip={inTrash ? "Keep in Trash" : "Pin to top"}
			icon={<Pin size={14} aria-hidden="true" />}
			className="kb-task-pin-action text-card-icon!"
			onClick={onClick}
		/>
	);
}

export function MoveToTrashAction({
	force,
	loading,
	onClick,
}: {
	force: boolean;
	loading: boolean;
	onClick: () => void;
}): React.ReactElement {
	return (
		<TaskAction
			label={force ? "Force move task to trash" : "Move task to trash"}
			tooltip={force ? "Force trash task" : "Move to Trash"}
			icon={loading ? <Spinner size={14} /> : <Trash2 size={14} aria-hidden="true" />}
			disabled={loading}
			className="not-first:ml-1 text-card-error-icon! hover:text-text-primary!"
			onClick={onClick}
		/>
	);
}

export function RestartSessionAction({
	cardId,
	onRestartSession,
	force,
	failed,
	tray = false,
	disabled,
}: {
	cardId: string;
	onRestartSession: (taskId: string) => void;
	force?: boolean;
	failed?: boolean;
	tray?: boolean;
	disabled?: boolean;
}): React.ReactElement {
	return (
		<TaskAction
			label={failed ? "Restart" : force ? "Force restart agent session" : "Restart agent session"}
			tooltip={
				failed && disabled ? "Restart available in a moment" : force ? "Force restart session" : "Restart session"
			}
			keepFocusableWhenDisabled={failed}
			icon={<RotateCw size={14} aria-hidden="true" />}
			className={
				failed
					? cn(
							tray ? "relative inset-0" : "absolute inset-[-4px]",
							"text-text-primary! hover:bg-transparent! hover:text-readable-status-blue! focus-visible:text-readable-status-blue! aria-disabled:cursor-default aria-disabled:text-card-icon! aria-disabled:hover:text-card-icon! aria-disabled:focus-visible:text-card-icon!",
						)
					: force
						? "text-status-orange hover:text-text-primary"
						: undefined
			}
			disabled={disabled}
			onClick={() => onRestartSession(cardId)}
		/>
	);
}

export function StartTaskAction({
	cardId,
	onStart,
}: {
	cardId: string;
	onStart: NonNullable<BoardCardActionCallbacks["onStart"]>;
}): React.ReactElement {
	return (
		<TaskAction label="Start task" icon={<Play size={14} aria-hidden="true" />} onClick={() => onStart(cardId)} />
	);
}

export function BoardCardActions({
	card,
	columnId,
	compact = false,
	isSessionDead,
	isMoveToTrashLoading,
	isEditingTitle,
	restartAction,
	startAction,
	classicSidebar = false,
	richTray = false,
	onEditTitle,
	onEditPrompt,
	onMoveToTrash,
	onRestoreFromTrash,
	onHardDelete,
	onTogglePin,
}: {
	card: BoardCard;
	columnId: BoardColumnId;
	compact?: boolean;
	isSessionDead: boolean;
	isMoveToTrashLoading: boolean;
	isEditingTitle: boolean;
	restartAction?: ReactNode;
	startAction?: ReactNode;
	classicSidebar?: boolean;
	richTray?: boolean;
	onEditTitle?: () => void;
	onEditPrompt?: BoardCardActionCallbacks["onEdit"];
} & Omit<BoardCardActionCallbacks, "onStart" | "onEdit" | "onRestartSession">): React.ReactElement {
	const { id, pinned } = card;
	const isTrash = columnId === "trash";
	const force = columnId === "in_progress" && !isSessionDead;
	return (
		<div
			className="kb-board-card-actions ml-auto flex min-w-0 max-w-full flex-wrap items-center justify-end [&>*]:shrink-0"
			data-board-card-action-rail
		>
			{!isEditingTitle && !isTrash && onEditTitle && <EditTaskTitleAction onClick={onEditTitle} />}
			{!isEditingTitle && onEditPrompt && (
				<TaskAction
					label="Edit prompt"
					icon={<Pencil size={14} aria-hidden="true" />}
					className={classicSidebar ? "kb-classic-sidebar-secondary text-card-icon!" : undefined}
					onClick={() => onEditPrompt(id)}
				/>
			)}
			{(!compact || classicSidebar) && !isEditingTitle && !isTrash && <BoardTaskLinksMenu card={card} />}
			{!isEditingTitle && !pinned && onTogglePin && (
				<PinTaskAction inTrash={isTrash} onClick={() => onTogglePin(id)} />
			)}
			{!isEditingTitle && richTray && pinned && onTogglePin && (
				<TaskAction
					label="Unpin task"
					tooltip="Unpin"
					icon={<PinOff size={14} aria-hidden="true" />}
					onClick={() => onTogglePin(id)}
				/>
			)}
			{restartAction}
			{startAction}
			{!isTrash && (onMoveToTrash || isMoveToTrashLoading) && (
				<MoveToTrashAction force={force} loading={isMoveToTrashLoading} onClick={() => onMoveToTrash?.(id)} />
			)}
			{isTrash && onRestoreFromTrash && (
				<TaskAction
					label="Restore task from trash"
					tooltip="Restore task from Trash"
					icon={<RotateCcw size={14} aria-hidden="true" />}
					onClick={() => onRestoreFromTrash(id)}
				/>
			)}
			{!compact && isTrash && !pinned && onHardDelete && (
				<TaskAction
					label="Delete task permanently"
					tooltip="Delete permanently"
					icon={<Trash2 size={14} aria-hidden="true" />}
					className="ml-1 text-card-error-icon! hover:text-readable-status-red!"
					onClick={() => onHardDelete(id)}
				/>
			)}
		</div>
	);
}
