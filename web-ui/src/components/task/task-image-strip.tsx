import { ImageOff, X } from "lucide-react";
import { type KeyboardEvent, type ReactElement, type RefObject, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { useTaskImageSource } from "@/hooks/board/use-task-image-source";
import type { TaskImage } from "@/types";

interface TaskImageStripProps {
	images: TaskImage[];
	onRemoveImage?: (imageId: string) => void;
	focusAfterLastRemoveRef?: RefObject<HTMLElement | null>;
	className?: string;
	label?: string | null;
}

const CHIP_BUTTON_CLASS =
	"cursor-pointer hover:bg-surface-3 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus";
const filenameGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const FILENAME_STEM_TAIL_LENGTH = 12;
const PREVIEW_DIALOG_STYLE = { width: "max-content", minWidth: "min(20rem, calc(100vw - 2rem))", maxWidth: "60rem" };

export function TaskImageStrip({
	images,
	onRemoveImage,
	focusAfterLastRemoveRef,
	className,
	label = null,
}: TaskImageStripProps): ReactElement | null {
	const list = useRef<HTMLDivElement>(null);
	const pendingRemoval = useRef<{ id: string; index: number } | null>(null);
	useLayoutEffect(() => {
		const removal = pendingRemoval.current;
		if (!removal || images.some((image) => image.id === removal.id)) return;
		pendingRemoval.current = null;
		// Let an explicit focus change win; only recover the focus lost on removal.
		if (document.activeElement !== document.body) return;
		if (images.length === 0) {
			focusAfterLastRemoveRef?.current?.focus();
			return;
		}
		const nextIndex = Math.min(removal.index, images.length - 1);
		list.current?.querySelectorAll<HTMLButtonElement>("[data-task-image-preview]")[nextIndex]?.focus();
	}, [images, focusAfterLastRemoveRef]);

	if (images.length === 0) return null;

	return (
		<div className={cn("min-w-0", className)} onKeyDownCapture={blockTaskSubmitShortcut}>
			{label ? (
				<div className="mb-1.5 text-xs font-medium uppercase tracking-[0.08em] text-text-secondary">{label}</div>
			) : null}
			<div ref={list} className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto pr-1">
				{images.map((image, index) => (
					<TaskImageChip
						key={image.id}
						image={image}
						onRemove={
							onRemoveImage &&
							((trigger) => {
								if (document.activeElement === trigger) pendingRemoval.current = { id: image.id, index };
								onRemoveImage(image.id);
							})
						}
					/>
				))}
			</div>
		</div>
	);
}

function blockTaskSubmitShortcut(event: KeyboardEvent<HTMLDivElement>): void {
	// Portal events also bubble through the strip. Keep the composer shortcuts out
	// of both chip controls and the preview, without changing plain button activation.
	if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
		event.preventDefault();
		event.stopPropagation();
	}
}

function TaskImageChip({
	image,
	onRemove,
}: {
	image: TaskImage;
	onRemove?: (trigger: HTMLButtonElement) => void;
}): ReactElement {
	const name = image.name || "Image";
	const { src, status } = useTaskImageSource(image);
	const [previewOpen, setPreviewOpen] = useState(false);
	const [failedSrc, setFailedSrc] = useState<string | null>(null);
	const previewButton = useRef<HTMLButtonElement>(null);
	const displaySrc = src !== failedSrc ? src : null;
	const isLoading = status === "loading";
	const onImageError = () => setFailedSrc(src);

	return (
		<>
			<div className="inline-flex max-w-[min(100%,22rem)] min-w-0 items-stretch rounded-md border border-border-bright bg-surface-2">
				<Tooltip content={`Preview ${name}`}>
					<button
						ref={previewButton}
						type="button"
						aria-label={`Preview ${name}`}
						aria-haspopup="dialog"
						data-task-image-preview
						onClick={() => setPreviewOpen(true)}
						className={cn(
							CHIP_BUTTON_CLASS,
							"kb-meta-text flex min-h-7 min-w-0 items-center gap-1.5 px-1.5 text-left text-xs",
							onRemove ? "rounded-l-[inherit]" : "rounded-[inherit]",
						)}
					>
						{displaySrc ? (
							<img
								src={displaySrc}
								alt=""
								draggable={false}
								onError={onImageError}
								className="size-5 shrink-0 rounded object-cover"
							/>
						) : (
							<span
								aria-hidden="true"
								className="inline-flex size-5 shrink-0 items-center justify-center rounded bg-surface-3"
							>
								{isLoading ? (
									<Spinner size={12} className="motion-reduce:animate-none" />
								) : (
									<ImageOff size={12} className="text-text-secondary" />
								)}
							</span>
						)}
						<AttachmentFilename name={name} />
					</button>
				</Tooltip>
				{onRemove ? (
					<Tooltip content={`Remove ${name}`}>
						<button
							type="button"
							aria-label={`Remove ${name}`}
							onClick={(event) => onRemove(event.currentTarget)}
							className={cn(
								CHIP_BUTTON_CLASS,
								"grid w-7 shrink-0 place-items-center rounded-r-[inherit] border-l border-border text-text-secondary",
							)}
						>
							<X size={14} aria-hidden="true" />
						</button>
					</Tooltip>
				) : null}
			</div>
			<Dialog
				open={previewOpen}
				onOpenChange={setPreviewOpen}
				contentStyle={PREVIEW_DIALOG_STYLE}
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					if (document.activeElement === document.body) previewButton.current?.focus({ preventScroll: true });
				}}
			>
				<DialogHeader title={name} />
				<DialogBody className="flex min-h-24 items-center justify-center">
					{displaySrc ? (
						<img
							src={displaySrc}
							alt={name}
							draggable={false}
							onError={onImageError}
							className="max-h-[65vh] max-w-full rounded-md object-contain"
						/>
					) : isLoading ? (
						<div role="status" className="kb-meta-text flex items-center gap-2 text-sm">
							<Spinner className="motion-reduce:animate-none" /> Loading image…
						</div>
					) : (
						<div role="status" className="kb-meta-text flex items-center gap-2 text-sm">
							<ImageOff size={16} aria-hidden="true" /> Image preview unavailable
						</div>
					)}
				</DialogBody>
			</Dialog>
		</>
	);
}

function AttachmentFilename({ name }: { name: string }): ReactElement {
	const lastDot = name.lastIndexOf(".");
	const extensionIndex = lastDot > 0 && lastDot < name.length - 1 ? lastDot : name.length;
	const stem = Array.from(filenameGraphemes.segment(name.slice(0, extensionIndex)));
	const tailStart = stem.at(-FILENAME_STEM_TAIL_LENGTH)?.index ?? 0;
	return (
		<span aria-hidden="true" className="flex min-w-0 items-baseline whitespace-nowrap">
			{/* Only the beginning ellipsizes. The end keeps the filename's distinguishing suffix and extension. */}
			{tailStart > 0 ? <span className="min-w-0 truncate">{name.slice(0, tailStart)}</span> : null}
			<span className="max-w-full shrink-0 truncate [direction:rtl]">
				<bdi>{name.slice(tailStart)}</bdi>
			</span>
		</span>
	);
}
