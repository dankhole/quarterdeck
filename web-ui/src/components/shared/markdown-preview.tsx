import Prism from "prismjs";
import type { ReactElement } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { resolvePrismGrammar, resolvePrismLanguageByAlias } from "@/components/shared/syntax-highlighting";
import { cn } from "@/components/ui/cn";

const remarkPlugins = [remarkGfm];

const MarkdownCodeBlock: NonNullable<Components["code"]> = ({ className, children }) => {
	const match = /language-(\w+)/.exec(className ?? "");
	const language = match ? resolvePrismLanguageByAlias(match[1]!) : null;
	const grammar = resolvePrismGrammar(language);
	if (!grammar || !language) {
		return <code className={className}>{children}</code>;
	}
	const code = String(children ?? "").replace(/\n$/, "");
	// Prism encodes the text before emitting syntax-highlight spans; Markdown HTML is never passed through here.
	const html = Prism.highlight(code, grammar, language);
	return <code className={cn(className, "kb-syntax")} dangerouslySetInnerHTML={{ __html: html }} />;
};

const projectComponents: Components = { code: MarkdownCodeBlock };
const standaloneComponents: Components = {
	...projectComponents,
	a: ({ children }) => <span>{children}</span>,
	img: ({ alt }) => <span className="text-text-secondary">{alt ? `[Image: ${alt}]` : "[Image omitted]"}</span>,
};

export function MarkdownPreview({
	content,
	scope,
}: {
	content: string;
	scope: "project" | "standalone";
}): ReactElement {
	const standalone = scope === "standalone";
	return (
		<Markdown
			remarkPlugins={remarkPlugins}
			components={standalone ? standaloneComponents : projectComponents}
			skipHtml={standalone}
			urlTransform={standalone ? () => undefined : undefined}
		>
			{content}
		</Markdown>
	);
}
