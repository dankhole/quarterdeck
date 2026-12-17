import { MessageSquare } from "lucide-react";
import type { UnifiedDiffRow } from "@/components/shared/diff-parser";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { captureDiffAgentContext } from "@/hooks/git/agent-context";
import { useTaskAgentContext } from "@/providers/task-agent-context-provider";

export function AgentDiffHunkAction({
	path,
	rows,
	source,
	placement = "hunk",
}: {
	path: string;
	rows: readonly UnifiedDiffRow[];
	source?: string;
	placement?: "hunk" | "file-header";
}): React.ReactElement | null {
	const agentContext = useTaskAgentContext();
	if (!agentContext || !rows.some((row) => row.variant !== "context")) return null;
	const inHeader = placement === "file-header";
	const button = (
		<Button
			variant="ghost"
			size="sm"
			className={cn(
				"kb-meta-text shrink-0 gap-1 px-1.5 hover:text-text-primary! focus-visible:text-text-primary!",
				inHeader ? "mr-1 h-8! min-w-8" : "h-6!",
			)}
			aria-label="Ask agent about this change"
			title="Ask agent about this change"
			icon={<MessageSquare size={12} aria-hidden="true" />}
			onClick={() => {
				const context = captureDiffAgentContext(path, rows);
				if (context) agentContext.openContext({ ...context, ...(source ? { source } : {}) });
			}}
		>
			<span className={inHeader ? "whitespace-nowrap @max-[280px]/diff-file-header:sr-only" : undefined}>
				Ask agent
			</span>
		</Button>
	);
	return inHeader ? (
		button
	) : (
		<div className="kb-diff-hunk-action flex justify-end border-b border-border/60 px-1.5">{button}</div>
	);
}
