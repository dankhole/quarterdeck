const MAX_BODY_CHARS = 100_000;
const MAX_ADF_DEPTH = 40;
const MAX_ADF_NODES = 20_000;

function nodeRecord(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/** Return display text only: no HTML, link markup, media, or user-provided attributes as markup. */
export function jiraDescription(value: unknown): string | null {
	if (typeof value === "string") return value.slice(0, MAX_BODY_CHARS).trim() || null;
	const root = nodeRecord(value);
	if (root?.type !== "doc") return null;

	const parts: string[] = [];
	let chars = 0;
	let nodes = 0;
	const append = (text: string) => {
		const part = text.slice(0, MAX_BODY_CHARS - chars);
		parts.push(part);
		chars += part.length;
	};
	const full = () => chars >= MAX_BODY_CHARS || nodes >= MAX_ADF_NODES;

	function visit(nodeValue: unknown, depth: number, inListItem = false): void {
		if (full()) return;
		nodes++;
		if (depth > MAX_ADF_DEPTH) return;
		const node = nodeRecord(nodeValue);
		if (!node) return;
		switch (node.type) {
			case "text":
				// Jira link marks contribute their visible label only.
				if (typeof node.text === "string") append(node.text);
				return;
			case "hardBreak":
				append("\n");
				return;
			case "mention": {
				const label = nodeRecord(node.attrs)?.text;
				if (typeof label === "string") append(label);
				return;
			}
			case "inlineCard": {
				const url = nodeRecord(node.attrs)?.url;
				if (typeof url === "string" && /^https?:\/\/[^\s]+$/i.test(url)) append(url);
				return;
			}
			case "listItem":
				append("- ");
				break;
		}
		if (Array.isArray(node.content)) {
			for (const child of node.content) {
				if (full()) break;
				visit(child, depth + 1, node.type === "listItem");
			}
		}
		switch (node.type) {
			case "paragraph":
				append(inListItem ? "\n" : "\n\n");
				break;
			case "heading":
			case "codeBlock":
			case "bulletList":
			case "orderedList":
				append("\n\n");
				break;
			case "tableCell":
			case "tableHeader":
				append(" ");
				break;
			case "tableRow":
				append("\n");
				break;
		}
	}

	visit(root, 0);
	return parts.join("").trim() || null;
}
