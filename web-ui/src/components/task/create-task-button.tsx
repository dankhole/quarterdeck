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
		<div className="@container/create-task shrink-0 px-2 pt-3 pb-2">
			<Button
				fill
				variant="default"
				className="h-9 pointer-coarse:h-11 justify-start whitespace-nowrap rounded-lg shadow-sm focus-visible:outline-offset-2 focus-visible:outline-border-focus"
				icon={<Plus size={16} className="shrink-0 text-accent" aria-hidden="true" />}
				aria-label="Create task"
				aria-keyshortcuts="Alt+C"
				title="Create task (Alt+C)"
				onClick={onClick}
				disabled={disabled}
			>
				<span className="min-w-0 truncate">Create task</span>
				<Kbd className="ml-auto shrink-0 kb-meta-text @max-[11rem]/create-task:hidden">Alt+C</Kbd>
			</Button>
		</div>
	);
}
