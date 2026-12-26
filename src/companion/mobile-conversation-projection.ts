import { createHash } from "node:crypto";
import type { ConversationReadResult } from "../conversation/contracts.js";
import { MOBILE_MAX_CONVERSATION_BYTES, type MobileConversation } from "./mobile-protocol.js";
import { assertRelayConversationBytes } from "./relay-projection-budget.js";

const MAX_FALLBACK_BYTES = 4096;
const MAX_MESSAGE_BYTES = 32 * 1024;
const MAX_ENTRIES = 28;

function digest(parts: unknown[]): string {
	return createHash("sha256").update(JSON.stringify(parts)).digest("base64url");
}

/** Never split a UTF-8 code point or expose more than the wire budget. */
function boundedText(text: string, maximum: number): string {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= maximum) return text;
	let end = maximum;
	while (end > 0) {
		const byte = bytes[end];
		if (byte === undefined || (byte & 0xc0) !== 0x80) break;
		end--;
	}
	return bytes.subarray(0, end).toString("utf8");
}

export function conversationGeneration(input: {
	grantId: string;
	projectId: string;
	projectPath: string;
	taskId: string;
	taskCreatedAt: number;
	agentId: string | null;
	providerSessionId: string | null;
	sessionInstanceId: string | null;
	pid: number | null;
}): string {
	return digest(["mobile-conversation", input]);
}

/** Only an already-validated ConversationReadService result can supply chronological entries.
 * Authoritative card/summary fallback is separate, so no missing turns are manufactured.
 */
export function projectMobileConversation(input: {
	projectId: string;
	projectToken: string;
	taskId: string;
	taskCreatedAt: number;
	generation: string;
	liveness: MobileConversation["liveness"];
	prompt: string;
	savedReply: string | null;
	read: ConversationReadResult | null;
}): MobileConversation {
	const { read } = input;
	const entries: MobileConversation["entries"] = [];
	let partial = Boolean(read?.hasOlder || read?.incomplete || read?.status === "degraded");
	if (read?.status === "available" || read?.status === "degraded") {
		for (const entry of read.entries) {
			const id = digest([input.generation, entry.id]);
			if (entry.type === "boundary") {
				entries.push({ id, role: "boundary", text: "", boundaryKind: entry.kind });
			} else if (entry.role === "user" || entry.role === "assistant") {
				const text = boundedText(entry.text, MAX_MESSAGE_BYTES);
				if (text.length === 0) continue;
				if (text !== entry.text) partial = true;
				entries.push({
					id,
					role: entry.role,
					text,
					...(entry.recordedAt == null ? {} : { recordedAt: entry.recordedAt }),
				});
			}
		}
	}
	let trimmed = false;
	if (entries.length > MAX_ENTRIES) {
		entries.splice(0, entries.length - MAX_ENTRIES);
		partial = trimmed = true;
	}
	const fallback: MobileConversation["fallback"] = [];
	// A boundary-only read cannot present a conversation. Do not let markers
	// hide the separately labeled authoritative prompt/reply fallback.
	if (!entries.some((entry) => entry.role === "user" || entry.role === "assistant")) {
		if (entries.length) {
			entries.length = 0;
			partial = true;
		}
		const prompt = boundedText(input.prompt.trim(), MAX_FALLBACK_BYTES);
		const savedReply = boundedText(input.savedReply?.trim() ?? "", MAX_FALLBACK_BYTES);
		if (prompt) fallback.push({ label: "task_prompt", text: prompt });
		if (savedReply) fallback.push({ label: "saved_reply", text: savedReply });
		if (prompt !== input.prompt.trim() || savedReply !== (input.savedReply?.trim() ?? "")) partial = true;
	}
	const response: MobileConversation = {
		kind: "conversation",
		projectId: input.projectId,
		projectToken: input.projectToken,
		taskId: input.taskId,
		taskCreatedAt: input.taskCreatedAt,
		generation: input.generation,
		liveness: input.liveness,
		entries,
		availability: read?.status === "available" || read?.status === "degraded" ? read.status : "unavailable",
		partial,
		fallback,
	};
	// Never silently trim a message mid-content to fit a frame. Drop oldest entries and mark the page partial.
	while (
		Buffer.byteLength(JSON.stringify(response), "utf8") > MOBILE_MAX_CONVERSATION_BYTES &&
		response.entries.length
	) {
		response.entries.shift();
		response.partial = trimmed = true;
	}
	if (trimmed && response.entries.length) {
		// This boundary is presentation, never a fabricated provider record. Keep the
		// newest entry intact while making our own budget truncation explicit.
		const gap: MobileConversation["entries"][number] = {
			id: digest([input.generation, "mobile-history-gap", response.entries[0]?.id]),
			role: "boundary",
			text: "",
			boundaryKind: "history_gap",
		};
		if (response.entries[0]?.role !== "boundary" || response.entries[0].boundaryKind !== "history_gap") {
			response.entries.unshift(gap);
		}
		while (
			response.entries.length > MAX_ENTRIES ||
			Buffer.byteLength(JSON.stringify(response), "utf8") > MOBILE_MAX_CONVERSATION_BYTES
		) {
			response.entries.splice(1, 1);
		}
	}
	assertRelayConversationBytes(response);
	return response;
}
