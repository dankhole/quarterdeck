import { lstat, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { areFileSystemPathsEqual } from "../core/path-comparison.js";
import { isNodeError } from "../fs/node-error.js";
import { validateOpenedContainedRegularFile } from "../fs/validated-file-open.js";
import { readJsonlHeadRecord } from "./bounded-jsonl-head.js";
import { scanJsonlTail } from "./bounded-jsonl-tail.js";
import type { ConversationEntry, ConversationReadIssue } from "./contracts.js";
import type { ConversationReadLimits } from "./limits.js";
import { openPiProgressSource } from "./pi-progress-source.js";
import { isJsonObject } from "./provider-record-utils.js";
import { createNativeConversationEntryId } from "./stable-id.js";
import { normalizeConversationText } from "./text-normalization.js";
import type {
	ConversationProviderAdapter,
	ConversationProviderReadResult,
	ConversationReadAccounting,
	ConversationReadRecentInput,
	ConversationSourceLocatorInput,
	ConversationSourceLookup,
	ParsedProviderConversationEntry,
} from "./types.js";

interface PiEntry {
	id: string;
	parentId: string | null;
	byteOffset: number;
	entry: ConversationEntry | null;
	issues: ConversationReadIssue[];
}

function emptyAccounting(): ConversationReadAccounting {
	return { sourceBytesExamined: 0, recordsExamined: 0, lookupEntriesExamined: 0 };
}

/** Pi's saved v3 tree is append-only; only the last *complete* entry selects its branch. */
function parseEntry(
	value: unknown,
	byteOffset: number,
	sessionId: string,
	limits: Readonly<ConversationReadLimits>,
): PiEntry | null {
	if (
		!isJsonObject(value) ||
		typeof value.id !== "string" ||
		!value.id ||
		value.id.length > 512 ||
		!(
			value.parentId === null ||
			(typeof value.parentId === "string" && value.parentId.length > 0 && value.parentId.length <= 512)
		) ||
		value.parentId === value.id ||
		typeof value.timestamp !== "string" ||
		!Number.isFinite(Date.parse(value.timestamp))
	)
		return null;
	const id = value.id;
	let entry: ConversationEntry | null = null;
	const issues: ConversationReadIssue[] = [];
	if (value.type === "compaction" || value.type === "branch_summary") {
		if (
			typeof value.summary !== "string" ||
			(value.type === "compaction" && typeof value.firstKeptEntryId !== "string") ||
			(value.type === "branch_summary" && typeof value.fromId !== "string")
		)
			return null;
		const kind = value.type === "compaction" ? "compacted" : "history_gap";
		entry = {
			type: "boundary",
			kind,
			id: createNativeConversationEntryId({ providerId: "pi", sessionId, nativeId: id, kind }),
		};
	} else if (value.type === "message") {
		const message = value.message;
		if (!isJsonObject(message) || typeof message.role !== "string") return null;
		if (message.role === "user" || message.role === "assistant") {
			if (typeof message.timestamp !== "number" || !Number.isFinite(message.timestamp)) return null;
			if (
				message.role === "assistant" &&
				!["stop", "length", "toolUse", "error", "aborted", "pending", "deferred"].includes(
					String(message.stopReason),
				)
			)
				return null;
			if (
				message.role === "assistant" &&
				(message.stopReason === "error" ||
					message.stopReason === "aborted" ||
					message.stopReason === "pending" ||
					message.stopReason === "deferred")
			) {
				return { id, parentId: value.parentId, byteOffset, entry, issues };
			}
			const content = message.content;
			if (!(message.role === "user" && typeof content === "string") && !Array.isArray(content)) return null;
			const texts: string[] = [];
			if (typeof content === "string") texts.push(content);
			else if (Array.isArray(content))
				for (const block of content) {
					if (!isJsonObject(block)) return null;
					if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
					else if (
						block.type === "image" &&
						message.role === "user" &&
						typeof block.data === "string" &&
						typeof block.mimeType === "string"
					) {
						/* no attachments */
					} else if (
						block.type === "thinking" &&
						message.role === "assistant" &&
						(typeof block.thinking === "string" || block.redacted === true)
					) {
						/* private */
					} else if (
						block.type === "toolCall" &&
						message.role === "assistant" &&
						typeof block.id === "string" &&
						typeof block.name === "string" &&
						isJsonObject(block.arguments)
					) {
						/* private */
					} else return null;
				}
			const normalized = normalizeConversationText(
				texts.filter((text) => text.trim()).join("\n\n"),
				limits.maxMessageBytes,
			);
			if (normalized) {
				if (normalized.truncated) issues.push("message_truncated");
				if (normalized.unsafeCharactersReplaced) issues.push("invalid_unicode");
				entry = {
					type: "message",
					role: message.role,
					text: normalized.text,
					id: createNativeConversationEntryId({ providerId: "pi", sessionId, nativeId: id, kind: message.role }),
					recordedAt: Date.parse(value.timestamp),
				};
			}
		} else if (
			!["system", "toolResult", "bashExecution", "custom", "branchSummary", "compactionSummary"].includes(
				message.role,
			)
		)
			return null;
	} else if (
		![
			"model_change",
			"thinking_level_change",
			"usage",
			"custom",
			"custom_message",
			"context_edit",
			"label",
			"session_info",
		].includes(String(value.type))
	)
		return null;
	return { id, parentId: value.parentId, byteOffset, entry, issues };
}

function result(input: {
	entries?: ParsedProviderConversationEntry[];
	status: "available" | "degraded" | "session_mismatch" | "unsupported" | "unavailable";
	reason:
		| ConversationReadIssue
		| "source_identity_mismatch"
		| "format_unsupported"
		| "deadline_exceeded"
		| "source_read_failed"
		| null;
	hasOlder?: boolean;
	incomplete?: boolean;
	issues?: ConversationReadIssue[];
	accounting: ConversationReadAccounting;
}): ConversationProviderReadResult {
	const common = {
		entries: input.entries ?? [],
		hasOlder: input.hasOlder ?? false,
		incomplete: input.incomplete ?? true,
		issues: input.issues ?? [],
		accounting: input.accounting,
	};
	if (input.status === "available") return { ...common, status: "available", reason: null };
	if (input.status === "degraded")
		return {
			...common,
			status: "degraded",
			reason:
				input.reason === "source_identity_mismatch" ||
				input.reason === "format_unsupported" ||
				input.reason === "source_read_failed" ||
				input.reason === null
					? "malformed_record"
					: input.reason,
		};
	if (input.status === "session_mismatch")
		return { ...common, status: "session_mismatch", reason: "source_identity_mismatch" };
	if (input.status === "unsupported") return { ...common, status: "unsupported", reason: "format_unsupported" };
	return {
		...common,
		status: "unavailable",
		reason: input.reason === "deadline_exceeded" ? "deadline_exceeded" : "source_read_failed",
	};
}

export class PiConversationAdapter implements ConversationProviderAdapter {
	readonly providerId = "pi" as const;
	constructor(private readonly limits: Readonly<ConversationReadLimits>) {}

	async locateSource(input: ConversationSourceLocatorInput): Promise<ConversationSourceLookup> {
		const accounting = emptyAccounting();
		const hint = input.hint;
		if (
			hint?.providerId !== "pi" ||
			hint.providerSessionId !== input.providerSessionId ||
			!input.sessionInstanceId ||
			hint.sessionInstanceId !== input.sessionInstanceId
		)
			return { status: "source_missing", reason: "source_not_found", accounting };
		if (
			!input.sessionLaunchPath ||
			!isAbsolute(input.sessionLaunchPath) ||
			!isAbsolute(hint.sourcePath) ||
			hint.sourcePath.length > 4096
		)
			return { status: "invalid_source", reason: "source_path_invalid", accounting };
		if (Date.now() > input.deadlineAt) return { status: "unavailable", reason: "deadline_exceeded", accounting };
		try {
			const reportedStat = await lstat(hint.sourcePath);
			if (!reportedStat.isFile() || reportedStat.isSymbolicLink())
				return { status: "invalid_source", reason: "source_not_regular_file", accounting };
			const opened = await openPiProgressSource(hint);
			if (!opened) return { status: "invalid_source", reason: "source_not_regular_file", accounting };
			let fileStat: Awaited<ReturnType<typeof opened.fileHandle.stat>>;
			try {
				fileStat = await opened.fileHandle.stat();
			} catch {
				await opened.fileHandle.close().catch(() => undefined);
				throw new Error("Pi source stat failed");
			}
			if (Date.now() > input.deadlineAt) {
				await opened.fileHandle.close();
				return { status: "unavailable", reason: "deadline_exceeded", accounting };
			}
			if (!fileStat.isFile() || !Number.isSafeInteger(fileStat.size) || fileStat.size < 0) {
				await opened.fileHandle.close();
				return { status: "invalid_source", reason: "source_not_regular_file", accounting };
			}
			return {
				status: "available",
				accounting,
				source: {
					...opened,
					fileSize: fileStat.size,
					launchPath: input.sessionLaunchPath,
					reportedPath: hint.sourcePath,
				},
			};
		} catch (error) {
			return isNodeError(error, "ENOENT")
				? { status: "source_missing", reason: "source_not_found", accounting }
				: { status: "invalid_source", reason: "source_path_invalid", accounting };
		}
	}

	async readRecent(input: ConversationReadRecentInput): Promise<ConversationProviderReadResult> {
		const source = input.source;
		const accounting = emptyAccounting();
		try {
			const head = await readJsonlHeadRecord({
				fileHandle: source.fileHandle,
				fileSize: source.fileSize,
				maxBytes: input.remainingSourceBytes,
				maxRawRecordBytes: this.limits.maxRawRecordBytes,
				chunkBytes: this.limits.tailChunkBytes,
				deadlineAt: input.deadlineAt,
			});
			accounting.sourceBytesExamined += head.bytesExamined;
			accounting.recordsExamined += head.recordsExamined;
			if (Date.now() > input.deadlineAt)
				return result({ status: "unavailable", reason: "deadline_exceeded", accounting });
			if (
				head.kind !== "parsed" ||
				!isJsonObject(head.value) ||
				head.value.type !== "session" ||
				head.value.version !== 3 ||
				typeof head.value.id !== "string" ||
				typeof head.value.cwd !== "string" ||
				!isAbsolute(head.value.cwd) ||
				head.bytes.length >= source.fileSize
			)
				return result({ status: "unsupported", reason: "format_unsupported", accounting });
			if (head.bytesExamined >= input.remainingSourceBytes)
				return result({
					status: "degraded",
					reason: "source_byte_limit",
					accounting,
					issues: ["source_byte_limit"],
				});
			const newline = Buffer.alloc(1);
			const delimiter = await source.fileHandle.read(newline, 0, 1, head.bytes.length);
			accounting.sourceBytesExamined += 1;
			if (delimiter.bytesRead !== 1 || newline[0] !== 10)
				return result({ status: "unsupported", reason: "format_unsupported", accounting });
			if (
				head.value.id !== source.providerSessionId ||
				!source.launchPath ||
				!areFileSystemPathsEqual(await realpath(head.value.cwd), await realpath(source.launchPath))
			)
				return result({ status: "session_mismatch", reason: "source_identity_mismatch", accounting });
			const initialStat = await source.fileHandle.stat();
			const nodes = new Map<string, PiEntry>();
			let leaf: PiEntry | null = null;
			let barrier: ConversationReadIssue | null = null;
			let sufficient = false;
			const scan = await scanJsonlTail({
				fileHandle: source.fileHandle,
				fileSize: source.fileSize,
				maxBytes: Math.max(0, input.remainingSourceBytes - head.bytesExamined - 1),
				maxRecords: Math.max(0, input.remainingRecords - head.recordsExamined),
				maxRawRecordBytes: this.limits.maxRawRecordBytes,
				chunkBytes: this.limits.tailChunkBytes,
				deadlineAt: input.deadlineAt,
				onRecord: (raw) => {
					if (raw.kind === "parsed" && !raw.terminated && raw.byteOffset + raw.byteLength === source.fileSize) {
						barrier = "incomplete_tail";
						return false;
					}
					if (raw.kind !== "parsed") {
						barrier =
							raw.kind === "incomplete"
								? "incomplete_tail"
								: raw.kind === "oversized"
									? "oversized_record"
									: raw.kind === "invalid_unicode"
										? "invalid_unicode"
										: "malformed_record";
						return false;
					}
					if (isJsonObject(raw.value) && raw.value.type === "session" && raw.byteOffset === 0) return false;
					const node = parseEntry(raw.value, raw.byteOffset, source.providerSessionId, this.limits);
					if (!node || nodes.has(node.id)) {
						barrier = "malformed_record";
						return false;
					}
					leaf ??= node;
					nodes.set(node.id, node);
					let next: PiEntry | undefined | null = leaf;
					const visited = new Set<string>();
					let messages = 0;
					while (next && !visited.has(next.id)) {
						visited.add(next.id);
						if (next.entry?.type === "message") messages++;
						if (messages > input.maxMessages) {
							sufficient = true;
							return false;
						}
						next = next.parentId === null ? null : nodes.get(next.parentId);
					}
					if (next) {
						barrier = "history_reconstruction_incomplete";
						return false;
					}
					return true;
				},
			});
			accounting.sourceBytesExamined += scan.bytesExamined;
			accounting.recordsExamined += scan.recordsExamined;
			if (Date.now() > input.deadlineAt || (scan.deadlineReached && !scan.stoppedByConsumer))
				return result({ status: "unavailable", reason: "deadline_exceeded", accounting });
			const fileStat = await source.fileHandle.stat();
			const validation = await validateOpenedContainedRegularFile({
				canonicalRoot: source.canonicalRoot,
				canonicalPath: source.canonicalPath,
				pathStat: initialStat,
				fileHandle: source.fileHandle,
			});
			const currentPath = source.reportedPath ? await realpath(source.reportedPath) : source.canonicalPath;
			const pathStat = source.reportedPath ? await lstat(source.reportedPath) : await lstat(currentPath);
			if (
				validation.status !== "valid" ||
				!pathStat.isFile() ||
				pathStat.isSymbolicLink() ||
				!areFileSystemPathsEqual(currentPath, source.canonicalPath) ||
				pathStat.size !== source.fileSize ||
				pathStat.dev !== initialStat.dev ||
				pathStat.ino !== initialStat.ino ||
				pathStat.mtimeMs !== initialStat.mtimeMs ||
				pathStat.ctimeMs !== initialStat.ctimeMs ||
				fileStat.size !== initialStat.size ||
				fileStat.mtimeMs !== initialStat.mtimeMs ||
				scan.sourceChanged
			)
				return result({ status: "degraded", reason: "source_changed", accounting, issues: ["source_changed"] });
			const issues: ConversationReadIssue[] = barrier ? [barrier] : [];
			if (scan.limitReached) issues.push(scan.limitReached === "bytes" ? "source_byte_limit" : "record_limit");
			const entries: ParsedProviderConversationEntry[] = [];
			let next: PiEntry | undefined | null = leaf;
			const visited = new Set<string>();
			let messages = 0;
			let hasOlder = false;
			while (next && !visited.has(next.id)) {
				visited.add(next.id);
				if (next.entry?.type === "message" && ++messages > input.maxMessages) {
					hasOlder = true;
					break;
				}
				if (next.entry) {
					entries.push({ entry: next.entry, byteOffset: next.byteOffset });
					for (const issue of next.issues) if (!issues.includes(issue)) issues.push(issue);
				}
				if (next.parentId === null) {
					next = null;
					break;
				}
				const parent: PiEntry | undefined = nodes.get(next.parentId);
				if (!parent) {
					hasOlder = true;
					if (
						scan.reachedStart &&
						!barrier &&
						!scan.limitReached &&
						!sufficient &&
						!issues.includes("history_reconstruction_incomplete")
					)
						issues.push("history_reconstruction_incomplete");
					next = null;
					break;
				}
				next = parent;
			}
			if (next && !hasOlder) {
				hasOlder = true;
				if (!issues.includes("history_reconstruction_incomplete")) issues.push("history_reconstruction_incomplete");
			}
			if (barrier || scan.limitReached) hasOlder = true;
			const incomplete = Boolean(issues.length || (hasOlder && !sufficient && !scan.reachedStart));
			const degraded =
				issues.some((issue) => issue !== "source_byte_limit" && issue !== "record_limit") ||
				(issues.length > 0 && messages < input.maxMessages);
			return result({
				status: degraded ? "degraded" : "available",
				reason: degraded ? (issues[0] ?? "malformed_record") : null,
				entries: entries.reverse(),
				hasOlder,
				incomplete,
				issues,
				accounting,
			});
		} catch {
			return result({ status: "unavailable", reason: "source_read_failed", accounting });
		}
	}
}
