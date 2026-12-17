import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { ChevronDown } from "lucide-react";
import { REPOSITORY_MENU_CLASS, REPOSITORY_MENU_ITEM_CLASS } from "@/components/git/repository-toolbar-styles";
import { Button } from "@/components/ui/button";

export function WorkFeedbackMenu({
	label,
	busy,
	onNotUseful,
	onShouldHaveShown,
}: {
	label: string;
	busy: boolean;
	onNotUseful: () => void;
	onShouldHaveShown?: () => void;
}) {
	return (
		<DropdownMenu.Root>
			<DropdownMenu.Trigger asChild>
				<Button
					size="sm"
					variant="ghost"
					aria-label={label}
					iconRight={<ChevronDown size={12} aria-hidden="true" />}
				>
					Feedback
				</Button>
			</DropdownMenu.Trigger>
			<DropdownMenu.Portal>
				<DropdownMenu.Content className={REPOSITORY_MENU_CLASS} align="start" sideOffset={4}>
					<DropdownMenu.Item className={REPOSITORY_MENU_ITEM_CLASS} disabled={busy} onSelect={onNotUseful}>
						Not useful
					</DropdownMenu.Item>
					{onShouldHaveShown && (
						<DropdownMenu.Item
							className={REPOSITORY_MENU_ITEM_CLASS}
							disabled={busy}
							onSelect={onShouldHaveShown}
						>
							Should have shown
						</DropdownMenu.Item>
					)}
				</DropdownMenu.Content>
			</DropdownMenu.Portal>
		</DropdownMenu.Root>
	);
}
