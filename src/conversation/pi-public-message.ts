import { isJsonObject } from "./provider-record-utils.js";

type PiPublicMessage =
	| { kind: "public"; role: "user" | "assistant"; text: string | null }
	| { kind: "withheld"; reason: "pending" | "deferred" | "error" | "aborted" }
	| { kind: "ignored" }
	| { kind: "malformed" };

/** Decode only direct public text. Lineage, timing, retention and failure policy belong to each reader. */
export function decodePiPublicMessage(message: Record<string, unknown>): PiPublicMessage {
	const { role, content, stopReason } = message;
	if (role !== "user" && role !== "assistant") {
		return typeof role === "string" &&
			["system", "toolResult", "bashExecution", "custom", "branchSummary", "compactionSummary"].includes(role)
			? { kind: "ignored" }
			: { kind: "malformed" };
	}
	if (role === "user" && typeof content === "string") {
		return { kind: "public", role, text: content.trim() ? content : null };
	}
	if (!Array.isArray(content)) return { kind: "malformed" };
	const texts: string[] = [];
	for (const block of content) {
		if (!isJsonObject(block)) return { kind: "malformed" };
		if (block.type === "text" && typeof block.text === "string") {
			if (block.text.trim()) texts.push(block.text);
		} else if (
			role === "user" &&
			block.type === "image" &&
			typeof block.data === "string" &&
			typeof block.mimeType === "string"
		) {
			// Attachments are not text.
		} else if (
			role === "assistant" &&
			block.type === "thinking" &&
			(typeof block.thinking === "string" || block.redacted === true)
		) {
			// Neither reasoning nor redacted signatures are public.
		} else if (
			role === "assistant" &&
			block.type === "toolCall" &&
			typeof block.id === "string" &&
			typeof block.name === "string" &&
			isJsonObject(block.arguments)
		) {
			// Never descend into tools or their arguments.
		} else return { kind: "malformed" };
	}
	// Withholding a non-final reply must not hide malformed blocks from complete-history validation.
	if (role === "assistant") {
		switch (stopReason) {
			case "error":
			case "aborted":
			case "pending":
			case "deferred":
				return { kind: "withheld", reason: stopReason };
			case "stop":
			case "length":
			case "toolUse":
			case undefined: // Older exports and progress records may lack completion metadata.
				break;
			default:
				return { kind: "malformed" };
		}
	}
	return { kind: "public", role, text: texts.length ? texts.join("\n\n") : null };
}
