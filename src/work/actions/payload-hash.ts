import { createHash } from "node:crypto";
import type { WorkActionPayload } from "../../core/api/work.js";

function canonicalize(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonicalize);
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		return Object.fromEntries(
			Object.keys(record)
				.filter((key) => record[key] !== undefined)
				.sort()
				.map((key) => [key, canonicalize(record[key])]),
		);
	}
	return value;
}

/** sha256 of the canonical (sorted-key) payload JSON. Approval must quote this exact hash. */
export function hashWorkActionPayload(payload: WorkActionPayload): string {
	return createHash("sha256")
		.update(JSON.stringify(canonicalize(payload)))
		.digest("hex");
}
