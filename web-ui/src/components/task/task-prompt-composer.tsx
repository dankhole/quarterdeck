import { ImagePlus, Paperclip } from "lucide-react";
import type {
	ChangeEvent,
	ClipboardEvent,
	Dispatch,
	DragEvent,
	KeyboardEvent,
	ReactElement,
	ReactNode,
	SetStateAction,
} from "react";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type InlineCompletionItem, InlineCompletionPicker } from "@/components/app/inline-completion-picker";
import {
	applyComposerCompletion,
	buildMentionInsertText,
	detectActiveComposerToken,
} from "@/components/task/composer-completion";
import { TaskImageStrip } from "@/components/task/task-image-strip";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { FloatingLabel } from "@/components/ui/floating-field";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { TaskImage } from "@/types";
import { useDebouncedEffect } from "@/utils/react-use";
import {
	ACCEPTED_TASK_IMAGE_INPUT_ACCEPT,
	collectImageFilesFromDataTransfer,
	fileToTaskImage,
} from "@/utils/task-image-input";

const FILE_MENTION_LIMIT = 8;
const MENTION_QUERY_DEBOUNCE_MS = 120;
const MENTION_LOADING_DELAY_MS = 300;
const TEXTAREA_MAX_HEIGHT = 200;

interface MentionSearch {
	projectId: string;
	query: string;
}

interface TaskPromptComposerProps {
	id?: string;
	value: string;
	onValueChange: (value: string) => void;
	images?: TaskImage[];
	onImagesChange?: Dispatch<SetStateAction<TaskImage[]>>;
	onImageReadsPendingChange?: (pending: boolean) => void;
	onSubmit?: () => void;
	onShiftSubmit?: () => void;
	onEscape?: () => void;
	placeholder?: string;
	floatingLabel?: string;
	disabled?: boolean;
	enabled?: boolean;
	autoFocus?: boolean;
	projectId?: string | null;
	showAttachImageButton?: boolean;
	fillHeight?: boolean;
	/** Help content and optional secondary actions next to Attach image. */
	toolbarContent?: ReactNode;
}

