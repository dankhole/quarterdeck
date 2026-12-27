import { ImagePlus, Paperclip } from "lucide-react";
import type { ChangeEvent, ClipboardEvent, DragEvent, KeyboardEvent, ReactElement, ReactNode } from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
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
	extractImagesFromDataTransfer,
	fileToTaskImage,
} from "@/utils/task-image-input";

const FILE_MENTION_LIMIT = 8;
const MENTION_QUERY_DEBOUNCE_MS = 120;
const TEXTAREA_MAX_HEIGHT = 200;

interface TaskPromptComposerProps {
	id?: string;
	value: string;
	onValueChange: (value: string) => void;
	images?: TaskImage[];
	onImagesChange?: (images: TaskImage[]) => void;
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
	const mentionSearchRequestIdRef = useRef(0);
	const [cursorIndex, setCursorIndex] = useState(0);
	const [mentionItems, setMentionItems] = useState<InlineCompletionItem[]>([]);
	const [mentionInsertTextMap, setMentionInsertTextMap] = useState(new Map<string, string>());
	const [isMentionSearchLoading, setIsMentionSearchLoading] = useState(false);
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

	// Keep the prompt, but never offer matches (including late replies) from a previous destination.
	useEffect(() => {
		mentionSearchRequestIdRef.current += 1;
		setMentionItems([]);
		setMentionInsertTextMap(new Map());
		setIsMentionSearchLoading(false);
	}, [enabled, projectId, Boolean(activeToken)]);

	useDebouncedEffect(
		() => {
			if (!enabled || !activeToken || !projectId) {
				return;
			}
			const requestId = ++mentionSearchRequestIdRef.current;
			setIsMentionSearchLoading(true);
			void (async () => {
				try {
					const trpcClient = getRuntimeTrpcClient(projectId);
					const payload = await trpcClient.project.searchFiles.query({
						query: activeToken.query,
						limit: FILE_MENTION_LIMIT,
					});
					if (requestId !== mentionSearchRequestIdRef.current) {
						return;
					}
					const files = Array.isArray(payload.files) ? payload.files : [];
					const insertMap = new Map<string, string>();
					const items: InlineCompletionItem[] = files.map((file) => {
						const insertText = buildMentionInsertText(file.path);
						insertMap.set(file.path, insertText);
						return { id: file.path, label: file.path };
					});
					setMentionItems(items);
					setMentionInsertTextMap(insertMap);
				} catch {
					if (requestId === mentionSearchRequestIdRef.current) {
						setMentionItems([]);
						setMentionInsertTextMap(new Map());
					}
				} finally {
					if (requestId === mentionSearchRequestIdRef.current) {
						setIsMentionSearchLoading(false);
					}
				}
			})();
		},
		MENTION_QUERY_DEBOUNCE_MS,
		[activeToken, enabled, projectId],
	);

	const suggestions = useMemo(() => {
		return enabled && activeToken ? mentionItems : [];
	}, [activeToken, enabled, mentionItems]);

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
			const insertText = mentionInsertTextMap.get(item.id) ?? `@${item.id}`;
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
		[activeToken, mentionInsertTextMap, onValueChange, value],
	);

	const handleTextareaKeyDown = useCallback(
		(event: KeyboardEvent<HTMLTextAreaElement>) => {
			if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
				if (event.altKey) return;
				const submit = event.shiftKey ? onShiftSubmit : onSubmit;
				if (!submit) return;
				event.preventDefault();
				submit();
				return;
			}

			const canShowSuggestions = isSuggestionPickerOpen && suggestions.length > 0;
			if (canShowSuggestions && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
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

			if (canShowSuggestions && (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey))) {
				event.preventDefault();
				const selectedItem = suggestions[selectedSuggestionIndex] ?? suggestions[0];
				if (selectedItem) {
					applySuggestion(selectedItem);
				}
				return;
			}

			if (event.key === "Escape" && canShowSuggestions) {
				event.preventDefault();
				setIsSuggestionPickerOpen(false);
				return;
			}

			if (event.key === "Escape") {
				event.preventDefault();
				onEscape?.();
			}
		},
		[
			applySuggestion,
			isSuggestionPickerOpen,
			onEscape,
			onSubmit,
			onShiftSubmit,
			selectedSuggestionIndex,
			suggestions,
		],
	);

	const appendImages = useCallback(
		(newImages: TaskImage[]) => {
			if (!onImagesChange || newImages.length === 0) {
				return;
			}
			onImagesChange([...images, ...newImages]);
		},
		[images, onImagesChange],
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
			void (async () => {
				const newImages = await extractImagesFromDataTransfer(event.clipboardData);
				appendImages(newImages);
			})();
		},
		[appendImages, onImagesChange],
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
			void (async () => {
				const newImages = await extractImagesFromDataTransfer(event.dataTransfer);
				appendImages(newImages);
			})();
		},
		[appendImages, onImagesChange],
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
			onImagesChange?.(images.filter((image) => image.id !== imageId));
		},
		[images, onImagesChange],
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
			void (async () => {
				const newImages: TaskImage[] = [];
				for (const file of files) {
					const image = await fileToTaskImage(file);
					if (image) {
						newImages.push(image);
					}
				}
				appendImages(newImages);
			})();
		},
		[appendImages, onImagesChange],
	);

	const showSuggestions = Boolean(enabled && isSuggestionPickerOpen && activeToken);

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
					isLoading={isMentionSearchLoading}
					loadingMessage="Loading files..."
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
