import * as Popover from "@radix-ui/react-popover";
import { Info } from "lucide-react";
import { useId, useState } from "react";

export function ModelAvailability({
	message,
	portalContainer,
}: {
	message: string;
	portalContainer: HTMLElement | null;
}) {
	const descriptionId = useId();
	const [mode, setMode] = useState<"closed" | "hover" | "focus" | "pinned">("closed");
	return (
		<Popover.Root modal={false} open={mode !== "closed"} onOpenChange={(open) => setMode(open ? "pinned" : "closed")}>
			<span role="status" className="sr-only" id={descriptionId}>
				{message}
			</span>
			<Popover.Trigger asChild>
				<button
					type="button"
					aria-label="Starting model availability"
					aria-describedby={descriptionId}
					className="grid h-(--qd-field-height) w-6 shrink-0 cursor-pointer place-items-center rounded-sm text-readable-status-red! focus-visible:outline-2 focus-visible:outline-border-focus pointer-coarse:w-11"
					onPointerEnter={(event) => {
						if (event.pointerType !== "touch" && mode === "closed") setMode("hover");
					}}
					onPointerLeave={() => {
						if (mode === "hover") setMode("closed");
					}}
					onFocus={() => {
						if (mode !== "pinned") setMode("focus");
					}}
					onBlur={() => setMode("closed")}
					onClick={(event) => {
						// A click pins a preview instead of immediately dismissing it.
						event.preventDefault();
						setMode(mode === "pinned" ? "closed" : "pinned");
					}}
				>
					<Info size={15} aria-hidden />
				</button>
			</Popover.Trigger>
			<Popover.Portal container={portalContainer}>
				<Popover.Content
					aria-label="Model availability"
					side="top"
					sideOffset={4}
					collisionPadding={8}
					className="z-50 max-w-72 rounded-md border border-border-bright bg-surface-1 px-3 py-2 text-xs text-text-primary shadow-lg"
					onOpenAutoFocus={(event) => event.preventDefault()}
					onCloseAutoFocus={(event) => event.preventDefault()}
				>
					{message}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
