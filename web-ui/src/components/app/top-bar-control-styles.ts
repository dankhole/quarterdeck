const topBarIconBaseClass = "min-h-6 min-w-6 shrink-0 border-0 text-top-bar-icon [&>svg]:shrink-0";
export const topBarIconClass = `${topBarIconBaseClass} size-6 px-0`;
export const topBarSyncClass = topBarIconClass;
export const topBarMoreActionClass =
	"basis-full shrink-0 justify-start whitespace-nowrap text-[13px] text-text-primary! [&>svg]:shrink-0 [&>svg]:text-top-bar-icon";
export const topBarActionClass =
	"shrink-0 whitespace-nowrap px-2.5 text-[13px] font-normal @max-[1000px]/top-bar:px-[7px] @max-[640px]/top-bar:w-7 @max-[640px]/top-bar:px-0 [&>svg]:shrink-0";
// These controls also use the shared Button ghost variant, whose transparent fill otherwise wins.
export const topBarControlFillClass = "bg-top-bar-control! hover:bg-top-bar-control-hover!";
export const topBarOutlineActionClass = `kb-top-bar-action ${topBarActionClass} ${topBarControlFillClass} h-[30px] border-border! text-text-primary!`;
export const topBarSplitActionClass = `${topBarOutlineActionClass} max-w-28 rounded-r-none border-r-0`;
export const topBarSplitMenuClass = `kb-top-bar-action-menu ${topBarControlFillClass} h-[30px] min-w-6 shrink-0 aspect-auto! rounded-l-none border-border! px-[5px] text-top-bar-icon hover:border-border! hover:text-text-primary @max-[1000px]/top-bar:px-[3px]`;
export const topBarActionLabelClass = "min-w-0 truncate @max-[640px]/top-bar:sr-only";
