import { cn } from "@/components/ui/cn";
import { columnIndicatorColors } from "@/data/column-colors";
import type { BoardColumnId } from "@/types";

export function ColumnIndicator({ columnId }: { columnId: BoardColumnId }): React.ReactElement {
	return (
		<span
			aria-hidden="true"
			data-column-indicator={columnId}
			className={cn("size-[9px] shrink-0 rounded-full", columnIndicatorColors[columnId])}
		/>
	);
}
