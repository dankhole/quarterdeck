import { MessageSquare } from "lucide-react";
import type { UnifiedDiffRow } from "@/components/shared/diff-parser";
import { Button } from "@/components/ui/button";
import { captureDiffAgentContext } from "@/hooks/git/agent-context";
import { useTaskAgentContext } from "@/providers/task-agent-context-provider";

export function AgentDiffHunkAction({
	path,
	rows,
	source,
}: {
	path: string;
	rows: readonly UnifiedDiffRow[];
	source?: string;
}): React.ReactElement | null {
	const agentContext = useTaskAgentContext();
	if (!agentContext || !rows.some((row) => row.variant !== "context")) return null;
	return (
		<div className="kb-diff-hunk-action flex justify-end border-b border-border/60 px-1.5">
			<Button
				variant="ghost"
				size="sm"
				className="kb-meta-text h-6! gap-1 px-1.5 hover:text-text-primary! focus-visible:text-text-primary!"
				aria-label="Ask agent about this change"
				title="Ask agent about this change"
				icon={<MessageSquare size={12} aria-hidden="true" />}
				onClick={() => {
					const context = captureDiffAgentContext(path, rows);
					if (context) agentContext.openContext({ ...context, ...(source ? { source } : {}) });
				}}
			>
				Ask agent
			</Button>
		</div>
	);
}
