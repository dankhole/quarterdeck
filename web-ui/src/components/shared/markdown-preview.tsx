import Prism from "prismjs";
import { type ReactElement, useEffect, useState } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { resolvePrismGrammar, resolvePrismLanguageByAlias } from "@/components/shared/syntax-highlighting";
import { cn } from "@/components/ui/cn";
import { browserHostIntegrations } from "@/runtime/browser-host-integrations";

const remarkPlugins = [remarkGfm];

const MarkdownCodeFrame: NonNullable<Components["pre"]> = ({ node, children }) => {
	const [feedback, setFeedback] = useState<string | null>(null);
	useEffect(() => {
		if (!feedback) return;
		const timer = setTimeout(() => setFeedback(null), 1600);
		return () => clearTimeout(timer);
	}, [feedback]);

	const code = node?.children[0];
	const text = code?.type === "element" ? code.children[0] : undefined;
	if (code?.type !== "element" || code.tagName !== "code" || (text && text.type !== "text")) {
		return <pre>{children}</pre>;
	}
	const source = (text?.value ?? "").replace(/\n$/, "");
	const classes = code.properties.className;
	const language = Array.isArray(classes)
		? classes
				.map(String)
				.find((name) => name.startsWith("language-"))
				?.slice("language-".length)
		: undefined;
	async function copy() {
		try {
			await browserHostIntegrations.writeClipboardText(source);
			setFeedback("Copied");
		} catch {
			setFeedback("Copy failed");
		}
	}
	return (
		<div className="kb-markdown-code-frame">
			<div className="flex items-center gap-2 px-3 text-xs text-muted-label">
				{language && <span className="truncate">{language}</span>}
				<button
					type="button"
					className="ml-auto shrink-0 py-1.5 text-readable-gray hover:text-text-primary"
					onClick={copy}
					aria-label={feedback ?? "Copy code"}
					aria-live="polite"
					disabled={!!feedback}
				>
					{feedback ?? "Copy"}
				</button>
			</div>
			<pre>{children}</pre>
		</div>
	);
};

const MarkdownCodeBlock: NonNullable<Components["code"]> = ({ className, children }) => {
	const match = /language-(\S+)/.exec(className ?? "");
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

const projectComponents: Components = { pre: MarkdownCodeFrame, code: MarkdownCodeBlock };
const standaloneComponents: Components = {
	...projectComponents,
	a: ({ children }) => <span>{children}</span>,
	img: ({ alt }) => <span className="text-readable-gray">{alt ? `[Image: ${alt}]` : "[Image omitted]"}</span>,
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
