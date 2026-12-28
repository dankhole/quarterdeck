import { decodePiPublicMessage } from "./pi-public-message.js";
import { isJsonObject } from "./provider-record-utils.js";

export interface PiProgressEntry {
	id: string;
	parentId: string | null;
	recordedAt: number;
	/** Only persisted foreground assistant text; never extension or nested tool content. */
	text: string | null;
	boundary: boolean;
	invalidatesPreview: boolean;
	editedEntryId: string | null;
}

const METADATA_TYPES = new Set([
	"model_change",
	"thinking_level_change",
	"usage",
	"custom",
	"custom_message",
	"context_edit",
	"label",
	"session_info",
]);
const MAX_ID_LENGTH = 512;

/** Read-only subset of Pi v3. Unknown shapes invalidate progress, not provider history. */
export function parsePiProgressEntry(value: unknown): PiProgressEntry | null {
	if (
		!isJsonObject(value) ||
		typeof value.id !== "string" ||
		!value.id ||
		value.id.length > MAX_ID_LENGTH ||
		!(
			value.parentId === null ||
			(typeof value.parentId === "string" && value.parentId.length > 0 && value.parentId.length <= MAX_ID_LENGTH)
		) ||
		value.parentId === value.id ||
		typeof value.timestamp !== "string"
	)
		return null;
	const recordedAt = Date.parse(value.timestamp);
	if (!Number.isFinite(recordedAt)) return null;
	const result: PiProgressEntry = {
		id: value.id,
		parentId: value.parentId,
		recordedAt,
		text: null,
		boundary: value.type === "branch_summary" || value.type === "compaction",
		invalidatesPreview: false,
		editedEntryId: null,
	};
	if (value.type === "context_edit") {
		if (typeof value.targetId !== "string" || !value.targetId || value.targetId.length > MAX_ID_LENGTH) return null;
		result.editedEntryId = value.targetId;
	}
	if (result.boundary || (typeof value.type === "string" && METADATA_TYPES.has(value.type))) return result;
	if (value.type !== "message" || !isJsonObject(value.message)) return null;
	const message = value.message;
	if (message.role === "user") return result;
	const decoded = decodePiPublicMessage(message);
	if (decoded.kind === "ignored") return result;
	if (decoded.kind === "malformed" || typeof message.timestamp !== "number" || !Number.isFinite(message.timestamp))
		return null;
	if (decoded.kind === "withheld") {
		// Pending replies are not persisted by supported Pi; treat one as ambiguous lineage.
		if (decoded.reason === "pending") return null;
		result.invalidatesPreview = true;
	} else result.text = decoded.text;
	return result;
}
