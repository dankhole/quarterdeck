import { ImageOff, X } from "lucide-react";
import type { ReactElement } from "react";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import { useTaskImageSource } from "@/hooks/board/use-task-image-source";
import type { TaskImage } from "@/types";

interface TaskImageStripProps {
	images: TaskImage[];
	onRemoveImage?: (imageId: string) => void;
	className?: string;
	label?: string | null;
}

export function TaskImageStrip({
	images,
	onRemoveImage,
	className,
	label = null,
}: TaskImageStripProps): ReactElement | null {
	if (images.length === 0) {
		return null;
	}

	return (
		<div className={className}>
			{label ? (
				<div className="mb-1.5 text-xs font-medium uppercase tracking-[0.08em] text-text-secondary">{label}</div>
			) : null}
			<div className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto pr-1">
				{images.map((image) => {
					const preview = (
						<>
							<TaskImagePreview image={image} />
							<span className="kb-meta-text min-w-0 max-w-32 truncate text-xs">{image.name ?? "Image"}</span>
							{onRemoveImage ? (
								<X size={12} className="shrink-0 text-text-tertiary group-hover:text-accent" />
							) : null}
						</>
					);

					if (!onRemoveImage) {
						return (
							<div
								key={image.id}
								className="inline-flex max-w-[260px] min-w-0 items-center gap-1.5 rounded-md border border-border-bright bg-surface-2 px-1.5 py-1"
							>
								{preview}
							</div>
						);
					}

					return (
						<Tooltip key={image.id} content={`Remove ${image.name ?? "image"}`}>
							<button
								type="button"
								onClick={() => onRemoveImage(image.id)}
								className={cn(
									"group inline-flex max-w-[260px] min-w-0 cursor-pointer items-center gap-1.5 rounded-md border border-border-bright bg-surface-2 px-1.5 py-1 hover:border-border-focus focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-border-focus",
								)}
								aria-label={`Delete ${image.name ?? "image"}`}
							>
								{preview}
							</button>
						</Tooltip>
					);
				})}
			</div>
		</div>
	);
}

function TaskImagePreview({ image }: { image: TaskImage }): ReactElement {
	const source = useTaskImageSource(image);
	if (source.src) {
		return <img src={source.src} alt={image.name ?? "attached image"} className="h-5 w-5 rounded object-cover" />;
	}
	return (
		<span
			role="img"
			aria-label={source.status === "loading" ? "Loading image" : "Image unavailable"}
			className={cn(
				"inline-flex h-5 w-5 shrink-0 items-center justify-center rounded bg-surface-3",
				source.status === "loading" && "animate-pulse",
			)}
		>
			{source.status === "missing" ? <ImageOff size={12} className="text-text-tertiary" /> : null}
		</span>
	);
}
