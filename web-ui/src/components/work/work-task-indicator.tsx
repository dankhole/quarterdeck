import type { WorkTaskLinksResponse } from "@runtime-contract";
import { createContext, type ReactNode, useContext } from "react";
import { IntegrationExternalLink } from "@/components/integrations/integration-external-link";
import { safeWorkHttpsUrl, workSourceRequiresHttps } from "@/hooks/work/safe-work-url";

export const WorkTaskLinksContext = createContext<WorkTaskLinksResponse["links"] | null>(null);

export function WorkTaskMetadata({
	taskId,
	taskCreatedAt,
	children,
}: {
	taskId: string;
	taskCreatedAt: number;
	children?: ReactNode;
}) {
	const links = useContext(WorkTaskLinksContext)?.filter(
		(entry) => entry.taskId === taskId && entry.taskCreatedAt === taskCreatedAt,
	);
	const first = links?.[0];
	if (!links || !first) return children;
	const closed = links.filter(({ sourceClosed }) => sourceClosed).length;
	const label = links.length === 1 ? "From work item" : `From ${links.length} work items`;
	const suffix = closed > 0 ? (links.length === 1 ? " · Closed at source" : ` · ${closed} closed at source`) : "";
	const url = workSourceRequiresHttps(first.source) ? safeWorkHttpsUrl(first.url) : first.url;
	return (
		<div className="text-readable-gray mt-2 flex min-w-0 flex-wrap items-baseline gap-x-3.5 gap-y-0.5 text-xs [&>div]:mt-0">
			{children}
			{links.length === 1 && url ? (
				<IntegrationExternalLink url={url} className="kb-task-link-key" label={`${label}${suffix}: ${first.title}`}>
					{label}
					{suffix}
				</IntegrationExternalLink>
			) : (
				<span>
					{label}
					{suffix}
				</span>
			)}
		</div>
	);
}
