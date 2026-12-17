import { Button } from "@/components/ui/button";

interface FileDiffLoadErrorProps {
	error: string;
	hasContent: boolean;
	isRetrying?: boolean;
	onRetry?: () => void;
}

export function FileDiffLoadError({
	error,
	hasContent,
	isRetrying,
	onRetry,
}: FileDiffLoadErrorProps): React.ReactElement {
	return (
		<div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
			<p role="status" className="min-w-0 text-xs break-words text-status-orange">
				{hasContent ? "Could not refresh diff. Showing previously loaded content." : "Could not load diff."} {error}
			</p>
			{onRetry && (
				<Button size="sm" aria-busy={isRetrying} disabled={isRetrying} onClick={onRetry}>
					Retry diff
				</Button>
			)}
		</div>
	);
}
