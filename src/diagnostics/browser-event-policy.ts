import { z } from "zod";

import type { BrowserDiagnosticCandidate } from "../core/api/diagnostics.js";
import { isProjectIdComponent } from "../core/project-id.js";
import type { DiagnosticAdmissionProfile } from "./recording-policy.js";

type BrowserMetadata = Pick<BrowserDiagnosticCandidate, "context" | "payload">;
type BrowserRecord = BrowserMetadata & Pick<BrowserDiagnosticCandidate, "name" | "kind"> & { essential: boolean };

const count = z.number().int().nonnegative();
const empty = z.object({});
// Match project index components without reading or hydrating the registry.
// Omit an invalid attribution rather than losing the underlying event.
const projectContext = z
	.object({
		projectId: z.string().refine(isProjectIdComponent).optional(),
	})
	.catch({});
const streamState = z.object({
	context: empty,
	payload: z.object({ reasonClass: z.literal("RuntimeStreamError").optional(), reasonLength: count.optional() }),
});

// Only these renderer info events bypass deep-recording scope.
const essentialEvents = new Map<string, z.ZodType<BrowserMetadata>>([
	[
		"browser.started",
		z.object({ context: empty, payload: z.object({ viewportWidth: count, viewportHeight: count }) }),
	],
	["browser.runtime_stream_connected", streamState],
	[
		"browser.runtime_stream_reconnecting",
		z.object({ context: empty, payload: z.object({ attempt: z.number().int().positive(), delayMs: count }) }),
	],
	["browser.project_hydration_cleared", z.object({ context: projectContext, payload: empty })],
	[
		"browser.project_hydration_applied",
		z.object({
			context: projectContext,
			payload: z.object({
				incomingRevision: count,
				boardAction: z.enum(["hydrate", "confirm_cache", "skip"]),
				hasOptimisticOverlay: z.boolean(),
				servedFromCache: z.boolean(),
			}),
		}),
	],
]);

const errorClass = z
	.enum(["Error", "TypeError", "SyntaxError", "RangeError", "AbortError", "TimeoutError", "ZodError", "UnknownError"])
	.catch("UnknownError");
const failure = z.object({ errorClass });
const buildId = z
	.union([z.uuid(), z.literal("development")])
	.nullable()
	.catch(null);
const otherEvents = new Map<string, z.ZodType<BrowserMetadata>>([
	["browser.runtime_stream_disconnected", streamState],
	["browser.runtime_message_rejected", z.object({ context: empty, payload: failure })],
	["browser.diagnostic_snapshot_failed", z.object({ context: empty, payload: failure })],
	["browser.diagnostic_records_dropped", z.object({ context: empty, payload: z.object({ dropped: count }) })],
	["browser.project_refresh_failed", z.object({ context: projectContext, payload: failure })],
	[
		"browser.project_hydration_ignored",
		z.object({ context: projectContext, payload: z.object({ incomingRevision: count }) }),
	],
	[
		"browser.lifecycle_board_command_rejected",
		z.object({ context: projectContext, payload: z.object({ commandCount: count }) }),
	],
	[
		"browser.runtime_protocol_mismatch",
		z.object({
			context: empty,
			payload: z.object({
				action: z.literal("blocked"),
				browserBuildId: buildId,
				runtimeBuildId: buildId,
				browserProtocolVersion: count,
				runtimeProtocolVersion: count.nullable(),
			}),
		}),
	],
]);

const logSummary = z.object({
	tag: z
		.enum([
			"console",
			"persistent-terminal-session",
			"slot-renderer",
			"slot-socket",
			"slot-visibility-lifecycle",
			"task-lifecycle",
			"terminal-dedicated-registry",
			"terminal-panels",
			"terminal-pool",
			"terminal-session-handle",
			"terminal-viewport",
			"toast",
			"trash-workflow",
			"uncaught",
			"unclassified",
			"unhandled-rejection",
			"ws-stream",
		])
		.catch("unclassified"),
	messageLength: count,
	dataSummary: z
		.object({
			type: z.enum([
				"array",
				"bigint",
				"boolean",
				"error",
				"function",
				"null",
				"number",
				"object",
				"string",
				"symbol",
			]),
			entryCount: count.optional(),
			fieldCount: count.optional(),
			errorClass: errorClass.optional(),
		})
		.nullish(),
});

/** Severity controls admission, never which renderer-provided strings may be recorded. */
export function classifyBrowserRecord(
	candidate: BrowserDiagnosticCandidate,
	profile: DiagnosticAdmissionProfile,
): BrowserRecord | null {
	const { kind, name, level } = candidate;
	if (profile === "agent-lab") {
		return { kind, name, context: candidate.context, payload: candidate.payload, essential: false };
	}
	if (kind === "event") {
		const essential = essentialEvents.get(name);
		const parsed = (essential ?? otherEvents.get(name))?.safeParse(candidate);
		if (parsed?.success) return { kind, name, essential: Boolean(essential) && level === "info", ...parsed.data };
	} else if (kind === "log") {
		const parsed = logSummary.safeParse(candidate.payload);
		if (parsed.success) {
			return { kind, name: `log.${parsed.data.tag}`, context: {}, payload: parsed.data, essential: false };
		}
	}
	if (level !== "warn" && level !== "error") return null;
	return { kind: "event", name: "browser.unclassified", context: {}, payload: {}, essential: false };
}
