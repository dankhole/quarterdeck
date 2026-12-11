import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/components/ui/cn";

function safeWebUrl(value: string | null): string | null {
	if (!value) return null;
	try {
		const url = new URL(value);
		return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
			? url.href
			: null;
	} catch {
		return null;
	}
}

/** Desktop intercepts these new windows and delegates safe web URLs to the OS browser. */
export function IntegrationExternalLink({
	url,
	children,
	label,
	className,
}: {
	url: string | null;
	children: ReactNode;
	label?: string;
	className?: string;
}): React.ReactElement {
	const href = safeWebUrl(url);
	if (!href) return <span className={className}>{children}</span>;
	return (
		<a
			href={href}
			target="_blank"
			rel="noopener noreferrer"
			aria-label={label}
			onMouseDown={(event) => event.stopPropagation()}
			onClick={(event) => event.stopPropagation()}
			onDoubleClick={(event) => event.stopPropagation()}
			className={cn(
				"inline-flex min-w-0 items-baseline gap-1 rounded-sm font-medium text-text-primary hover:underline focus-visible:outline-2 focus-visible:outline-border-focus",
				className,
			)}
		>
			<span className="min-w-0 wrap-anywhere">{children}</span>
			<ExternalLink aria-hidden="true" size={12} className="shrink-0 self-center text-text-secondary" />
		</a>
	);
}
