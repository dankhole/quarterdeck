import * as Popover from "@radix-ui/react-popover";
import { ArrowLeft, Ellipsis, Gauge } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { TaskUsageControl, type TaskUsageControlProps } from "@/components/app/task-usage-control";
import { topBarIconClass, topBarMoreActionClass } from "@/components/app/top-bar-control-styles";
import { Button } from "@/components/ui/button";

export function TopBarMoreActions({
	children,
	usage,
	triggerRef,
}: {
	children: ReactNode;
	usage?: TaskUsageControlProps | null;
	triggerRef?: React.Ref<HTMLButtonElement>;
}) {
	// Never carry the reader or Codex quota consent into another task, launch or view.
	const scope = usage
		? JSON.stringify([
				usage.projectId,
				usage.taskId,
				usage.taskCreatedAt,
				usage.sessionInstanceId,
				usage.agent,
				usage.mainView,
			])
		: null;
	const [openScope, setOpenScope] = useState<string | null>(null);
	const showingUsage = openScope !== null && openScope === scope;
	const actions = useRef<HTMLDivElement>(null);
	const usageButton = useRef<HTMLButtonElement>(null);
	const backButton = useRef<HTMLButtonElement>(null);
	const wasShowingUsage = useRef(false);
	useLayoutEffect(() => {
		if (showingUsage) backButton.current?.focus();
		else if (wasShowingUsage.current) {
			setOpenScope(null);
			const next = usageButton.current ?? actions.current?.querySelector<HTMLButtonElement>("button:enabled");
			next?.focus();
		}
		wasShowingUsage.current = showingUsage;
	}, [showingUsage]);

	return (
		<Popover.Root
			onOpenChange={(open) => {
				if (!open) setOpenScope(null);
			}}
		>
			<Popover.Trigger asChild>
				<Button
					ref={triggerRef}
					variant="ghost"
					size="sm"
					icon={<Ellipsis size={16} />}
					aria-label="More toolbar actions"
					title="More toolbar actions"
					className={`${topBarIconClass} aria-expanded:bg-surface-3 aria-expanded:text-text-primary`}
				/>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content
					ref={actions}
					aria-label={showingUsage ? "Usage" : "More toolbar actions"}
					align="end"
					sideOffset={4}
					collisionPadding={8}
					onEscapeKeyDown={(event) => {
						if (showingUsage) {
							event.preventDefault();
							setOpenScope(null);
						}
					}}
					className="z-50 flex max-h-(--radix-popover-content-available-height) w-80 max-w-(--radix-popover-content-available-width) flex-wrap items-center gap-1 overflow-y-auto rounded-md border border-border-bright bg-surface-1 p-2 shadow-lg"
				>
					{showingUsage && usage ? (
						<div className="w-full p-1 text-text-primary tabular-nums">
							<div className="mb-3 flex items-center gap-2">
								<Button
									ref={backButton}
									variant="ghost"
									size="sm"
									icon={<ArrowLeft size={16} />}
									aria-label="Close usage"
									title="Back to toolbar actions"
									onClick={() => setOpenScope(null)}
								/>
								<h2 className="text-sm font-ui">Usage</h2>
							</div>
							<TaskUsageControl {...usage} />
						</div>
					) : (
						<>
							{children}
							{usage && (
								<Button
									ref={usageButton}
									variant="ghost"
									size="sm"
									icon={<Gauge size={16} aria-hidden="true" />}
									aria-label="Usage"
									className={topBarMoreActionClass}
									onClick={() => setOpenScope(scope)}
								>
									Usage
								</Button>
							)}
						</>
					)}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
