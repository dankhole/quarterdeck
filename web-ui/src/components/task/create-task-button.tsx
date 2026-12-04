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
		<div className="shrink-0 px-2 pt-3 pb-2">
			<Button
				fill
				className="h-11 rounded-lg shadow-sm"
				icon={<Plus size={16} className="text-accent" />}
				aria-label="Create task"
				aria-keyshortcuts="Alt+C"
				onClick={onClick}
				disabled={disabled}
			>
				Create task <Kbd className="ml-auto">Alt+C</Kbd>
			</Button>
		</div>
	);
}
