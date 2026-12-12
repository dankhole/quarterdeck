import { HighlightStyle } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";

export const quarterdeckEditorTheme = EditorView.theme(
	{
		"&": {
			height: "100%",
			backgroundColor: "var(--color-editor)",
			color: "var(--color-text-primary)",
			fontSize: "12.5px",
		},
		".cm-scroller": {
			fontFamily: 'ui-monospace, SFMono-Regular, "SF Mono", Consolas, "Liberation Mono", Menlo, monospace',
			lineHeight: "1.65",
		},
		".cm-content": {
			caretColor: "var(--color-text-primary)",
			padding: "8px 0 24px",
		},
		".cm-line": {
			padding: "0 16px 0 8px",
		},
		".cm-gutters": {
			backgroundColor: "var(--color-editor)",
			borderRight: "1px solid var(--color-border)",
			color: "var(--color-text-secondary)",
		},
		".cm-activeLine": {
			backgroundColor: "rgba(255, 255, 255, 0.035)",
		},
		".cm-activeLineGutter": {
			backgroundColor: "rgba(255, 255, 255, 0.055)",
			color: "color-mix(in srgb, var(--color-text-secondary) 80%, var(--color-text-primary))",
		},
		".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
			backgroundColor: "rgba(0, 132, 255, 0.76)",
		},
		"&.cm-focused": {
			outline: "none",
		},
		".cm-cursor": {
			borderLeftColor: "var(--color-text-primary)",
		},
		".cm-content[data-definition-link]": {
			cursor: "pointer",
		},
		".cm-selectionMatch": {
			backgroundColor: "rgba(0, 132, 255, 0.18)",
		},
		".cm-selectionMatch-main": {
			backgroundColor: "rgba(0, 132, 255, 0.28)",
			outline: "1px solid rgba(0, 132, 255, 0.5)",
		},
		".cm-searchMatch .cm-selectionMatch": {
			backgroundColor: "transparent",
			outline: "none",
		},
		".cm-searchMatch": {
			backgroundColor: "rgba(210, 153, 34, 0.48)",
			outline: "1px solid rgba(210, 153, 34, 0.5)",
		},
		".cm-searchMatch-selected": {
			backgroundColor: "rgba(0, 132, 255, 0.72)",
			outline: "1px solid rgba(255, 255, 255, 0.35)",
		},
		".cm-panels": {
			backgroundColor: "var(--color-surface-2)",
			color: "color-mix(in srgb, var(--color-text-secondary) 80%, var(--color-text-primary))",
			borderColor: "var(--color-border)",
		},
		".cm-panels.cm-panels-top": {
			borderBottom: "1px solid var(--color-border)",
		},
		".cm-panels.cm-panels-bottom": {
			borderTop: "1px solid var(--color-border)",
		},
		".cm-search": {
			alignItems: "center",
			gap: "6px",
			padding: "6px 8px",
			fontSize: "12px",
		},
		".cm-search input": {
			backgroundColor: "var(--color-surface-1)",
			border: "1px solid var(--color-border-bright)",
			borderRadius: "6px",
			color: "var(--color-text-primary)",
			fontSize: "12px",
			padding: "3px 6px",
		},
		".cm-search button": {
			backgroundColor: "var(--color-surface-2)",
			border: "1px solid var(--color-border)",
			borderRadius: "6px",
			color: "var(--color-text-primary)",
			fontSize: "12px",
			minHeight: "24px",
			padding: "3px 8px",
		},
		".cm-search button:hover": {
			color: "var(--color-text-primary)",
			backgroundColor: "var(--color-surface-4)",
			borderColor: "var(--color-border-bright)",
		},
		".cm-search button[name='close']": {
			fontSize: "18px",
			lineHeight: "16px",
			minWidth: "26px",
			padding: "2px 7px",
		},
		".cm-search label": {
			color: "var(--color-text-tertiary)",
		},
	},
	{ dark: true },
);

function syntaxInk(color: string, group?: "comment" | "keyword" | "detail"): string {
	return group
		? `color-mix(in srgb, ${color} var(--editor-${group}-ink-strength, 100%), var(--color-text-primary))`
		: color;
}

export const quarterdeckHighlightStyle = HighlightStyle.define([
	{
		tag: tags.comment,
		color: syntaxInk("var(--editor-syntax-comment, var(--color-text-secondary))", "comment"),
		fontStyle: "italic",
	},
	{
		tag: [tags.keyword, tags.controlKeyword, tags.moduleKeyword, tags.operatorKeyword],
		color: syntaxInk("var(--editor-syntax-keyword)", "keyword"),
	},
	{
		tag: [tags.string, tags.character, tags.attributeValue],
		color: syntaxInk("var(--editor-syntax-string)"),
	},
	{ tag: [tags.number, tags.integer, tags.float, tags.bool, tags.null, tags.atom], color: syntaxInk("#B5CEA8") },
	{ tag: [tags.regexp, tags.escape, tags.special(tags.string)], color: syntaxInk("#D7BA7D") },
	{
		tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
		color: syntaxInk("var(--editor-syntax-function)", "detail"),
	},
	{ tag: [tags.typeName, tags.className, tags.definition(tags.typeName)], color: syntaxInk("#4EC9B0", "detail") },
	{ tag: [tags.propertyName, tags.attributeName], color: syntaxInk("#9CDCFE") },
	{
		tag: [tags.variableName, tags.definition(tags.variableName), tags.standard(tags.variableName)],
		color: "var(--color-text-primary)",
	},
	{ tag: [tags.tagName, tags.angleBracket], color: syntaxInk("#79C0FF", "detail") },
	{ tag: [tags.operator, tags.punctuation, tags.bracket], color: syntaxInk("#D4D4D4") },
	{ tag: [tags.heading, tags.strong], color: syntaxInk("#DCDCAA"), fontWeight: "600" },
	{ tag: tags.emphasis, fontStyle: "italic" },
	{ tag: tags.link, color: syntaxInk("#4FC1FF", "detail"), textDecoration: "underline" },
	{
		tag: tags.invalid,
		color: syntaxInk("var(--editor-syntax-invalid, var(--color-readable-status-red))"),
		textDecoration: "underline",
	},
]);
