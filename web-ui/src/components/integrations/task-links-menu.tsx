import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Link2 } from "lucide-react";
import { type Dispatch, type SetStateAction, useContext, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { applyLinkChange } from "@/hooks/integrations/task-integration-links";
import type { IntegrationLinkKind, TaskLinkChange } from "@/hooks/integrations/use-link-task-dialog";
import { ProjectNavigationContext, ProjectSyncContext } from "@/providers/project-provider";
import type { BoardCard, BoardData } from "@/types";
import { LinkTaskDialog } from "./link-task-dialog";

const itemClassName = "cursor-default rounded-sm px-2 py-1.5 text-sm outline-none data-highlighted:bg-surface-3";
const kinds = ["pull_request", "jira"] as const;

export function TaskLinkMenuItems({
	name,
	linked,
	onLink,
	onUnlink,
}: {
	name: string;
	linked: boolean;
	onLink: () => void;
	onUnlink: () => void;
}): React.ReactElement {
	return (
		<>
			<DropdownMenu.Item className={itemClassName} onSelect={onLink}>
				{linked ? `Replace ${name}` : `Link ${name}`}
			</DropdownMenu.Item>
			{linked && (
				<DropdownMenu.Item className={itemClassName} onSelect={onUnlink}>
					Unlink {name}
				</DropdownMenu.Item>
			)}
		</>
	);
}

/** Task links are board state; these actions do not require a Git checkout. */
export function BoardTaskLinksMenu({ card }: { card: BoardCard }): React.ReactElement | null {
	const navigation = useContext(ProjectNavigationContext);
	const sync = useContext(ProjectSyncContext);
	const projectId = navigation?.currentProjectId;
	if (
		!projectId ||
		sync?.boardProjectId !== projectId ||
		navigation.currentProjectAvailability?.status === "unavailable"
	)
		return null;
	return (
		<TaskLinksMenu
			key={JSON.stringify([projectId, card.id, card.createdAt])}
			card={card}
			projectId={projectId}
			setBoard={sync.setBoard}
		/>
	);
}

export function TaskLinksMenu({
	card,
	projectId,
	setBoard,
}: {
	card: BoardCard;
	projectId: string;
	setBoard: Dispatch<SetStateAction<BoardData>>;
}) {
	const [dialog, setDialog] = useState<IntegrationLinkKind | null>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const linkFor = (kind: IntegrationLinkKind) => (kind === "pull_request" ? card.pullRequestLink : card.jiraLink);
	const changeLink = (change: TaskLinkChange) => {
		setBoard((board) => applyLinkChange(board, card, change));
		setDialog(null);
	};
	const prior = dialog && linkFor(dialog);
	return (
		<>
			<DropdownMenu.Root modal={false}>
				<DropdownMenu.Trigger asChild>
					<Button
						ref={trigger}
						size="sm"
						variant="ghost"
						icon={<Link2 size={14} aria-hidden="true" />}
						className="size-6! px-0! text-card-icon! [&>svg]:shrink-0"
						aria-label="Manage task links"
						title="Manage task links"
						onPointerDown={(event) => event.stopPropagation()}
						onMouseDown={(event) => event.stopPropagation()}
						onClick={(event) => event.stopPropagation()}
						onDoubleClick={(event) => event.stopPropagation()}
						onKeyDown={(event) => event.stopPropagation()}
					/>
				</DropdownMenu.Trigger>
				<DropdownMenu.Portal>
					<DropdownMenu.Content
						align="end"
						sideOffset={4}
						className="z-50 min-w-40 rounded-md border border-border-bright bg-surface-1 p-1 shadow-lg"
						onCloseAutoFocus={(event) => {
							if (dialog) event.preventDefault();
						}}
					>
						{kinds.map((kind) => {
							const name = kind === "pull_request" ? "pull request" : "Jira issue";
							const link = linkFor(kind);
							return (
								<DropdownMenu.Group key={kind}>
									<TaskLinkMenuItems
										name={name}
										linked={Boolean(link)}
										onLink={() => setDialog(kind)}
										onUnlink={() => changeLink({ kind, value: null })}
									/>
								</DropdownMenu.Group>
							);
						})}
					</DropdownMenu.Content>
				</DropdownMenu.Portal>
			</DropdownMenu.Root>
			{dialog && (
				<LinkTaskDialog
					key={JSON.stringify([dialog, prior?.linkId])}
					projectId={projectId}
					kind={dialog}
					replacing={!!prior}
					onConfirm={changeLink}
					onClose={() => setDialog(null)}
					returnFocusTo={() => trigger.current}
				/>
			)}
		</>
	);
}
