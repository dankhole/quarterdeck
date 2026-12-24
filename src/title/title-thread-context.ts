import type { ConversationEntry, ConversationMessageEntry } from "../conversation/contracts";

export const MAX_TITLE_CONTEXT_LENGTH = 6_000;
const USER_CONTEXT_BUDGET = 3_200;
const ASSISTANT_CONTEXT_BUDGET = 2_000;
const MAX_MESSAGES_PER_ROLE = 8;
const SHORT_REPLY_LENGTH = 120;
const MAX_ASSISTANT_MESSAGE_LENGTH = 700;
const COMPLETION_LABEL = "Recorded assistant completion (turn not matched to transcript):\n";
const TRANSCRIPT_GAP = "[History gap]";

function isLowSurrogateAt(text: string, index: number): boolean {
	const code = text.charCodeAt(index);
	return code >= 0xdc00 && code <= 0xdfff;
}

/** Retain closing requests/corrections as well as the opening subject. */
export function limitTitleContext(text: string, maxLength: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= maxLength) return trimmed;
	const marker = "\n[…]\n";
	const room = Math.max(0, maxLength - marker.length);
	const headLength = room > 0 ? Math.ceil(room / 2) : Math.max(0, maxLength);
	const headEnd = headLength > 0 && isLowSurrogateAt(trimmed, headLength) ? headLength - 1 : headLength;
	const head = trimmed.slice(0, headEnd);
	if (room === 0) return head;
	const tailStart = trimmed.length - (room - headLength);
	const tail = trimmed.slice(isLowSurrogateAt(trimmed, tailStart) ? tailStart + 1 : tailStart);
	return `${head}${marker}${tail}`;
}

/** A small, deterministic transcript window; user steering cannot be crowded out by long replies. */
export function buildTitleThreadContext({
	prompt,
	entries,
	finalMessage,
}: {
	prompt: string | null | undefined;
	entries: readonly ConversationEntry[];
	finalMessage?: string | null;
}): string | null {
	const messages: (ConversationMessageEntry & { segment: number })[] = [];
	let segment = 0;
	let possibleGaps = 0;
	for (const entry of entries) {
		if (entry.type === "boundary") {
			segment++;
			continue;
		}
		const text = entry.text.trim();
		if (!text) continue;
		const previous = messages.at(-1);
		if (previous && previous.segment !== segment) possibleGaps++;
		messages.push({ ...entry, text, segment });
	}

	const finalText = finalMessage?.trim();
	const normalizedFinal = finalText?.replace(/\s+/g, " ");
	const alreadyInTranscript =
		normalizedFinal &&
		messages.some((entry) => entry.role === "assistant" && entry.text.replace(/\s+/g, " ") === normalizedFinal);
	if (messages.length === 0 && !finalText) {
		return prompt?.trim() ? limitTitleContext(prompt, MAX_TITLE_CONTEXT_LENGTH) : null;
	}

	// Charge gap markers to the assistant budget so headings, background and the current title still fit.
	const gapBudget = Math.min(possibleGaps, MAX_MESSAGES_PER_ROLE * 2 - 1) * (TRANSCRIPT_GAP.length + 2);
	const remaining = { user: USER_CONTEXT_BUDGET, assistant: ASSISTANT_CONTEXT_BUDGET - gapBudget };
	const counts = { user: 0, assistant: 0 };
	const selected = new Map<number, string>();
	const labels = { user: "User:\n", assistant: "Assistant:\n" };
	function select(index: number, textLimit: number): boolean {
		const entry = messages[index];
		if (!entry || selected.has(index) || counts[entry.role] >= MAX_MESSAGES_PER_ROLE) return false;
		const label = labels[entry.role];
		const available = remaining[entry.role] - label.length - 2;
		if (available < Math.min(entry.text.length, 80)) return false;
		const part = `${label}${limitTitleContext(entry.text, Math.min(available, textLimit))}`;
		selected.set(index, part);
		remaining[entry.role] -= part.length + 2;
		counts[entry.role]++;
		return true;
	}

	const proposals: number[] = [];
	for (let index = messages.length - 1; index >= 0; index--) {
		const reply = messages[index];
		if (reply?.role !== "user" || !select(index, 1_000)) continue;
		const preceding = messages[index - 1];
		// Short replies can depend on the previous turn (e.g. “yes, do that”).
		if (
			reply.text.length <= SHORT_REPLY_LENGTH &&
			preceding?.role === "assistant" &&
			preceding.segment === reply.segment
		) {
			proposals.push(index - 1);
		}
	}
	// Give each retained short reply room for its preceding assistant turn before filling with newer commentary.
	if (proposals.length > 0) {
		const proposalLimit = Math.floor(remaining.assistant / proposals.length) - labels.assistant.length - 2;
		for (const index of proposals) select(index, Math.min(MAX_ASSISTANT_MESSAGE_LENGTH, proposalLimit));
	}

	for (let index = messages.length - 1; index >= 0; index--) {
		if (messages[index]?.role === "assistant") select(index, MAX_ASSISTANT_MESSAGE_LENGTH);
	}

	// Hook activity has no reliable transcript position and must not displace retained turns.
	// If there is room, render it separately rather than as a reply to the latest user text.
	const completionBudget = remaining.assistant - COMPLETION_LABEL.length - 2;
	const completion =
		finalText && !alreadyInTranscript && completionBudget >= Math.min(finalText.length, 80)
			? `${COMPLETION_LABEL}${limitTitleContext(finalText, Math.min(completionBudget, MAX_ASSISTANT_MESSAGE_LENGTH))}`
			: null;
	const parts: string[] = [];
	if (selected.size > 0) {
		const turns: string[] = [];
		let previousSegment: number | undefined;
		for (const [index, part] of [...selected].sort(([left], [right]) => left - right)) {
			const currentSegment = messages[index]?.segment;
			if (previousSegment !== undefined && previousSegment !== currentSegment) turns.push(TRANSCRIPT_GAP);
			turns.push(part);
			previousSegment = currentSegment;
		}
		parts.push(`Recent conversation (chronological):\n${turns.join("\n\n")}`);
	}
	if (completion) parts.push(completion);
	if (prompt?.trim()) parts.push(`Original request (background only):\n${limitTitleContext(prompt, 480)}`);
	return parts.join("\n\n");
}
