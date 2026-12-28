import { GitBranch, Pin } from "lucide-react";
import type { CSSProperties, ReactElement } from "react";

import {
	BRANCH_DROPDOWN_CLASS_NAME,
	BRANCH_TOOLTIP_CLASS_NAME,
	getBranchFolderPath,
} from "@/components/git/branch-dropdown-presentation";
import { SearchSelectDropdown, type SearchSelectOption } from "@/components/search-select-dropdown";

export type BranchSelectOption = SearchSelectOption;

const getBranchPath = (option: BranchSelectOption): readonly string[] => getBranchFolderPath(option.value);

/**
 * Simple branch select dropdown for choosing a branch by name, used in task
 * creation and editing flows. Wraps the
 * generic SearchSelectDropdown with a git branch icon.
 *
 * For the full-featured branch picker with local/remote grouping, checkout
 * actions, and worktree-locked indicators, use BranchSelectorPopover instead.
 */
export function BranchSelectDropdown({
	options,
	selectedValue,
	onSelect,
	id,
	ariaLabel,
	disabled = false,
	fill = false,
	size,
	buttonText,
	buttonClassName,
	buttonStyle,
	iconSize,
	emptyText = "No branches detected",
	noResultsText = "No matching branches",
	showSelectedIndicator = false,
	dropdownStyle,
	menuStyle,
	onPopoverOpenChange,
	portalContainer,
	defaultValue,
	onSetDefault,
	groupBranchesByFolder = false,
	ghostUntilOpen = false,
}: {
	options: readonly BranchSelectOption[];
	groupBranchesByFolder?: boolean;
	selectedValue?: string | null;
	onSelect: (value: string) => void;
	id?: string;
	ariaLabel?: string;
	disabled?: boolean;
	fill?: boolean;
	size?: "sm" | "md";
	buttonText?: string;
	buttonClassName?: string;
	buttonStyle?: CSSProperties;
	iconSize?: number;
	emptyText?: string;
	noResultsText?: string;
	showSelectedIndicator?: boolean;
	dropdownStyle?: CSSProperties;
	menuStyle?: CSSProperties;
	onPopoverOpenChange?: (isOpen: boolean) => void;
	portalContainer?: HTMLElement | null;
	/** The branch currently set as the default base ref. */
	defaultValue?: string | null;
	/** Called when the user pins/unpins a branch as the default. Null means clear. */
	onSetDefault?: (value: string | null) => void;
	/** When true the trigger renders as a ghost until the popover opens. */
	ghostUntilOpen?: boolean;
}): ReactElement {
	const resolvedIconSize = typeof iconSize === "number" ? iconSize : 14;

	const getOptionAction = onSetDefault
		? (option: BranchSelectOption) => {
				const isDefault = option.value === defaultValue;
				return {
					label: isDefault
						? `Clear ${option.value} as default base ref`
						: `Set ${option.value} as default base ref`,
					tooltip: isDefault ? "Clear default base ref" : "Set as default base ref",
					icon: (
						<Pin size={12} className={isDefault ? "fill-current text-accent" : undefined} aria-hidden="true" />
					),
					onClick: () => onSetDefault(isDefault ? null : option.value),
					alwaysVisible: isDefault,
				};
			}
		: undefined;

	return (
		<SearchSelectDropdown
			options={options}
			getOptionPath={groupBranchesByFolder ? getBranchPath : undefined}
			selectedValue={selectedValue}
			onSelect={onSelect}
			id={id}
			ariaLabel={ariaLabel}
			icon={<GitBranch size={resolvedIconSize} />}
			disabled={disabled}
			fill={fill}
			size={size}
			buttonText={buttonText}
			buttonClassName={buttonClassName}
			buttonStyle={buttonStyle}
			iconSize={iconSize}
			emptyText={emptyText}
			noResultsText={noResultsText}
			showSelectedIndicator={showSelectedIndicator}
			matchTargetWidth={false}
			dropdownClassName={BRANCH_DROPDOWN_CLASS_NAME}
			dropdownStyle={dropdownStyle}
			menuStyle={menuStyle}
			onPopoverOpenChange={onPopoverOpenChange}
			portalContainer={portalContainer}
			getOptionAction={getOptionAction}
			renderOptionTooltip={(option) => <span className={BRANCH_TOOLTIP_CLASS_NAME}>{option.value}</span>}
			buttonTooltip={selectedValue ? <span className={BRANCH_TOOLTIP_CLASS_NAME}>{selectedValue}</span> : undefined}
			ghostUntilOpen={ghostUntilOpen}
		/>
	);
}
