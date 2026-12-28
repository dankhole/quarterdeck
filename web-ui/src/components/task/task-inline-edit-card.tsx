import { ArrowBigUp, Command, CornerDownLeft } from "lucide-react";
import { type Dispatch, type ReactElement, type SetStateAction, useState } from "react";
import { useHotkeys } from "react-hotkeys-hook";

import { BranchSelectDropdown, type BranchSelectOption } from "@/components/git/branch-select-dropdown";
import { TaskPromptComposer } from "@/components/task/task-prompt-composer";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { DIALOG_SELECT_TRIGGER_CLASS } from "@/components/ui/dialog-form-styles";
import { useClassicStyle } from "@/theme/classic-style";
import type { TaskImage } from "@/types";
import { pasteShortcutLabel } from "@/utils/platform";
import { useMeasure } from "@/utils/react-use";

const COMPACT_ACTIONS_WIDTH_THRESHOLD_PX = 280;

function ButtonShortcut({ includeShift = false }: { includeShift?: boolean }): ReactElement {
	return (
		<span
			style={{
				display: "inline-flex",
				alignItems: "center",
				gap: 2,
				marginLeft: 6,
			}}
			aria-hidden
		>
			<Command size={12} />
			{includeShift ? <ArrowBigUp size={12} /> : null}
			<CornerDownLeft size={12} />
		</span>
	);
}

export function TaskInlineEditCard({
	prompt,
	onPromptChange,
	images,
	onImagesChange,
	onSave,
	onSaveAndStart,
	onCancel,
	projectId,
	branchRef = "",
	branchOptions = [],
	groupBranchesByFolder = false,
	onBranchRefChange,
	defaultBaseRef,
	onSetDefaultBaseRef,
	enabled = true,
	idPrefix = "inline-task",
}: {
	prompt: string;
	onPromptChange: (value: string) => void;
	images?: TaskImage[];
	onImagesChange?: Dispatch<SetStateAction<TaskImage[]>>;
	onSave: () => void;
	onSaveAndStart?: () => void;
	onCancel?: () => void;
	projectId: string | null;
	branchRef?: string;
	branchOptions?: BranchSelectOption[];
	groupBranchesByFolder?: boolean;
	onBranchRefChange?: (value: string) => void;
	defaultBaseRef?: string;
	onSetDefaultBaseRef?: (value: string | null) => void;
	enabled?: boolean;
	idPrefix?: string;
}): ReactElement {
	const classic = useClassicStyle();
	const promptId = `${idPrefix}-prompt-input`;
	const branchSelectId = `${idPrefix}-branch-select`;
	const [imageReadsPending, setImageReadsPending] = useState(false);
	const actionDisabled = !prompt.trim() || imageReadsPending;
	const [measureRef, cardRect] = useMeasure<HTMLDivElement>();
	const isCompactActions = cardRect.width > 0 && cardRect.width < COMPACT_ACTIONS_WIDTH_THRESHOLD_PX;
	const cancelLabel = isCompactActions ? "Cancel" : "Cancel (esc)";

	useHotkeys(
		"escape",
		(event) => {
			if (!onCancel) {
				return;
			}
			if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
				return;
			}
			onCancel();
		},
		{
			enabled: enabled && Boolean(onCancel),
			enableOnFormTags: true,
			enableOnContentEditable: true,
			ignoreEventWhen: (event) => event.defaultPrevented,
			preventDefault: true,
		},
		[enabled, onCancel],
	);

	return (
		<div
			ref={measureRef}
			className={cn(
				"rounded-md border border-border-bright bg-surface-2 p-3",
				!classic && "[--qd-field-surround:var(--color-surface-2)]",
			)}
			style={{ flexShrink: 0, fontSize: 12 }}
		>
			<div>
				<TaskPromptComposer
					key={promptId}
					id={promptId}
					floatingLabel={classic ? undefined : "Instructions"}
					value={prompt}
					onValueChange={onPromptChange}
					images={images}
					onImagesChange={onImagesChange}
					onImageReadsPendingChange={setImageReadsPending}
					onSubmit={actionDisabled ? undefined : onSave}
					onShiftSubmit={actionDisabled ? undefined : onSaveAndStart}
					onEscape={onCancel}
					placeholder="Describe the task..."
					enabled={enabled}
					autoFocus
					projectId={projectId}
					showAttachImageButton={false}
				/>
				<p className="text-[11px] text-readable-gray mt-1 mb-0">
					Use <code className="rounded bg-surface-3 px-1 py-px font-mono text-[11px]">@file</code> to reference
					files. Drag and drop or{" "}
					<code className="rounded bg-surface-3 px-1 py-px font-mono text-[11px]">{pasteShortcutLabel}</code> to
					add images.
				</p>
			</div>

			{onBranchRefChange ? (
				<div className={cn("mt-3", !classic && "kb-floating-field kb-floating-picker kb-floating-compact")}>
					<label
						htmlFor={branchSelectId}
						className={classic ? "text-[11px] text-muted-label block mb-1" : "kb-floating-label"}
					>
						Base ref
					</label>
					<BranchSelectDropdown
						id={branchSelectId}
						options={branchOptions}
						groupBranchesByFolder={groupBranchesByFolder}
						selectedValue={branchRef}
						showSelectedIndicator={!classic}
						onSelect={onBranchRefChange}
						disabled={!enabled}
						fill
						size="sm"
						emptyText="No branches detected"
						defaultValue={defaultBaseRef || null}
						onSetDefault={onSetDefaultBaseRef}
						buttonClassName={classic ? undefined : DIALOG_SELECT_TRIGGER_CLASS}
						ghostUntilOpen={classic}
					/>
				</div>
			) : null}

			<div className="mt-3 flex flex-wrap justify-end gap-2">
				{onCancel ? (
					<Button variant="default" size="sm" className="whitespace-nowrap" onClick={onCancel}>
						{cancelLabel}
					</Button>
				) : null}
				<div className="flex gap-2">
					<Button size="sm" className="whitespace-nowrap" onClick={onSave} disabled={actionDisabled}>
						<span className="inline-flex items-center">
							<span>Save</span>
							<ButtonShortcut />
						</span>
					</Button>
					{onSaveAndStart ? (
						<Button
							variant="primary"
							size="sm"
							className="whitespace-nowrap"
							onClick={onSaveAndStart}
							disabled={actionDisabled}
						>
							<span className="inline-flex items-center">
								<span>Save & Start</span>
								<ButtonShortcut includeShift />
							</span>
						</Button>
					) : null}
				</div>
			</div>
		</div>
	);
}
