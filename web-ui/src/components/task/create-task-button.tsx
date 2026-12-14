import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";

export function CreateTaskButton({
	onClick,
	disabled = false,
}: {
	onClick: () => void;
	disabled?: boolean;
}): React.ReactElement {
	return (
		<div className="kb-sidebar-header @container/create-task shrink-0 px-2.5 pt-2.5 pb-1">
			<Button
				fill
				variant="default"
				className="h-[34px] justify-start whitespace-nowrap rounded-[7px] px-[9px] text-[13.5px] focus-visible:outline-offset-2 focus-visible:outline-border-focus"
				icon={<Plus size={16} className="shrink-0" aria-hidden="true" />}
				aria-label="Create task"
				aria-keyshortcuts="Alt+C"
				title="Create task (Alt+C)"
				onClick={onClick}
				disabled={disabled}
			>
				<span className="min-w-0 truncate">Create task</span>
				<Kbd className="ml-auto h-[17px] shrink-0 border-border-bright px-[5px] kb-meta-text @max-[9rem]/create-task:hidden">
					Alt C
				</Kbd>
			</Button>
		</div>
	);
}
