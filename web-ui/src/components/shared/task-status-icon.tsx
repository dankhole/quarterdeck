import { CircleDashed, CircleX, Eye, LoaderCircle, MessageCircleQuestion, PauseCircle } from "lucide-react";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import { type TaskStatusVisual, taskStatusLabel } from "@/utils/task-status-presentation";

const ICONS = {
	running: LoaderCircle,
	needs_input: MessageCircleQuestion,
	failed: CircleX,
	review: Eye,
	not_started: CircleDashed,
	idle: PauseCircle,
} as const;

const TONES: Record<TaskStatusVisual, string> = {
	running: "text-status-blue",
	needs_input: "text-status-orange",
	failed: "text-status-red",
	review: "text-status-green",
	not_started: "text-text-secondary",
	idle: "text-text-secondary",
};

/**
 * Icon-only task status. The word is the accessible name and tooltip, so the
 * status never depends on color alone. Inside a focusable row or card, pass
 * `tooltip={false}` and expose the label on the row (title or description):
 * the icon itself is not focusable, so keyboard users never see its tooltip.
 */
export function TaskStatusIcon({
	visual,
	label = taskStatusLabel(visual),
	description,
	size = 14,
	toneClassName = TONES[visual],
	tooltip = true,
}: {
	visual: TaskStatusVisual;
	label?: string;
	description?: string;
	size?: number;
	toneClassName?: string;
	tooltip?: boolean;
}): React.ReactElement {
	const Icon = ICONS[visual];
	const icon = (
		<span
			role="img"
			aria-label={label}
			aria-description={description}
			data-task-status={visual}
			className={cn("inline-flex shrink-0 items-center justify-center", toneClassName)}
		>
			<Icon
				size={size}
				aria-hidden="true"
				className={visual === "running" ? "motion-safe:animate-spin" : undefined}
			/>
		</span>
	);
	return tooltip ? <Tooltip content={description ?? label}>{icon}</Tooltip> : icon;
}