export function TaskPromptComposer({
	id,
	value,
	onValueChange,
	images = [],
	onImagesChange,
	onImageReadsPendingChange,
	onSubmit,
	onShiftSubmit,
	onEscape,
	placeholder,
	floatingLabel,
	disabled,
	enabled = true,
	autoFocus = false,
	projectId = null,
	showAttachImageButton = true,
	fillHeight = false,
	toolbarContent,
}: TaskPromptComposerProps): ReactElement {
	const toolbarId = useId();
	const editorId = useId();
	const controlId = id ?? (floatingLabel ? editorId : undefined);
	const hasToolbar = Boolean(toolbarContent);
	const inlineField = !hasToolbar && Boolean(floatingLabel);
	const textareaRef = useRef<HTMLTextAreaElement | null>(null);
	const fileInputRef = useRef<HTMLInputElement | null>(null);
	const fieldName = id ?? "task-prompt";
	const [cursorIndex, setCursorIndex] = useState(0);
	const [selectedSuggestionIndex, setSelectedSuggestionIndex] = useState(0);
	const [isSuggestionPickerOpen, setIsSuggestionPickerOpen] = useState(false);
	const [isDragOver, setIsDragOver] = useState(false);

	const autoResizeTextarea = useCallback(() => {
		const textarea = textareaRef.current;
		if (!textarea || fillHeight) {
			return;
		}
		textarea.style.height = "auto";
		// scrollHeight excludes the fixed caption band and the rest of the border box.
		const frame = textarea.offsetHeight - textarea.clientHeight;
		textarea.style.height = `${Math.min(textarea.scrollHeight + frame, TEXTAREA_MAX_HEIGHT)}px`;
	}, [fillHeight]);

	useEffect(() => {
		autoResizeTextarea();
	}, [autoResizeTextarea, value]);

	const activeToken = useMemo(() => {
		const token = detectActiveComposerToken(value, cursorIndex);
		if (token && token.kind !== "mention") {
			return null;
		}
		return token;
	}, [cursorIndex, value]);

	// Scope the picker and keyboard acceptance to the current token, even during debounce.
	const search = useMemo(
		() => (enabled && activeToken && projectId ? { projectId, query: activeToken.query } : null),
		[activeToken, enabled, projectId],
	);
	const [matches, setMatches] = useState<{ search: MentionSearch; items: InlineCompletionItem[] } | null>(null);
	const currentSearch = useRef(search);
	useLayoutEffect(() => {
		currentSearch.current = search;
		return () => {
			currentSearch.current = null;
		};
	}, [search]);

	useDebouncedEffect(
		() => {
			if (!search || currentSearch.current !== search) return;
			void (async () => {
				let items: InlineCompletionItem[];
				try {
					const trpcClient = getRuntimeTrpcClient(search.projectId);
					const payload = await trpcClient.project.searchFiles.query({
						query: search.query,
						limit: FILE_MENTION_LIMIT,
					});
					const files = Array.isArray(payload.files) ? payload.files : [];
					items = files.map(({ path }) => ({ id: path, label: path }));
				} catch {
					items = [];
				}
				if (currentSearch.current === search) setMatches({ search, items });
			})();
		},
		MENTION_QUERY_DEBOUNCE_MS,
		[search],
	);

	const suggestions = matches && matches.search === search ? matches.items : [];
	const pendingSearch = matches?.search === search ? null : search;
	const [slowSearch, setSlowSearch] = useState<MentionSearch | null>(null);
	useDebouncedEffect(
		() => {
			if (pendingSearch) setSlowSearch(pendingSearch);
		},
		MENTION_LOADING_DELAY_MS,
		[pendingSearch],
	);

	useEffect(() => {
		setSelectedSuggestionIndex(0);
		setIsSuggestionPickerOpen(true);
	}, [activeToken?.kind, activeToken?.query, activeToken?.start]);

	useEffect(() => {
		if (!autoFocus || disabled || !enabled) {
			return;
		}
		window.requestAnimationFrame(() => {
			if (!textareaRef.current) {
				return;
			}
			const cursor = textareaRef.current.value.length;
			textareaRef.current.focus();
			textareaRef.current.setSelectionRange(cursor, cursor);
			setCursorIndex(cursor);
		});
	}, [autoFocus, disabled, enabled]);

	const applySuggestion = useCallback(
		(item: InlineCompletionItem) => {
			if (!activeToken) {
				return;
			}
			const insertText = buildMentionInsertText(item.id);
			const next = applyComposerCompletion(value, activeToken, insertText);
			onValueChange(next.value);
			window.requestAnimationFrame(() => {
				if (!textareaRef.current) {
					return;
				}
				textareaRef.current.focus();
				textareaRef.current.setSelectionRange(next.cursor, next.cursor);
				setCursorIndex(next.cursor);
			});
		},
		[activeToken, onValueChange, value],
	);

	const imageReads = useRef({ pending: 0 });
	const showSuggestions = Boolean(enabled && isSuggestionPickerOpen && activeToken);
	const handleTextareaKeyDown = useCallback(
		(event: KeyboardEvent<HTMLTextAreaElement>) => {
			if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
				if (event.altKey) return;
				if (imageReads.current.pending) {
					event.preventDefault();
					return;
				}
				const submit = event.shiftKey ? onShiftSubmit : onSubmit;
				if (!submit) return;
				event.preventDefault();
				submit();
				return;
			}

			if (event.key === "Escape") {
				event.preventDefault();
				if (showSuggestions) {
					event.stopPropagation();
					setIsSuggestionPickerOpen(false);
				} else {
					onEscape?.();
				}
				return;
			}

			if (!showSuggestions || !suggestions.length) return;
			if (event.key === "ArrowDown" || event.key === "ArrowUp") {
				event.preventDefault();
				const direction = event.key === "ArrowDown" ? 1 : -1;
				setSelectedSuggestionIndex((index) => {
					const nextIndex = index + direction;
					if (nextIndex < 0) {
						return suggestions.length - 1;
					}
					if (nextIndex >= suggestions.length) {
						return 0;
					}
					return nextIndex;
				});
				return;
			}

			if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
				// Home or a selection change can move the caret before its keyup reaches us.
				const input = event.currentTarget;
				if (input.value !== value || input.selectionStart !== cursorIndex || input.selectionEnd !== cursorIndex) {
					setCursorIndex(input.selectionStart === input.selectionEnd ? input.selectionStart : -1);
					return;
				}
				event.preventDefault();
				const selectedItem = suggestions[selectedSuggestionIndex] ?? suggestions[0];
				if (selectedItem) {
					applySuggestion(selectedItem);
				}
			}
		},
		[
			applySuggestion,
			cursorIndex,
			onEscape,
			onSubmit,
			onShiftSubmit,
			selectedSuggestionIndex,
			showSuggestions,
			suggestions,
			value,
		],
	);

	// A keyed composer owns one draft, even when its destination changes. Retire
	// pending reads on unmount or submission, not when another batch starts.
	const canEditImages = enabled && !disabled && Boolean(onImagesChange);
	useLayoutEffect(() => {
		return () => {
			if (imageReads.current.pending) onImageReadsPendingChange?.(false);
			imageReads.current = { pending: 0 };
		};
	}, [canEditImages, onImageReadsPendingChange]);

	const appendImageFiles = useCallback(
		async (files: File[]) => {
			if (!canEditImages || !onImagesChange || !files.length) return;
			const reads = imageReads.current;
			reads.pending += 1;
			if (reads.pending === 1) onImageReadsPendingChange?.(true);
			try {
				const additions: TaskImage[] = [];
				for (const file of files) {
					const image = await fileToTaskImage(file).catch(() => null);
					if (reads !== imageReads.current) return;
					if (image) additions.push(image);
				}
				if (additions.length) onImagesChange((current) => [...current, ...additions]);
			} finally {
				reads.pending -= 1;
				if (reads === imageReads.current && !reads.pending) onImageReadsPendingChange?.(false);
			}
		},
		[canEditImages, onImageReadsPendingChange, onImagesChange],
	);

	const handlePaste = useCallback(
		(event: ClipboardEvent<HTMLTextAreaElement>) => {
			if (!onImagesChange || !event.clipboardData) {
				return;
			}
			const imageFiles = collectImageFilesFromDataTransfer(event.clipboardData);
			if (imageFiles.length === 0) {
				return;
			}
			event.preventDefault();
			void appendImageFiles(imageFiles);
		},
		[appendImageFiles, onImagesChange],
	);

	const handleDrop = useCallback(
		(event: DragEvent<HTMLDivElement>) => {
			setIsDragOver(false);
			if (!onImagesChange || !event.dataTransfer) {
				return;
			}
			const imageFiles = collectImageFilesFromDataTransfer(event.dataTransfer);
			if (imageFiles.length === 0) {
				return;
			}
			event.preventDefault();
			void appendImageFiles(imageFiles);
		},
		[appendImageFiles, onImagesChange],
	);

	const handleDragOver = useCallback(
		(event: DragEvent<HTMLDivElement>) => {
			if (!onImagesChange) {
				return;
			}
			const hasFiles = event.dataTransfer.types.includes("Files");
			if (!hasFiles) {
				return;
			}
			event.preventDefault();
			setIsDragOver(true);
		},
		[onImagesChange],
	);

	const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
		// Only clear drag state when leaving the drop zone container,
		// not when moving between child elements within it.
		if (event.currentTarget.contains(event.relatedTarget as Node)) {
			return;
		}
		setIsDragOver(false);
	}, []);

	const handleRemoveImage = useCallback(
		(imageId: string) => {
			if (canEditImages) onImagesChange?.((current) => current.filter((image) => image.id !== imageId));
		},
		[canEditImages, onImagesChange],
	);

	const handleAttachClick = useCallback(() => {
		fileInputRef.current?.click();
	}, []);

	const handleFileInputChange = useCallback(
		(event: ChangeEvent<HTMLInputElement>) => {
			if (!onImagesChange || !event.currentTarget.files) {
				return;
			}
			const files = Array.from(event.currentTarget.files);
			event.currentTarget.value = "";
			void appendImageFiles(files);
		},
		[appendImageFiles, onImagesChange],
	);

	return (
		<div
			className={cn(
				fillHeight && "flex flex-1 flex-col",
				floatingLabel && "kb-floating-field",
				hasToolbar &&
					"kb-prompt-composer rounded-lg border border-border-bright bg-composer focus-within:border-border-focus focus-within:ring-[3px] focus-within:ring-border-focus/18",
			)}
		>
			{floatingLabel && controlId && <FloatingLabel htmlFor={controlId}>{floatingLabel}</FloatingLabel>}
			<div
				className={cn(
					"relative",
					fillHeight && "flex flex-1 flex-col",
					// The dialog sets the preferred composer size. Keep a usable editor when space is tight.
					fillHeight && (hasToolbar ? "min-h-[156px]" : "min-h-48"),
				)}
				onDrop={handleDrop}
				onDragOver={handleDragOver}
				onDragLeave={handleDragLeave}
			>
				<InlineCompletionPicker
					open={showSuggestions}
					items={suggestions}
					selectedIndex={selectedSuggestionIndex}
					onSelectItem={applySuggestion}
					onHoverItem={setSelectedSuggestionIndex}
					isLoading={Boolean(pendingSearch)}
					loadingMessage={slowSearch === pendingSearch ? "Loading files..." : null}
					emptyMessage="No matching files."
				>
					<textarea
						id={controlId}
						name={fieldName}
						ref={textareaRef}
						value={value}
						onChange={(event) => {
							onValueChange(event.target.value);
							setCursorIndex(event.target.selectionStart ?? event.target.value.length);
						}}
						onKeyDown={handleTextareaKeyDown}
						onClick={(event) =>
							setCursorIndex(event.currentTarget.selectionStart ?? event.currentTarget.value.length)
						}
						onKeyUp={(event) =>
							setCursorIndex(event.currentTarget.selectionStart ?? event.currentTarget.value.length)
						}
						onPaste={handlePaste}
						placeholder={placeholder ?? "Describe the task"}
						aria-label={floatingLabel ? undefined : "Task prompt"}
						aria-describedby={hasToolbar ? toolbarId : undefined}
						disabled={disabled}
						className={cn(
							"w-full resize-none overflow-y-auto p-3 text-sm text-text-primary placeholder:text-text-secondary",
							fillHeight ? "min-h-0 flex-1" : "min-h-[125px] max-h-[200px]",
							inlineField ? "kb-floating-control" : "rounded-md focus:outline-none",
							hasToolbar && "kb-meta-placeholder px-3.5 leading-[1.55]",
							!hasToolbar && !inlineField && "border bg-surface-3 focus:border-border-focus",
							!hasToolbar && !inlineField && !isDragOver && "border-border-bright",
							!hasToolbar && isDragOver && "border-accent border-dashed",
						)}
					/>
				</InlineCompletionPicker>
				{isDragOver ? (
					<div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-md bg-accent/5">
						<div className="flex items-center gap-1.5 text-[12px] text-accent font-ui">
							<ImagePlus size={14} />
							<span>Drop image here</span>
						</div>
					</div>
				) : null}
			</div>

			<TaskImageStrip
				images={images}
				onRemoveImage={onImagesChange ? handleRemoveImage : undefined}
				focusAfterLastRemoveRef={textareaRef}
				className={hasToolbar ? "shrink-0 px-3 pb-2" : "mt-1.5"}
			/>

			{hasToolbar || (onImagesChange && showAttachImageButton) ? (
				<div
					className={cn(
						hasToolbar
							? "kb-prompt-toolbar mx-2 flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-border pt-2 pb-1.5"
							: "mt-1.5",
					)}
				>
					{onImagesChange && showAttachImageButton ? (
						<>
							<input
								ref={fileInputRef}
								name={`${fieldName}-images`}
								type="file"
								accept={ACCEPTED_TASK_IMAGE_INPUT_ACCEPT}
								multiple
								className="hidden"
								onChange={handleFileInputChange}
							/>
							<Button
								variant="ghost"
								size="sm"
								icon={<Paperclip size={13} />}
								className={hasToolbar ? "h-[26px] shrink-0 text-[12.5px]" : undefined}
								onClick={handleAttachClick}
								disabled={disabled || !enabled}
							>
								Attach image
							</Button>
						</>
					) : null}
					{hasToolbar ? (
						<div id={toolbarId} className="min-w-0 flex-[1_1_16rem]">
							{toolbarContent}
						</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}
