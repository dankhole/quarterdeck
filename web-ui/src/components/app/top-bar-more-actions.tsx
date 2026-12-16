import * as Popover from "@radix-ui/react-popover";
import { Ellipsis } from "lucide-react";
import type { ReactNode } from "react";
import { topBarIconClass } from "@/components/app/top-bar-control-styles";
import { Button } from "@/components/ui/button";

export function TopBarMoreActions({ children }: { children: ReactNode }) {
	return (
		<Popover.Root>
			<Popover.Trigger asChild>
				<Button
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
					aria-label="More toolbar actions"
					align="end"
					sideOffset={4}
					collisionPadding={8}
					className="z-50 flex max-h-(--radix-popover-content-available-height) w-max max-w-[min(320px,var(--radix-popover-content-available-width))] flex-wrap items-center gap-1 overflow-y-auto rounded-md border border-border-bright bg-surface-1 p-2 shadow-lg"
				>
					{children}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
