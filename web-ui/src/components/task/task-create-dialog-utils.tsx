import { ArrowBigUp, Command, CornerDownLeft } from "lucide-react";
import type { CSSProperties, ReactElement } from "react";

export const DIALOG_STYLE: CSSProperties = {
	width: "944px",
	minWidth: "min(400px, calc(100vw - 48px))",
	minHeight: "min(480px, 90dvh)",
	maxWidth: "calc(100vw - 48px)",
	maxHeight: "90dvh",
};

export type TaskCreateStartAction = "start" | "start_and_open";

export const DEFAULT_PRIMARY_START_ACTION: TaskCreateStartAction = "start";

export function normalizeStoredTaskCreateStartAction(value: string): TaskCreateStartAction | null {
	if (value === "start" || value === "start_and_open") {
		return value;
	}
	return null;
}

export function ButtonShortcut({ includeShift = false }: { includeShift?: boolean }): ReactElement {
	return (
		<span className="inline-flex items-center gap-0.5 ml-1.5" aria-hidden>
			<Command size={12} />
			{includeShift ? <ArrowBigUp size={12} /> : null}
			<CornerDownLeft size={12} />
		</span>
	);
}
