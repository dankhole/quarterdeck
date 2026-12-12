import * as RadixPopover from "@radix-ui/react-popover";
import { Check, ChevronDown } from "lucide-react";
import { useState } from "react";
import {
	topBarActionLabelClass,
	topBarSplitActionClass,
	topBarSplitMenuClass,
} from "@/components/app/top-bar-control-styles";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import type { OpenTargetId, OpenTargetOption } from "@/utils/open-targets";

interface TopBarOpenProjectControlProps {
	options: readonly OpenTargetOption[];
	selectedOptionId: OpenTargetId;
	disabled: boolean;
	loading: boolean;
	onOpen: () => void;
	onSelectOption: (optionId: OpenTargetId) => void;
}

function OpenTargetIcon({ option }: { option: OpenTargetOption }): React.ReactElement {
	return (
		<img
			src={option.iconSrc}
			alt=""
			aria-hidden
			className="block size-3.5 object-contain opacity-90 [filter:brightness(0)_invert(1)]"
		/>
	);
}

export function TopBarOpenProjectControl({
	options,
	selectedOptionId,
	disabled,
	loading,
	onOpen,
	onSelectOption,
}: TopBarOpenProjectControlProps): React.ReactElement | null {
	const [isPopoverOpen, setIsPopoverOpen] = useState(false);
	const selectedOption = options.find((option) => option.id === selectedOptionId) ?? options[0];
	if (!selectedOption) {
		return null;
	}

	return (
		<div className="flex shrink-0">
			<Button
				size="sm"
				variant="ghost"
				icon={loading ? <Spinner size={12} /> : <OpenTargetIcon option={selectedOption} />}
				disabled={disabled}
				onClick={onOpen}
				aria-label={`Open in ${selectedOption.label}`}
				title={`Open in ${selectedOption.label}`}
				className={topBarSplitActionClass}
			>
				<span className={topBarActionLabelClass}>Open</span>
			</Button>
			<RadixPopover.Root open={isPopoverOpen} onOpenChange={setIsPopoverOpen}>
				<RadixPopover.Trigger asChild>
					<Button
						size="sm"
						variant="ghost"
						icon={<ChevronDown size={14} />}
						disabled={disabled}
						aria-label="Select open target"
						title="Select open target"
						className={topBarSplitMenuClass}
					/>
				</RadixPopover.Trigger>
				<RadixPopover.Portal>
					<RadixPopover.Content
						className="z-50 rounded-lg border border-border bg-surface-2 p-1 shadow-xl"
						style={{ animation: "kb-tooltip-show 100ms ease" }}
						sideOffset={5}
						align="end"
					>
						<div className="min-w-[180px]">
							{options.map((option) => {
								const isActive = option.id === selectedOptionId;
								return (
									<button
										type="button"
										key={option.id}
										className={cn(
											"flex w-full items-center gap-2 px-2.5 py-1.5 text-[13px] text-text-primary rounded-md hover:bg-surface-3 text-left cursor-pointer",
											isActive && "bg-surface-3",
										)}
										onClick={() => {
											onSelectOption(option.id);
											setIsPopoverOpen(false);
										}}
									>
										<OpenTargetIcon option={option} />
										<span className="flex-1">{option.label}</span>
										{isActive ? <Check size={14} className="text-text-secondary" /> : null}
									</button>
								);
							})}
						</div>
					</RadixPopover.Content>
				</RadixPopover.Portal>
			</RadixPopover.Root>
		</div>
	);
}
