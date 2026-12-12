import { Children } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "@/components/ui/cn";

const REMARK_PLUGINS = [remarkGfm];
const HEADING_CLASS_NAME = "m-0 text-[13px] font-semibold leading-[1.55] text-text-primary";
const SENTENCES = new Intl.Segmenter(undefined, { granularity: "sentence" });
const CELL_CLASS_NAME = "p-0 pr-2 text-left align-top";

// Only parser-produced Markdown elements are admitted. URL-bearing elements and
// GFM checkboxes render as inert text; no source props are spread onto the DOM.
const PREVIEW_ELEMENTS = [
	"p",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"strong",
	"em",
	"del",
	"a",
	"img",
	"ul",
	"ol",
	"li",
	"blockquote",
	"pre",
	"code",
	"table",
	"thead",
	"tbody",
	"tr",
	"th",
	"td",
	"hr",
	"br",
	"input",
];

const PREVIEW_COMPONENTS: Components = {
	p: ({ children }) => <p className="m-0">{children}</p>,
	strong: ({ children }) => <strong className="font-semibold text-text-primary">{children}</strong>,
	h1: ({ children }) => <h1 className={HEADING_CLASS_NAME}>{children}</h1>,
	h2: ({ children }) => <h2 className={HEADING_CLASS_NAME}>{children}</h2>,
	h3: ({ children }) => <h3 className={HEADING_CLASS_NAME}>{children}</h3>,
	h4: ({ children }) => <h4 className={HEADING_CLASS_NAME}>{children}</h4>,
	h5: ({ children }) => <h5 className={HEADING_CLASS_NAME}>{children}</h5>,
	h6: ({ children }) => <h6 className={HEADING_CLASS_NAME}>{children}</h6>,
	a: ({ children }) => <span>{children}</span>,
	img: ({ alt }) => <span>{alt}</span>,
	input: ({ checked }) => <span>{checked ? "[x]" : "[ ]"}</span>,
	ul: ({ children }) => <ul className="mt-0.5 list-disc pl-[18px]">{children}</ul>,
	ol: ({ children, start }) => (
		<ol className="mt-0.5 list-decimal pl-[18px]" start={start}>
			{children}
		</ol>
	),
	li: ({ children }) => <li className="m-0 p-0">{children}</li>,
	blockquote: ({ children }) => (
		<blockquote className="m-0 border-l-2 border-border-bright pl-2">{children}</blockquote>
	),
	pre: ({ children }) => (
		<pre className="kb-markdown-code m-0 whitespace-pre-wrap font-mono text-[12px] leading-[18px]">{children}</pre>
	),
	code: ({ children }) => (
		<code className="kb-markdown-code whitespace-pre-wrap rounded-sm bg-surface-2 font-mono text-[12px] leading-[18px] text-text-primary">
			{children}
		</code>
	),
	table: ({ children }) => (
		<table className="m-0 w-full table-fixed border-collapse text-[12px] leading-[18px]">{children}</table>
	),
	th: ({ children }) => <th className={cn(CELL_CLASS_NAME, "font-semibold")}>{children}</th>,
	td: ({ children }) => <td className={CELL_CLASS_NAME}>{children}</td>,
	hr: () => <hr className="m-0 border-border" />,
};

// Emphasize a plain-text lead after parsing. Don't splice Markdown delimiters
// into agent output, or reformat headings and leads with inline markup.
const RESPONSE_COMPONENTS: Components = {
	...PREVIEW_COMPONENTS,
	p: ({ children, node }) => {
		const [lead, ...rest] = Children.toArray(children);
		if (typeof lead !== "string" || node?.position?.start.offset !== 0) return <p className="m-0">{children}</p>;
		const sentence = SENTENCES.segment(lead).containing(0)?.segment.trimEnd();
		if (!sentence || !/[.!?。！？]["'”’)]?$/u.test(sentence)) return <p className="m-0">{children}</p>;
		return (
			<p className="m-0">
				<strong className="font-semibold text-text-primary">{sentence}</strong>
				{lead.slice(sentence.length)}
				{rest}
			</p>
		);
	},
};

export function BoardResponsePreview({
	text,
	className,
	emphasizeLead = false,
}: {
	text: string;
	className?: string;
	emphasizeLead?: boolean;
}): React.ReactElement {
	return (
		<div
			data-board-response-preview
			className={cn(
				// Clamp the whole preview and cap its height even for nested Markdown blocks.
				"line-clamp-4 max-h-[80.6px] min-w-0 wrap-anywhere text-[13px] leading-[1.55] font-normal",
				className,
			)}
		>
			<Markdown
				remarkPlugins={REMARK_PLUGINS}
				allowedElements={PREVIEW_ELEMENTS}
				components={emphasizeLead ? RESPONSE_COMPONENTS : PREVIEW_COMPONENTS}
				skipHtml
			>
				{text.slice(0, 500)}
			</Markdown>
		</div>
	);
}
