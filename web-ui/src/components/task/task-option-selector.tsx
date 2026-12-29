import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown } from "lucide-react";
import { type ReactElement, useId } from "react";

import { SearchSelectDropdown } from "@/components/search-select-dropdown";
import { cn } from "@/components/ui/cn";
import { DIALOG_FIELD_LABEL_CLASS, DIALOG_SELECT_TRIGGER_CLASS } from "@/components/ui/dialog-form-styles";

import { useClassicStyle } from "@/theme/classic-style";
import { ModelAvailability } from "./model-availability";

// Reserve room for provider-qualified names. Stack only when the model and level no longer fit together.
export const TASK_OPTION_GRID =
	"grid grid-cols-2 gap-x-2 gap-y-4 @max-[480px]/task-create:grid-cols-1 @[480px]/task-create:grid-cols-[minmax(21rem,2fr)_minmax(0,1fr)]";

export interface TaskOptionChoice {
	value: string;
	label: string;
	description?: string;
}

/** Labeled dropdown used by the per-agent starting-option pickers in task creation. */
export function TaskOptionSelector({
	label,
	value,
	options,
	disabled,
	searchable = false,
	loadingChoices = false,
	availability,
	onSelect,
	portalContainer,
}: {
	label: string;
	value: string;
	options: TaskOptionChoice[];
	disabled?: boolean;
	searchable?: boolean;
	loadingChoices?: boolean;
	availability?: string | null;
	onSelect: (value: string) => void;
	portalContainer: HTMLElement | null;
}): ReactElement {
	const id = useId();
	const classic = useClassicStyle();
	return (
		<div className="flex min-w-0 items-end gap-1">
			<div className={cn("min-w-0 flex-1", !classic && "kb-floating-field kb-floating-picker relative")}>
				<label htmlFor={id} className={classic ? cn(DIALOG_FIELD_LABEL_CLASS, "mb-1") : "kb-floating-label"}>
					{label}
				</label>
				{searchable ? (
					<SearchSelectDropdown
						id={id}
						ariaLabel={label}
						options={options}
						selectedValue={value}
						onSelect={onSelect}
						disabled={disabled}
						portalContainer={portalContainer}
						placeholder={loadingChoices ? "Loading models…" : "Search models…"}
						noResultsText={loadingChoices ? "Loading models…" : undefined}
						dropdownClassName="min-w-[min(24rem,var(--radix-popover-content-available-width))]"
						buttonClassName={DIALOG_SELECT_TRIGGER_CLASS}
						iconSize={12}
						showSelectedIndicator
						fill
						size="sm"
					/>
				) : (
					<DropdownMenu.Root modal={false}>
						<DropdownMenu.Trigger asChild>
							<button
								id={id}
								type="button"
								aria-label={label}
								disabled={disabled}
								className={DIALOG_SELECT_TRIGGER_CLASS}
							>
								<span className="truncate">
									{options.find((option) => option.value === value)?.label ?? value}
								</span>
								<ChevronDown size={12} className="shrink-0" aria-hidden />
							</button>
						</DropdownMenu.Trigger>
						<DropdownMenu.Portal container={portalContainer}>
							<DropdownMenu.Content
								side="bottom"
								align="start"
								sideOffset={4}
								onCloseAutoFocus={(event) => event.preventDefault()}
								className="z-50 max-h-64 min-w-[min(200px,var(--radix-dropdown-menu-content-available-width))] max-w-[min(340px,var(--radix-dropdown-menu-content-available-width))] overflow-y-auto rounded-md border border-border-bright bg-surface-1 p-1 shadow-lg"
							>
								{options.map((option) => (
									<DropdownMenu.Item
										key={option.value}
										onSelect={() => onSelect(option.value)}
										className="kb-picker-option flex cursor-pointer items-start justify-between gap-3 rounded-sm px-2 py-1.5 text-[12px] text-text-primary outline-none data-[highlighted]:bg-surface-3"
									>
										<span className="min-w-0">
											<span>{option.label}</span>
											{option.description ? (
												<span className="mt-0.5 block text-[11px] text-readable-gray">
													{option.description}
												</span>
											) : null}
										</span>
										{option.value === value ? (
											<Check size={14} className="mt-0.5 shrink-0 text-accent" />
										) : null}
									</DropdownMenu.Item>
								))}
								{loadingChoices ? (
									<DropdownMenu.Label role="status" className="kb-meta-text px-2 py-1.5 text-xs">
										Loading models…
									</DropdownMenu.Label>
								) : null}
							</DropdownMenu.Content>
						</DropdownMenu.Portal>
					</DropdownMenu.Root>
				)}
			</div>
			{availability ? <ModelAvailability message={availability} portalContainer={portalContainer} /> : null}
		</div>
	);
}
