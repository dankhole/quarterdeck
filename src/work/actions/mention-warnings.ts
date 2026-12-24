export function slackMentionWarning(text: string): string | null {
	const broadcasts = new Set(
		[
			...text.matchAll(
				/<!(channel|here|everyone)(?:\|[^>\r\n]*)?>|(?:^|[^\p{L}\p{N}_@])@(channel|here|everyone)(?![\p{L}\p{N}_-])/giu,
			),
		].map(([, encoded, plain]) => (encoded ?? plain)?.toLowerCase()),
	);
	const recipients: string[] = [];
	if (broadcasts.has("channel") || broadcasts.has("everyone")) recipients.push("everyone in the conversation");
	if (broadcasts.has("here")) recipients.push("active members in the conversation");
	if (/<!subteam\^[A-Z][A-Z0-9]+(?:\|[^>\r\n]*)?>/i.test(text)) recipients.push("the mentioned Slack user groups");
	return recipients.length > 0 ? `Warning: This message may notify ${recipients.join("; ")}.` : null;
}

export function githubMentionWarning(text: string, draft: boolean): string | null {
	const teams = new Set<string>();
	for (const match of text.matchAll(
		/(?:^|[^\p{L}\p{N}_@])(@[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9][a-z0-9_-]*)(?![\p{L}\p{N}_-])/giu,
	)) {
		if (match[1]) {
			const team = match[1].toLowerCase();
			teams.add(team.length <= 80 ? team : `${team.slice(0, 79)}…`);
		}
		if (teams.size === 4) break;
	}
	if (teams.size === 0) return null;
	const examples = [...teams].slice(0, 3).join(", ");
	return `Warning: ${draft ? "After submission, this draft" : "This comment"} may notify members of GitHub teams (${examples}${teams.size > 3 ? ", and others" : ""}).`;
}

/** Put the warning first so a compact preview cannot cut it off. The approved text stays verbatim. */
export function previewWithText(heading: string, text: string, warning: string | null): string {
	return `${warning ? `${warning}\n\n` : ""}${heading}\n\n${text}`;
}
