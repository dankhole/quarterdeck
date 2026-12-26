import { DEFAULT_PRIMARY_START_ACTION, type TaskCreateStartAction } from "@/components/task/task-create-dialog-utils";

interface TaskCreateDialogCopy {
	primaryStartLabel: string;
	primaryStartIncludesShift: boolean;
	secondaryStartAction: TaskCreateStartAction;
	secondaryStartLabel: string;
	secondaryStartIncludesShift: boolean;
}

export function resolveEffectivePrimaryStartAction(
	primaryStartAction: TaskCreateStartAction,
	hasStartAndOpenAction: boolean,
): TaskCreateStartAction {
	if (!hasStartAndOpenAction && primaryStartAction === "start_and_open") {
		return DEFAULT_PRIMARY_START_ACTION;
	}
	return primaryStartAction;
}

export function resolveTaskCreateDialogCopy(primaryStartAction: TaskCreateStartAction): TaskCreateDialogCopy {
	const secondaryStartAction = primaryStartAction === "start" ? "start_and_open" : "start";
	return {
		primaryStartLabel: primaryStartAction === "start" ? "Start task" : "Start and open",
		primaryStartIncludesShift: primaryStartAction === "start_and_open",
		secondaryStartAction,
		secondaryStartLabel: secondaryStartAction === "start" ? "Start task" : "Start and open",
		secondaryStartIncludesShift: secondaryStartAction === "start_and_open",
	};
}
