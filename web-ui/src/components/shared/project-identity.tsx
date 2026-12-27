import { resolveTaskCardColor } from "@runtime-contract";
import { FolderKanban } from "lucide-react";
import type { CSSProperties, ReactElement } from "react";
import { cn } from "@/components/ui/cn";

export interface ProjectIdentityValue {
	id: string;
	name: string;
}

/** Project identity shared by compact card metadata and scoped dialog headers. */
export function ProjectIdentity({
	project,
	variant = "inline",
}: {
	project: ProjectIdentityValue;
	variant?: "inline" | "badge";
}): ReactElement {
	const color = { "--project-identity-color": resolveTaskCardColor(project.id) } as CSSProperties;
	return (
		<span
			className={cn(
				"kb-project-identity flex min-w-0 items-center gap-[5px]",
				variant === "inline"
					? "kb-card-meta flex-1 font-ui text-[length:var(--qd-card-detail-size)]"
					: "max-w-[48%] shrink-0 text-xs rounded-[6px] border border-[color:color-mix(in_srgb,var(--project-identity-color)_16%,var(--color-border))] bg-[color:color-mix(in_srgb,var(--project-identity-color)_9%,var(--color-dialog-chrome))] px-2 py-1 font-emphasis text-text-context",
			)}
			style={color}
			title={project.name}
		>
			<FolderKanban
				size={12}
				aria-hidden="true"
				className={cn("shrink-0", variant === "badge" && "text-[color:var(--project-identity-color)]")}
			/>
			<span className="min-w-0 truncate">{project.name}</span>
		</span>
	);
}
