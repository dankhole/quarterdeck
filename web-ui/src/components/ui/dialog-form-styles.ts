export const DIALOG_FIELD_LABEL_CLASS = "kb-meta-text block text-[12.5px] font-semibold leading-[19px]";

export const DIALOG_INPUT_CLASS =
	"h-[30px] w-full min-w-0 rounded-md border border-border-bright bg-field px-[9px] text-[13px] text-text-primary focus-visible:outline-2 focus-visible:outline-border-focus disabled:opacity-60";

export const DIALOG_SELECT_TRIGGER_CLASS =
	"flex h-8 w-full min-w-0 cursor-pointer items-center justify-between gap-1.5 rounded-md border border-border-bright bg-field px-2 text-left text-[13px] font-semibold kb-meta-text hover:bg-surface-3 hover:text-text-primary! focus-visible:outline-2 focus-visible:outline-border-focus disabled:cursor-default disabled:opacity-60";

// SearchSelectDropdown uses Button, so override its default raised fill and text states.
export const DIALOG_SELECT_BUTTON_CLASS = `${DIALOG_SELECT_TRIGGER_CLASS} bg-field! hover:bg-surface-3!`;
