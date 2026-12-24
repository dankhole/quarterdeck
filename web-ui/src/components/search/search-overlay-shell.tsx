import * as RadixDialog from "@radix-ui/react-dialog";
import { Search, X } from "lucide-react";
import { type ReactNode, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";

export const SEARCH_INPUT_CLASS =
	"h-8 min-w-0 flex-1 rounded-sm border-b border-transparent bg-transparent text-base text-search-text placeholder:text-search-text-secondary focus-visible:border-search-border-focus focus-visible:outline-none";
export const SEARCH_COLUMNS_CLASS =
	"grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] min-[720px]:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]";
export const SEARCH_RESULTS_CLASS = "min-h-0 min-w-0 overflow-y-auto bg-panel p-1.5";
export const SEARCH_RESULT_CLASS =
	"flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-[5px] px-2 py-1 text-left hover:bg-search-hover hover:text-search-text-hover focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus aria-selected:bg-search-selected aria-selected:text-search-selected-text aria-selected:hover:bg-search-selected-hover aria-selected:hover:text-search-selected-text";
const SEARCH_KEY_CLASS = "h-[17px] min-w-0 border-search-border bg-search-input! px-[5px] text-search-text-secondary!";

export function SearchOverlayShell({
	title,
	workspaceLabel,
	query,
	filters,
	summary,
	children,
	opener,
	onDismiss,
}: {
	title: string;
	workspaceLabel: string;
	query: ReactNode;
	filters?: ReactNode;
	summary?: ReactNode;
	children: ReactNode;
	opener?: HTMLElement;
	onDismiss: () => void;
}): React.ReactElement {
	const openerRef = useRef<HTMLElement | null>(null);

	return (
		<RadixDialog.Root open onOpenChange={(open) => !open && onDismiss()}>
			<RadixDialog.Overlay className="fixed inset-0 z-50 bg-scrim" />
			<RadixDialog.Content
				onOpenAutoFocus={() => {
					const active = document.activeElement;
					openerRef.current =
						opener ?? (active instanceof HTMLElement && active !== document.body ? active : null);
				}}
				onCloseAutoFocus={(event) => {
					if (document.activeElement === document.body) openerRef.current?.focus({ preventScroll: true });
					event.preventDefault();
				}}
				className="fixed inset-0 z-50 m-auto flex h-[calc(100dvh-40px)] w-[calc(100%-24px)] flex-col overflow-hidden rounded-xl border border-search-border bg-panel shadow-2xl focus:outline-none sm:top-10 sm:bottom-auto sm:my-0 sm:h-[calc(100dvh-120px)] sm:w-[calc(100%-64px)]"
			>
				<div className="flex min-w-0 shrink-0 items-baseline gap-2 px-3 pt-2.5 text-xs text-search-text-secondary">
					<RadixDialog.Title className="shrink-0 font-semibold text-search-text">{title}</RadixDialog.Title>
					<span aria-hidden="true">·</span>
					<RadixDialog.Description className="truncate" title={workspaceLabel}>
						{workspaceLabel}
					</RadixDialog.Description>
				</div>
				<div className="flex shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-search-border px-3 pt-1 pb-2">
					<Search aria-hidden size={15} className="shrink-0 text-search-text-secondary" />
					{query}
					<RadixDialog.Close asChild>
						<Button
							size="sm"
							variant="ghost"
							icon={<X size={14} />}
							aria-label="Close search"
							title="Close search"
							className="ml-auto shrink-0 text-search-text-secondary! hover:bg-search-hover! hover:text-search-text! sm:order-last"
						/>
					</RadixDialog.Close>
					{filters ? <div className="flex w-full flex-wrap items-center gap-2.5 sm:w-auto">{filters}</div> : null}
				</div>
				{children}
				<div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-search-border px-3 py-[7px] text-xs text-search-text-secondary">
					<div role="status" className="mr-auto">
						{summary}
					</div>
					<span>
						<Kbd className={SEARCH_KEY_CLASS}>↑</Kbd> <Kbd className={SEARCH_KEY_CLASS}>↓</Kbd> select
					</span>
					<span>
						<Kbd className={SEARCH_KEY_CLASS}>↵</Kbd> open
					</span>
					<span>
						<Kbd className={SEARCH_KEY_CLASS}>Esc</Kbd> close
					</span>
				</div>
			</RadixDialog.Content>
		</RadixDialog.Root>
	);
}
