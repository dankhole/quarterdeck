import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import http from "node:http";
import { isAbsolute } from "node:path";
import { activatePiLiveSettings } from "./pi-live-settings.runtime.js";
import { boundHookReplyText, buildHookIngestRequest } from "../commands/hook-metadata.js";
import { createHookDeliveryIdGenerator } from "../hook-delivery-order.js";
import { abandonPublishedHook, deliverPublishedHook, HookPublicationUnavailableError, publishReliableHook } from "../hook-reliable-delivery.js";

const HOOK_COMMAND_ENV = "__QUARTERDECK_PI_HOOK_COMMAND_ENV__";
// Published only while the runtime's loopback hook HTTP channel is active;
// when present, best-effort activity hooks POST here in-process instead of
// spawning `hooks notify` (see `emitQuarterdeckHook`). Reliable lifecycle
// hooks publish through the shared in-process outbox independently.
const HOOK_HTTP_URL_ENV = "__QUARTERDECK_PI_HOOK_HTTP_URL_ENV__";
const WORKTREE_TRUST_SCOPE_ENV = "__QUARTERDECK_PI_WORKTREE_TRUST_SCOPE_ENV__";
// Identity/credential env names and header names below must stay byte-for-byte
// in sync with `hook-http-channel.ts` (`QUARTERDECK_HOOK_HTTP_TOKEN_ENV`,
// `HOOK_HTTP_*_HEADER`) and `hook-runtime-context.ts` (`QUARTERDECK_HOOK_*_ENV`);
// keep runtime channel/session modules out of this narrow asset; a test asserts equality.
const HOOK_HTTP_TOKEN_ENV = "QUARTERDECK_HOOK_HTTP_TOKEN";
const HOOK_HTTP_TASK_ID_ENV = "QUARTERDECK_HOOK_TASK_ID";
const HOOK_HTTP_PROJECT_ID_ENV = "QUARTERDECK_HOOK_PROJECT_ID";
const HOOK_HTTP_SESSION_INSTANCE_ID_ENV = "QUARTERDECK_HOOK_SESSION_INSTANCE_ID";
const HOOK_HTTP_TOKEN_HEADER = "x-quarterdeck-hook-token";
const HOOK_HTTP_TASK_ID_HEADER = "x-quarterdeck-hook-task-id";
const HOOK_HTTP_PROJECT_ID_HEADER = "x-quarterdeck-hook-project-id";
const HOOK_HTTP_SESSION_INSTANCE_ID_HEADER = "x-quarterdeck-hook-session-instance-id";
// Best-effort events do not participate in reliable lifecycle delivery.
const HOOK_HTTP_EVENT = "activity";
const HOOK_HTTP_SOURCE = "pi";
const PI_USAGE_EVENT = "pi-usage";
const PI_USAGE_HEARTBEAT_MS = 15_000;
const PI_USAGE_REFRESH_DELAY_MS = 1_000;
// Short fire-and-forget budget, like Claude's `type: "http"` hooks; never
// retried and never falls back to spawning on failure (best-effort).
const HOOK_HTTP_TIMEOUT_MS = 1_000;
const MAX_TEXT_LENGTH = 600;
// Bound in-memory recovery intent while storage is persistently unavailable.
const MAX_UNPUBLISHED_HOOKS = 128;
const MAX_RETIRED_COMPACTION_IDS = 32;
const MAX_EPOCH_MS = 8_640_000_000_000_000;
// Optional Nico (0.80.0) and Tintinweb (0.22.0) subagent integrations use
// different native bus contracts. Neither is a dependency of this asset.
const SUBAGENT_ASYNC_STARTED_EVENT = "subagent:async-started";
const SUBAGENT_ASYNC_COMPLETE_EVENT = "subagent:async-complete";
const TINTINWEB_MANAGER_KEY = Symbol.for("pi-subagents:manager");
// Queued Tintinweb cancellation has no terminal event. Reconcile only IDs
// observed on this session's bus, and only while admitted work has not started.
const TINTINWEB_RECONCILE_MS = 1_000;
const TINTINWEB_PENDING_STATUSES = new Set(["queued", "running"]);
const TINTINWEB_TERMINAL_STATUSES = new Set(["completed", "steered", "aborted", "stopped", "error"]);
// After the last tracked background run completes while Pi is idle, wait
// this long for pi-subagents' wake turn (a fresh agent_start) before emitting
// the deferred Review, so a finished worker that immediately re-prompts the
// agent doesn't cause a Review -> Running flicker. pi-subagents batches its
// own completion delivery (up to ~1s) and compaction can further delay the
// wake turn, so this is intentionally looser than that batching window.
const BACKGROUND_WAKE_GRACE_MS = 3_000;
// Safety cap measured from the most recent background start/complete event
// (busy-idle grace retries do not extend it), so it also bounds a deferred
// Review waiting on a wake turn that never arrives. If background work never reports completion (e.g. a
// worker is killed without pi-subagents observing it, or Pi never reports
// idle), forget all tracked runs and flush any deferred Review so the task
// is never stuck Running forever.
const BACKGROUND_WORK_MAX_HOLD_MS = 60 * 60_000;
const toolInputsById = new Map();
// Pi 1.4 reloads by shutting down, clearing its extension cache and importing
// this module again. Keep delivery continuity and bounded negative episode
// receipts, never native run/trust/background state. Exact launch scopes are bounded
// without eviction: silently evicting a failed publication head would lose it.
const DELIVERY_STATE_KEY = Symbol.for("quarterdeck:pi-hook-delivery:v1");
const MAX_DELIVERY_LAUNCH_SCOPES = 16;
const deliveryState = resolveLaunchDeliveryState();

function resolveLaunchDeliveryState() {
	const identity = Object.freeze({
		taskId: process.env[HOOK_HTTP_TASK_ID_ENV] ?? "",
		projectId: process.env[HOOK_HTTP_PROJECT_ID_ENV] ?? "",
		sessionInstanceId: process.env[HOOK_HTTP_SESSION_INSTANCE_ID_ENV],
	});
	const createState = () => ({
		identity,
		durableHookQueue: Promise.resolve(),
		publicationQueue: Promise.resolve(),
		unpublishedRequests: [],
		nextDeliveryId: createHookDeliveryIdGenerator(),
		usageSequence: 0,
		retiredCompactionIds: new Map(),
		deliveryHandedOff: false,
		publicationOverflow: false,
		publicationFailureReason: null,
	});
	if (!identity.taskId.trim() || !identity.projectId.trim() || !identity.sessionInstanceId?.trim()) {
		// Missing authority is diagnosed by the shared publisher, not globally
		// reused as if it were an authorized managed launch.
		return createState();
	}
	const registry = globalThis[DELIVERY_STATE_KEY] ??= new Map();
	const scope = JSON.stringify([identity.projectId, identity.taskId, identity.sessionInstanceId]);
	const existing = registry.get(scope);
	if (existing) return existing;
	if (registry.size >= MAX_DELIVERY_LAUNCH_SCOPES) {
		throw new Error("Quarterdeck Pi delivery launch-scope capacity exceeded; hooks are unprotected [CAPACITY_EXCEEDED].");
	}
	const state = createState();
	registry.set(scope, state);
	return state;
}
let deliveryAbortController = new AbortController();
let shuttingDown = false;
let shutdownComplete = false;
let shutdownPromise = null;
let activeRunId = null;
let lastAssistantSummary = null;
let lastAssistantFailed = false;
let currentSessionId = null;
let currentSessionFileId = null;
// Most recent extension-context object seen from any Pi lifecycle hook, used
// only to ask `ctx.isIdle()` whether Pi is still mid-turn when the wake-grace
// timer expires. Never used for hook identity.
let lastCtx = null;
// Provider-prefixed IDs keep the optional integrations independent. Nico
// workflow coordinators are tracked but excluded from the displayed count.
const backgroundRuns = new Map();
const modelStalls = new Map();
let compactionEpisode = null;
let compactionRunStartedAt = null;
let nativeCompaction = null;
let pendingCompaction = null;
let foregroundActivity = "Pi is working";
// Registry lookups require a locally observed ID; prior-session IDs remain
// fenced even though Tintinweb's native bus payloads have no session identity.
const observedTintinwebIds = new Set();
const retiredTintinwebIds = new Set();
let tintinwebReconcileTimer = null;
let unsubscribeBackgroundEvents = null;
let deferredSettlement = null; // { runId, finalMessage, sessionId, transcriptPath } | null
let backgroundWakeGraceTimer = null;
let backgroundHoldTimer = null;
let usagePublisher = null;
let usageCtx = null;
let usageTimer = null;
let usageTimerIsHeartbeat = false;
let usageCompacting = false;

function normalizeText(value) {
	if (typeof value !== "string") {
		return null;
	}
	const normalized = value.replace(/\s+/g, " ").trim();
	return normalized.length > 0 ? normalized : null;
}

function truncate(value, maxLength = MAX_TEXT_LENGTH) {
	const normalized = normalizeText(value);
	if (!normalized) {
		return null;
	}
	return normalized.length > maxLength ? normalized.slice(0, maxLength) + "..." : normalized;
}

// Final replies are Markdown, unlike compact activity/tool/identity metadata.
function truncateReply(value) {
	return typeof value === "string" ? boundHookReplyText(value) || null : null;
}

function readHookCommandParts() {
	const encoded = process.env[HOOK_COMMAND_ENV];
	if (!encoded) {
		return [];
	}
	try {
		const parsed = JSON.parse(encoded);
		return Array.isArray(parsed) ? parsed.filter((part) => typeof part === "string" && part.length > 0) : [];
	} catch {
		return [];
	}
}

function getSessionId(ctx) {
	try {
		return normalizeText(ctx.sessionManager.getSessionId());
	} catch {
		return null;
	}
}

// pi-subagents resolves its own notion of "current session" as
// `sessionManager.getSessionFile() ?? getSessionId()` (its session-identity
// helper), so the `sessionId` it reports on async lifecycle events is often a
// session file path rather than `getSessionId()`'s value. Capture both forms
// so we can recognize either.
function getSessionFileId(ctx) {
	try {
		return normalizeText(ctx.sessionManager.getSessionFile?.());
	} catch {
		return null;
	}
}

// File paths are data, not display text or normalized comparison identities.
function getSessionFilePath(ctx) {
	try {
		const path = ctx.sessionManager.getSessionFile?.();
		return typeof path === "string" && path.length > 0 && path.length <= 4096 ? path : null;
	} catch {
		return null;
	}
}

function appendFlag(args, flag, value) {
	const normalized = truncate(value);
	if (normalized) {
		args.push(flag, normalized);
	}
}

function spawnHookCommand(binary, args) {
	return new Promise((resolve) => {
		let settled = false;
		function finish() {
			if (settled) return;
			settled = true;
			resolve();
		}

		try {
			const child = spawn(binary, args, {
				detached: true,
				env: process.env,
				stdio: "ignore",
				windowsHide: true,
			});
			child.on("error", finish);
			child.unref();
			finish();
		} catch {
			finish();
		}
	});
}

let hookHttpAgent = null;

function getHookHttpAgent() {
	if (!hookHttpAgent) {
		// A small keep-alive pool amortizes TCP setup across the many short-lived
		// best-effort hooks one Pi session emits. Node unrefs a keep-alive socket
		// once it is idle in the agent's free pool, so a kept-open connection
		// never by itself keeps this process alive past its own work.
		hookHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 2 });
	}
	return hookHttpAgent;
}

function readHookHttpUrl() {
	const raw = process.env[HOOK_HTTP_URL_ENV];
	if (!raw) {
		return null;
	}
	try {
		return new URL(raw);
	} catch {
		return null;
	}
}

// Best-effort activity hook delivered by an in-process POST to this runtime's
// loopback notify endpoint, mirroring Claude's `type: "http"` hooks. Returns
// null (never a pending promise) when no URL is published or it cannot be
// parsed, so the caller falls back to spawning `hooks notify`. Once started,
// this never retries and never falls back to spawning on its own failure -
// it is exactly as best-effort as the command it replaces.
function sendHookHttpNotify(metadata, ctx) {
	const url = readHookHttpUrl();
	if (!url) {
		return null;
	}
	const turnId = Object.prototype.hasOwnProperty.call(metadata, "turnId") ? metadata.turnId : activeRunId;
	const sessionId = Object.prototype.hasOwnProperty.call(metadata, "sessionId")
		? metadata.sessionId
		: getSessionId(ctx);
	return sendHookHttp(url, { event: HOOK_HTTP_EVENT, source: HOOK_HTTP_SOURCE }, {
		hook_event_name: truncate(metadata.hookEventName),
		activity_text: truncate(metadata.activityText),
		tool_name: truncate(metadata.toolName),
		tool_input_summary: truncate(metadata.toolInputSummary),
		turn_id: truncate(turnId),
		tool_use_id: truncate(metadata.toolUseId),
		session_id: truncate(sessionId),
		transcript_path: Object.prototype.hasOwnProperty.call(metadata, "transcriptPath")
			? metadata.transcriptPath
			: getSessionFilePath(ctx),
	}, {
		taskId: process.env[HOOK_HTTP_TASK_ID_ENV],
		projectId: process.env[HOOK_HTTP_PROJECT_ID_ENV],
		sessionInstanceId: process.env[HOOK_HTTP_SESSION_INSTANCE_ID_ENV],
	}, process.env[HOOK_HTTP_TOKEN_ENV], getHookHttpAgent());
}

function sendHookHttp(url, query, payload, identity, token, agent) {
	return new Promise((resolve) => {
		let settled = false;
		let timer = null;
		function finish() {
			if (settled) {
				return;
			}
			settled = true;
			if (timer) {
				clearTimeout(timer);
			}
			resolve();
		}

		try {
			const body = JSON.stringify(payload);
			const search = new URLSearchParams(query).toString();
			const { projectId, taskId, sessionInstanceId } = identity;
			const request = http.request(
				{
					agent,
					method: "POST",
					// URL keeps IPv6 literals bracketed; http.request needs the bare address.
					hostname: url.hostname.replace(/^\[(.*)\]$/, "$1"),
					port: url.port,
					path: `${url.pathname}?${search}`,
					headers: {
						"content-type": "application/json",
						"content-length": Buffer.byteLength(body),
						[HOOK_HTTP_TOKEN_HEADER]: token ?? "",
						[HOOK_HTTP_TASK_ID_HEADER]: taskId ?? "",
						[HOOK_HTTP_PROJECT_ID_HEADER]: projectId ?? "",
						...(sessionInstanceId ? { [HOOK_HTTP_SESSION_INSTANCE_ID_HEADER]: sessionInstanceId } : {}),
					},
				},
				(response) => {
					response.resume();
					response.on("end", finish);
				},
			);
			// Node unrefs a keep-alive socket once it is idle in the free pool, but
			// the active socket for an in-flight request stays ref'd; this is
			// fire-and-forget, so never let it (or this timeout) outlive Pi's exit.
			request.on("socket", (socket) => {
				socket.unref?.();
			});
			request.on("error", finish);
			timer = setTimeout(() => {
				request.destroy();
				finish();
			}, HOOK_HTTP_TIMEOUT_MS);
			timer.unref?.();
			request.end(body);
		} catch {
			finish();
		}
	});
}

function isTokenCount(value) {
	return Number.isSafeInteger(value) && value >= 0;
}

function readPiSessionTokens(ctx) {
	try {
		// Pi exposes its persisted entries without rereading the JSONL file.
		// Sum foreground assistants across the session, including compacted or
		// branched history and valid partial replies, but not adjunct usage.
		const manager = ctx.sessionManager;
		if (!manager.getSessionFile?.()) return null;
		let tokens = null;
		for (const entry of manager.getEntries()) {
			if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
			const usage = entry.message.usage;
			if (!isTokenCount(usage?.input) || !isTokenCount(usage?.output)) continue;
			const input = (tokens?.input ?? 0) + usage.input;
			const output = (tokens?.output ?? 0) + usage.output;
			if (!isTokenCount(input) || !isTokenCount(output)) return null;
			tokens = { input, output };
		}
		return tokens;
	} catch {
		return null;
	}
}

function readPiUsageContext(ctx) {
	try {
		const model = ctx.model;
		// A virtual selection can use a different physical model's limits;
		// the public extension context does not identify that routed model.
		if (!model || model.api === "pi-virtual") return null;
		// Pi's estimate can still use the last assistant's token basis with
		// the *new* window after model selection. Fence older usage on the
		// active branch, including across reload or switching A → B → A.
		const branch = ctx.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i -= 1) {
			const entry = branch[i];
			if (entry.type === "compaction" || entry.type === "context_edit" || entry.type === "model_change") return null;
			if (entry.type !== "message" || entry.message?.role !== "assistant") continue;
			const message = entry.message;
			if (message.stopReason === "aborted" || message.stopReason === "error" || !message.usage) continue;
			const { totalTokens, input, output, cacheRead, cacheWrite } = message.usage;
			if (!((totalTokens || input + output + cacheRead + cacheWrite) > 0)) continue;
			if (message.provider !== model.provider || message.model !== model.id) return null;
			const usage = ctx.getContextUsage();
			if (!isTokenCount(usage?.tokens) || !isTokenCount(usage?.contextWindow) ||
				usage.contextWindow === 0 || usage.contextWindow !== model.contextWindow) return null;
			return { tokens: usage.tokens, window: usage.contextWindow };
		}
	} catch {
		// Provider extensions are not required to supply usable usage evidence.
	}
	return null;
}

function armPiUsageTimer(delay, heartbeat) {
	if (usageTimer) clearTimeout(usageTimer);
	usageTimerIsHeartbeat = heartbeat;
	usageTimer = setTimeout(() => publishPiUsage(), delay);
	usageTimer.unref?.();
}

function publishPiUsage(invalidateContext = false, invalidateSession = false) {
	if (!usagePublisher) return;
	const context = invalidateContext || usageCompacting ? null : readPiUsageContext(usageCtx);
	const tokens = invalidateSession ? null : readPiSessionTokens(usageCtx);
	usagePublisher({ sequence: ++deliveryState.usageSequence, context, tokens });
	if (!invalidateSession) armPiUsageTimer(PI_USAGE_HEARTBEAT_MS, true);
}

function queuePiUsage(ctx) {
	if (!usagePublisher || shuttingDown) return;
	usageCtx = ctx;
	// Native turns can finish in bursts. Coalesce refreshes without ever
	// extending the first refresh deadline; invalidations are immediate.
	if (usageTimerIsHeartbeat) armPiUsageTimer(PI_USAGE_REFRESH_DELAY_MS, false);
}

function startPiUsage(ctx) {
	const url = readHookHttpUrl();
	const token = process.env[HOOK_HTTP_TOKEN_ENV];
	const { identity } = deliveryState;
	if (!url || url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
		!token || !identity.projectId || !identity.taskId || !identity.sessionInstanceId) return;
	// Keep replaceable usage off the activity socket pool and never wait for
	// network on Pi's event path, including the last invalidation on shutdown.
	usagePublisher = (payload) => { void sendHookHttp(url, { event: PI_USAGE_EVENT }, payload, identity, token, false); };
	usageCtx = ctx;
	usageCompacting = false;
	publishPiUsage();
}

function stopPiUsage() {
	if (usageTimer) clearTimeout(usageTimer);
	usageTimer = null;
	publishPiUsage(true, true);
	usagePublisher = null;
	usageCtx = null;
}

function emitQuarterdeckHook(event, metadata, ctx) {
	if (shuttingDown) return Promise.resolve();
	// Lifecycle state transitions never use the best-effort notify endpoint.
	if (event === HOOK_HTTP_EVENT) {
		const httpDelivery = sendHookHttpNotify(metadata, ctx);
		if (httpDelivery) {
			return httpDelivery;
		}
	}
	const commandParts = readHookCommandParts();
	if (commandParts.length === 0) {
		return Promise.resolve();
	}
	const [binary, ...baseArgs] = commandParts;
	const args = [...baseArgs, "--event", event, "--source", "pi"];
	appendFlag(args, "--activity-text", metadata.activityText);
	if (metadata.backgroundSubagentCount !== undefined) {
		appendFlag(args, "--background-subagent-count", String(metadata.backgroundSubagentCount));
	}
	appendFlag(args, "--tool-name", metadata.toolName);
	appendFlag(args, "--tool-input-summary", metadata.toolInputSummary);
	const finalMessage = truncateReply(metadata.finalMessage);
	if (finalMessage) args.push("--final-message", finalMessage);
	appendFlag(args, "--hook-event-name", metadata.hookEventName);
	appendFlag(args, "--notification-type", metadata.notificationType);
	const turnId = Object.prototype.hasOwnProperty.call(metadata, "turnId") ? metadata.turnId : activeRunId;
	const sessionId = Object.prototype.hasOwnProperty.call(metadata, "sessionId")
		? metadata.sessionId
		: getSessionId(ctx);
	appendFlag(args, "--turn-id", turnId);
	appendFlag(args, "--tool-use-id", metadata.toolUseId);
	appendFlag(args, "--session-id", sessionId);
	const transcriptPath = Object.prototype.hasOwnProperty.call(metadata, "transcriptPath")
		? metadata.transcriptPath
		: getSessionFilePath(ctx);
	if (transcriptPath) args.push("--transcript-path", transcriptPath);

	return spawnHookCommand(binary, args);
}

function enqueueDurableHook(event, metadata, ctx, shutdownSettlement = false) {
	if (shuttingDown && !shutdownSettlement) return Promise.resolve();
	// Capture normalization, UUID, occurrence time, reply and provider identity
	// synchronously in the native callback, before either queue can delay work.
	const request = buildHookIngestRequest({
		event,
		identity: deliveryState.identity,
		flagMetadata: {
			...metadata,
			activityText: truncate(metadata.activityText),
			toolName: truncate(metadata.toolName),
			toolInputSummary: truncate(metadata.toolInputSummary),
			source: "pi",
			turnId: Object.prototype.hasOwnProperty.call(metadata, "turnId") ? metadata.turnId : activeRunId,
			sessionId: Object.prototype.hasOwnProperty.call(metadata, "sessionId") ? metadata.sessionId : getSessionId(ctx),
			transcriptPath: Object.prototype.hasOwnProperty.call(metadata, "transcriptPath")
				? metadata.transcriptPath : getSessionFilePath(ctx),
		},
		payload: null,
	});
	const capturedRequest = Object.freeze({
		...request,
		metadata: request.metadata ? Object.freeze({ ...request.metadata }) : undefined,
		delivery: request.delivery ? Object.freeze({ ...request.delivery, id: deliveryState.nextDeliveryId() }) : undefined,
	});
	return publishCapturedHook(capturedRequest);
}

function publicationFailureReasonOf(error) {
	// Error names/messages, paths and arbitrary codes are untrusted content.
	// Retain only actionable filesystem codes or the shared typed identity
	// failure; one fixed token is enough even when no outbox record exists.
	try {
		if (error instanceof HookPublicationUnavailableError) return "MISSING_REPLAY_IDENTITY";
		const code = error?.code;
		switch (code) {
			case "ENOSPC":
			case "EDQUOT":
			case "EACCES":
			case "EPERM":
			case "EROFS":
			case "EMFILE":
			case "ENFILE":
			case "EIO":
			case "ENOENT":
			case "ENOTDIR":
			case "EEXIST":
				return code;
		}
	} catch {
		// Even a thrown getter/proxy must not escape this diagnostic boundary.
	}
	return "UNKNOWN_PUBLICATION_FAILURE";
}

function publishCapturedHook(request) {
	if (deliveryState.unpublishedRequests.length >= MAX_UNPUBLISHED_HOOKS) {
		deliveryState.publicationOverflow = true;
		console.error("Quarterdeck Pi lifecycle publication capacity exceeded [CAPACITY_EXCEEDED]; this hook is unprotected.");
		const failure = Promise.reject(new Error("Pi lifecycle hook publication capacity exceeded; hook is unprotected [CAPACITY_EXCEEDED]."));
		failure.catch(() => {});
		return failure;
	}
	deliveryState.unpublishedRequests.push(request);
	// Disk writes, unlike network delivery, must preserve capture order. A
	// failed head remains here; the next callback retries it before its own
	// publication. Never publish a successor across an unpublished gap.
	const localPublication = deliveryState.publicationQueue.then(() => publishThrough(request)).catch(() => {
		// Pi reports handler errors and may still exit normally. Keep both its
		// error surface and ours content-free; retain the frozen intent, not a
		// raw filesystem error that could expose private paths or other input.
		const reason = deliveryState.publicationFailureReason ?? "UNKNOWN_PUBLICATION_FAILURE";
		console.error("Quarterdeck could not publish a Pi lifecycle hook for replay. [" + reason + "]");
		throw new Error("Quarterdeck could not publish a Pi lifecycle hook for replay; hook is unprotected [" + reason + "].");
	});
	deliveryState.publicationQueue = localPublication.catch(() => {});
	return localPublication;
}

async function publishThrough(target) {
	while (deliveryState.unpublishedRequests.length > 0) {
		const request = deliveryState.unpublishedRequests[0];
		let handle;
		try {
			handle = await publishReliableHook(request);
		} catch (error) {
			deliveryState.publicationFailureReason = publicationFailureReasonOf(error);
			throw error;
		}
		deliveryState.unpublishedRequests.shift();
		deliveryState.publicationFailureReason = null;
		const deliver = async () => {
			if (shuttingDown || deliveryState.deliveryHandedOff) {
				deliveryState.deliveryHandedOff = true;
				await abandonPublishedHook(handle);
				return;
			}
			try {
				const result = await deliverPublishedHook(handle, { signal: deliveryAbortController.signal });
				if (result.status === "deferred") {
					deliveryState.deliveryHandedOff = true;
					console.warn("Quarterdeck deferred Pi lifecycle hook delivery to runtime replay.");
				}
			} catch (error) {
				deliveryState.deliveryHandedOff = true;
				throw error;
			}
		};
		deliveryState.durableHookQueue = deliveryState.durableHookQueue.then(deliver, deliver);
		deliveryState.durableHookQueue.catch(() => {});
		if (request === target) return;
	}
}

function shutdownLifecycle() {
	if (shutdownPromise) return shutdownPromise;
	// Fence bus/timer/native producers before flushing the one settlement owed.
	shuttingDown = true;
	stopPiUsage();
	unsubscribeBackgroundEvents?.();
	unsubscribeBackgroundEvents = null;
	const settlementPublication = flushDeferredSettlement(true);
	const countPublication = observedBackgroundCount > 0
		? enqueueDurableHook("activity", { hookEventName: "BackgroundSubagentCount", backgroundSubagentCount: 0, turnId: null }, undefined, true)
		: undefined;
	clearBackgroundTracking();
	toolInputsById.clear();
	lastCtx = null;
	// One launch-scoped abort bounds all network work; queued published handles
	// are abandoned for replay instead of spending a retry budget per event.
	deliveryAbortController.abort();
	hookHttpAgent?.destroy();
	hookHttpAgent = null;
	// Append the final publication pass to the shared queue as a reload barrier.
	// A replacement module cannot race this pass even if its host starts loading
	// it before old shutdown cleanup has completely settled.
	const retryTarget = deliveryState.unpublishedRequests.at(-1);
	const retryPublication = deliveryState.publicationQueue.then(() => publishThrough(retryTarget));
	deliveryState.publicationQueue = retryPublication.catch(() => {});
	shutdownPromise = (async () => {
		await Promise.allSettled([retryPublication, settlementPublication, countPublication]);
		await deliveryState.durableHookQueue.catch(() => {
			throw new Error("Quarterdeck could not finish Pi lifecycle replay handoff.");
		});
		if (deliveryState.unpublishedRequests.length > 0 || deliveryState.publicationOverflow) {
			const reason = deliveryState.publicationFailureReason ?? (deliveryState.publicationOverflow ? "CAPACITY_EXCEEDED" : "UNKNOWN_PUBLICATION_FAILURE");
			throw new Error("Quarterdeck could not publish every Pi lifecycle hook for replay; some hooks are unprotected [" + reason + "].");
		}
	})();
	shutdownPromise.then(() => { shutdownComplete = true; }, () => {});
	return shutdownPromise;
}

function getToolCallId(event) {
	return (
		normalizeText(event?.toolCallId) ??
		normalizeText(event?.tool_call_id) ??
		normalizeText(event?.callId) ??
		normalizeText(event?.id) ??
		normalizeText(event?.toolExecutionId) ??
		normalizeText(event?.executionId) ??
		(event?.toolName ? "tool:" + event.toolName : null)
	);
}

function rememberToolInput(event) {
	const input = event?.args ?? event?.input ?? null;
	const key = getToolCallId(event);
	if (key && input && typeof input === "object") {
		toolInputsById.set(key, input);
	}
	return input;
}

function resolveToolInput(event) {
	const direct = event?.args ?? event?.input ?? null;
	if (direct) {
		return direct;
	}
	const key = getToolCallId(event);
	return key ? (toolInputsById.get(key) ?? null) : null;
}

function forgetToolInput(event) {
	const key = getToolCallId(event);
	if (key) {
		toolInputsById.delete(key);
	}
}

function readToolInputValue(input, keys) {
	if (!input || typeof input !== "object") {
		return null;
	}
	for (const key of keys) {
		const value = normalizeText(input[key]);
		if (value) {
			return value;
		}
	}
	return null;
}

function summarizeToolInput(toolName, input) {
	const named =
		readToolInputValue(input, ["command", "cmd", "query", "pattern", "description"]) ??
		readToolInputValue(input, ["file_path", "filePath", "path"]);
	if (named) {
		return truncate(named);
	}
	if (!input || typeof input !== "object") {
		return null;
	}
	try {
		return truncate(JSON.stringify(input), 240);
	} catch {
		return normalizeText(toolName);
	}
}

function formatToolActivity(prefix, toolName, input) {
	const summary = summarizeToolInput(toolName, input);
	return summary ? prefix + " " + toolName + ": " + summary : prefix + " " + toolName;
}

function textFromContent(content) {
	if (typeof content === "string") {
		return content;
	}
	if (!Array.isArray(content)) {
		return "";
	}
	return content
		.map((part) => {
			if (part && typeof part === "object" && part.type === "text" && typeof part.text === "string") {
				return part.text;
			}
			return "";
		})
		.join("");
}

function lastAssistantMessage(messages) {
	if (!Array.isArray(messages)) {
		return null;
	}
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (message?.role !== "assistant") {
			continue;
		}
		return message;
	}
	return null;
}

function isRecord(value) {
	return typeof value === "object" && value !== null;
}

function resolveAsyncCompleteRunId(payload) {
	if (!isRecord(payload)) {
		return null;
	}
	return normalizeText(typeof payload.runId === "string" ? payload.runId : payload.id);
}

// True only when `payloadSessionId` is present, we know at least one form of
// our own current session identity, and it matches neither form. Missing
// payload identity or unknown own identity is never treated as a mismatch,
// so a payload we cannot evaluate is always accepted (today's behavior).
function isAnotherSession(payloadSessionId) {
	if (!payloadSessionId) {
		return false;
	}
	if (!currentSessionId && !currentSessionFileId) {
		return false;
	}
	return payloadSessionId !== currentSessionId && payloadSessionId !== currentSessionFileId;
}

// Pi reports idle state itself (pi-subagents' own bridge code calls this
// same method); trust it over inferring idleness from our own hook history.
// A stale/disposed ctx or a host without the method is treated as idle so a
// detection failure can never strand the deferred Review.
function isPiIdle() {
	if (!lastCtx || typeof lastCtx.isIdle !== "function") {
		return true;
	}
	try {
		return lastCtx.isIdle() !== false;
	} catch {
		return true;
	}
}

function pluralizeSubagent(count) {
	return count === 1 ? "subagent" : "subagents";
}

// Workflow coordinators (mode "workflow") are excluded from the displayed
// count; we still wait for them (and their tracked children), but a person
// reading the card cares about the leaf work, not the orchestrating run.
function countDisplayableBackgroundRuns() {
	let count = 0;
	for (const run of backgroundRuns.values()) {
		if (run.mode !== "workflow") {
			count += 1;
		}
	}
	return count;
}

let observedBackgroundCount = 0;
function publishBackgroundCountIfChanged() {
	if (shuttingDown) return;
	const count = Math.min(999, countDisplayableBackgroundRuns());
	if (count === observedBackgroundCount) return;
	observedBackgroundCount = count;
	// Child work may outlive the root turn. Use the durable outbox without a
	// foreground run identity; never turn this observation into work evidence.
	void enqueueDurableHook("activity", {
		hookEventName: "BackgroundSubagentCount",
		backgroundSubagentCount: count,
		turnId: null,
	}, lastCtx);
}

// A final message (e.g. a question the agent asked before background work
// finishes) must stay visible alongside the pending-background notice rather
// than being replaced by it.
function describeBackgroundPendingActivity(finalMessage, count) {
	const runningPhrase =
		count > 0 ? count + " background " + pluralizeSubagent(count) + " running" : "Waiting for background work to settle";
	// Lead with the running phrase; --activity-text truncation would otherwise cut it off a long final message.
	return finalMessage ? runningPhrase + " · Final: " + finalMessage : runningPhrase;
}

function isModelStallEvent(value) {
	if (!isRecord(value) || Array.isArray(value) || value.version !== 1) return false;
	const validId = (id) => typeof id === "string" && id.length <= 512 && !!id && normalizeText(id) === id;
	return validId(value.stallId) &&
		(value.scope === "main" ? value.agentId === undefined : value.scope === "worker" && validId(value.agentId)) &&
		["stalled", "recovered", "ended"].includes(value.state) &&
		["first_output", "streaming"].includes(value.phase) &&
		Number.isSafeInteger(value.silentSince) && value.silentSince >= 0 && value.silentSince <= Date.now() &&
		Number.isSafeInteger(value.thresholdMs) && value.thresholdMs > 0 &&
		(value.thinking === undefined || typeof value.thinking === "boolean") &&
		(value.provider === undefined || typeof value.provider === "string") &&
		(value.model === undefined || typeof value.model === "string");
}

function modelStallText() {
	const first = modelStalls.values().next().value;
	if (!first) return null;
	const others = modelStalls.size > 1 ? ` (+${modelStalls.size - 1} more)` : "";
	return first.text + others + (first.thinking ? " · may still be thinking" : "");
}

function observeModelStall(payload) {
	// A deferred settlement still owns a Running turn. Never send an unscoped
	// activity after Review, or use a worker event as evidence of new work.
	const turnId = activeRunId ?? deferredSettlement?.runId;
	if (!turnId || !isModelStallEvent(payload)) return;
	const { stallId, scope, agentId, state, thinking, silentSince } = payload;
	const existing = modelStalls.get(stallId);
	if (state === "stalled") {
		if (existing || (scope === "main" && !activeRunId)) return;
		let worker = "";
		if (scope === "worker") {
			if (retiredTintinwebIds.has(agentId) || (!activeRunId && !backgroundRuns.has(tintinwebKey(agentId)))) return;
			const record = readTintinwebRecord(agentId, true);
			if (record && (!record.pending || record.owned)) return;
			worker = ` (worker: ${record?.description ?? truncate(agentId, 48)})`;
		}
		const since = new Date(silentSince).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
		modelStalls.set(stallId, { agentId, thinking, text: `No model output since ${since}${worker}` });
	} else {
		if (!existing || existing.agentId !== agentId) return;
		modelStalls.delete(stallId);
	}
	void publishModelWarning();
}

function publishModelWarning() {
	const turnId = activeRunId ?? deferredSettlement?.runId;
	const sessionId = deferredSettlement?.sessionId ?? currentSessionId;
	if (!turnId || !sessionId) return;
	const warning = modelStallText();
	const pendingCount = deferredSettlement ? Math.min(999, countDisplayableBackgroundRuns()) : undefined;
	return enqueueDurableHook("activity", {
		hookEventName: warning ? "ModelStalled" : "ModelResumed",
		activityText: warning ?? (deferredSettlement
			? describeBackgroundPendingActivity(deferredSettlement.finalMessage, pendingCount)
			: foregroundActivity),
		backgroundSubagentCount: !warning ? pendingCount : undefined,
		turnId,
		sessionId,
	});
}

// Compaction is an independent overlay. Continue capturing model/worker and
// settlement metadata underneath it, serialized on the same durable queue.
function publishCompactionWarning(hookEventName) {
	return enqueueDurableHook("activity", {
		hookEventName,
		turnId: activeRunId ?? deferredSettlement?.runId,
		sessionId: deferredSettlement?.sessionId ?? currentSessionId,
	});
}

function rememberCompactionEnd(stallId, earlyEnd = null) {
	const retired = deliveryState.retiredCompactionIds;
	retired.set(stallId, earlyEnd);
	if (retired.size > MAX_RETIRED_COMPACTION_IDS) retired.delete(retired.values().next().value);
}

function endCompactionWarning() {
	rememberCompactionEnd(compactionEpisode.stallId);
	compactionEpisode = null;
	// A replayed AgentEnd or deferred settlement omits its free-form activity
	// text. Reassert a still-active model warning before exposing the fallback.
	if (modelStalls.size > 0) void publishModelWarning();
	void publishCompactionWarning("CompactionEnded");
}

function observeCompactionStall(payload) {
	const runId = activeRunId ?? deferredSettlement?.runId;
	if (shuttingDown || !runId || !currentSessionId || compactionRunStartedAt === null ||
		!isRecord(payload) || Array.isArray(payload) || payload.version !== 1) return;
	const { stallId, state, startedAt, thresholdMs } = payload;
	if (typeof stallId !== "string" || stallId.length === 0 || stallId.length > 512 ||
		normalizeText(stallId) !== stallId || /[\x00-\x1f\x7f-\x9f]/.test(stallId) ||
		(state !== "stalled" && state !== "ended") ||
		!Number.isSafeInteger(startedAt) || startedAt <= 0 || startedAt > MAX_EPOCH_MS ||
		!Number.isSafeInteger(thresholdMs) || thresholdMs <= 0) return;
	const retired = deliveryState.retiredCompactionIds.get(stallId);
	const matches = (episode) => episode.startedAt === startedAt && episode.thresholdMs === thresholdMs;
	if (retired === null || (retired && matches(retired))) return;

	const previous = compactionEpisode;
	const observedNative = nativeCompaction?.runId === runId ? nativeCompaction : null;
	// A clearly later producer start can precede our next native callback.
	// Do not bind it to the already finished attempt's ID-less fallback.
	const native = observedNative?.finishedAt != null && startedAt > observedNative.finishedAt ? null : observedNative;
	// The producer owns elapsed time on a monotonic clock. The epoch stamp is
	// only for plausibility/order, never for proving the timeout expired.
	// A native start captured in this run can anchor a clock that moved back.
	const earliest = native && native.finishedAt === null
		? Math.min(compactionRunStartedAt, native.startedAt)
		: compactionRunStartedAt;
	if (state === "ended") {
		if (previous?.stallId === stallId) {
			if (matches(previous)) endCompactionWarning();
		} else if (pendingCompaction?.stallId === stallId) {
			if (matches(pendingCompaction)) {
				rememberCompactionEnd(stallId);
				pendingCompaction = null;
			}
		} else if (startedAt >= earliest) {
			// End may arrive before start. Never replace another episode's warning.
			rememberCompactionEnd(stallId, { startedAt, thresholdMs });
		}
		return;
	}
	if (previous?.stallId === stallId) return;
	if (native && (native.finishedAt !== null || native.episodeId)) {
		// Dankhole's earlier before-handler can emit while Pi is still awaiting
		// another listener. Hold one candidate until this receiver sees the new
		// native start; the previous native capture cannot own a second ID.
		if (!pendingCompaction || startedAt > pendingCompaction.startedAt) {
			pendingCompaction = { version: 1, state: "stalled", stallId, startedAt, thresholdMs };
		}
		return;
	}
	if (startedAt < earliest) return;
	const distinctNativeStart = native && native !== previous?.native && startedAt >= native.startedAt;
	if (previous && startedAt <= previous.startedAt && !distinctNativeStart) return;
	// A separate native start can prove a successor even at the same epoch
	// millisecond. Without one, require a strictly newer epoch stamp.
	if (previous) rememberCompactionEnd(previous.stallId);
	compactionEpisode = { stallId, startedAt, thresholdMs, native };
	if (native) native.episodeId = stallId;
	void publishCompactionWarning("CompactionStalled");
}

function observeNativeCompactionStart(ctx) {
	const runId = activeRunId ?? deferredSettlement?.runId ?? null;
	if (shuttingDown || !currentSessionId || getSessionId(ctx) !== currentSessionId) return;
	const prior = nativeCompaction;
	const startedAt = Date.now();
	nativeCompaction = {
		runId,
		startedAt,
		episodeId: null,
		finishedAt: null,
		// Native success has no episode ID. Overlapping starts make its owner
		// ambiguous; only the producer's exact end may clear the warning then.
		allowSuccessFallback: !prior || prior.finishedAt !== null,
	};
	const pending = pendingCompaction;
	pendingCompaction = null;
	// Discard an unrecognized candidate from before the prior completion
	// unless the new native start corroborates a backward clock step. At
	// equal epoch times the distinct native start, not the timestamp, wins.
	if (pending && (prior?.finishedAt == null ||
		(pending.startedAt === prior.finishedAt && prior.episodeId) ||
		startedAt < prior.finishedAt)) {
		observeCompactionStall(pending);
	}
}

function observeNativeCompactionSuccess(ctx) {
	const native = nativeCompaction;
	if (shuttingDown || !native?.allowSuccessFallback || native.finishedAt !== null ||
		getSessionId(ctx) !== currentSessionId) return;
	// Fence a delayed bus start for this native attempt, not every episode
	// with an epoch timestamp up to now. A new native start is a new attempt.
	native.finishedAt = Date.now();
	if (native.runId && native.runId === (activeRunId ?? deferredSettlement?.runId) &&
		compactionEpisode?.native === native) endCompactionWarning();
}

function retireCompactionRun() {
	if (compactionEpisode) rememberCompactionEnd(compactionEpisode.stallId);
	compactionEpisode = null;
	compactionRunStartedAt = null;
	// Keep an unresolved native callback as negative evidence across turns.
	// It cannot author an end for the next run, even if it arrives late.
	pendingCompaction = null;
}

function clearBackgroundWakeGraceTimer() {
	if (backgroundWakeGraceTimer) {
		clearTimeout(backgroundWakeGraceTimer);
		backgroundWakeGraceTimer = null;
	}
}

function clearBackgroundHoldTimer() {
	if (backgroundHoldTimer) {
		clearTimeout(backgroundHoldTimer);
		backgroundHoldTimer = null;
	}
}

function armBackgroundHoldTimer() {
	clearBackgroundHoldTimer();
	backgroundHoldTimer = setTimeout(() => {
		backgroundHoldTimer = null;
		// Never-observed completion (e.g. a killed worker pi-subagents never
		// saw finish, or a wake turn that never arrived): forget tracked runs
		// and flush today's Review rather than hold the task Running forever.
		backgroundRuns.clear();
		publishBackgroundCountIfChanged();
		clearTintinwebReconcileTimer();
		clearBackgroundWakeGraceTimer();
		flushDeferredSettlement();
	}, BACKGROUND_WORK_MAX_HOLD_MS);
	backgroundHoldTimer.unref?.();
}

function armBackgroundWakeGraceTimer() {
	clearBackgroundWakeGraceTimer();
	backgroundWakeGraceTimer = setTimeout(() => {
		backgroundWakeGraceTimer = null;
		if (!isPiIdle()) {
			// Pi still reports busy (e.g. a fresh turn whose agent_start hook
			// we have not observed yet); keep waiting rather than flush a
			// stale deferred Review. The hold timer remains the bound.
			armBackgroundWakeGraceTimer();
			return;
		}
		flushDeferredSettlement();
	}, BACKGROUND_WAKE_GRACE_MS);
	backgroundWakeGraceTimer.unref?.();
}

function flushDeferredSettlement(shutdownSettlement = false) {
	const deferred = deferredSettlement;
	if (!deferred) {
		return;
	}
	deferredSettlement = null;
	modelStalls.clear();
	retireCompactionRun();
	clearBackgroundWakeGraceTimer();
	clearBackgroundHoldTimer();
	return enqueueDurableHook(
		"to_review",
		{
			hookEventName: "AgentSettled",
			activityText: deferred.finalMessage ? "Final: " + deferred.finalMessage : "Waiting for review",
			finalMessage: deferred.finalMessage,
			turnId: deferred.runId,
			sessionId: deferred.sessionId,
			transcriptPath: deferred.transcriptPath,
		},
		undefined,
		shutdownSettlement,
	);
}

function clearTintinwebReconcileTimer() {
	if (tintinwebReconcileTimer) {
		clearTimeout(tintinwebReconcileTimer);
		tintinwebReconcileTimer = null;
	}
}

function clearBackgroundTracking() {
	modelStalls.clear();
	retireCompactionRun();
	nativeCompaction = null;
	backgroundRuns.clear();
	observedBackgroundCount = 0;
	for (const id of observedTintinwebIds) {
		retiredTintinwebIds.add(id);
	}
	observedTintinwebIds.clear();
	deferredSettlement = null;
	clearTintinwebReconcileTimer();
	clearBackgroundWakeGraceTimer();
	clearBackgroundHoldTimer();
}

function clearCompletedWorkerWarning(agentId) {
	let changed = false;
	for (const [stallId, stall] of modelStalls) {
		if (stall.agentId === agentId) changed = modelStalls.delete(stallId) || changed;
	}
	if (changed) void publishModelWarning();
}

function backgroundRunsCompleted(noWakeComing = false) {
	if (backgroundRuns.size > 0) {
		armBackgroundHoldTimer();
		return;
	}
	if (!deferredSettlement) {
		clearBackgroundHoldTimer();
		return;
	}
	if (noWakeComing) {
		flushDeferredSettlement();
		return;
	}
	// Native child completion is not foreground completion. Tintinweb's
	// outbox can request a wake after emitting its terminal event.
	armBackgroundHoldTimer();
	armBackgroundWakeGraceTimer();
}

function tintinwebKey(id) {
	return "tintinweb:" + id;
}

function hasTintinwebQueuedRuns() {
	for (const run of backgroundRuns.values()) {
		if (run.provider === "tintinweb" && !run.started) {
			return true;
		}
	}
	return false;
}

// This is the documented read-only registry surface, not a global running
// probe. Never scan records or read result/session/prompt/credential content.
// Missing or broken lookup is unknown, NOT evidence of completion.
function readTintinwebRecord(id, includeDescription = false) {
	if (!observedTintinwebIds.has(id)) {
		return null;
	}
	try {
		const manager = globalThis[TINTINWEB_MANAGER_KEY];
		if (typeof manager?.getRecord !== "function") {
			return null;
		}
		const record = manager.getRecord(id);
		if (
			!isRecord(record) || record.id !== id ||
			(!TINTINWEB_PENDING_STATUSES.has(record.status) && !TINTINWEB_TERMINAL_STATUSES.has(record.status)) ||
			(record.blocking !== undefined && typeof record.blocking !== "boolean") ||
			(record.isBackground !== undefined && typeof record.isBackground !== "boolean")
		) {
			return null;
		}
		return {
			description: includeDescription ? truncate(record.description, 64) : null,
			status: record.status,
			pending: TINTINWEB_PENDING_STATUSES.has(record.status),
			// `isBackground: false` may still be detached RPC work. Only
			// `blocking` means the parent is awaiting this worker inline.
			detached: record.blocking !== true,
			owned: record.parentAgentId !== undefined || record.workflowId !== undefined,
		};
	} catch {
		return null;
	}
}

function reconcileTintinwebRuns() {
	let changed = false;
	for (const run of backgroundRuns.values()) {
		if (run.provider !== "tintinweb" || run.started) {
			continue;
		}
		const record = readTintinwebRecord(run.id);
		if (!record || record.owned) {
			continue;
		}
		if (record.status === "running") {
			run.started = true;
		} else if (!record.pending) {
			// Queued cancellation/startup failure can omit a terminal event.
			// Started work must instead wait for onComplete: abort() marks a
			// running record stopped BEFORE asynchronous cleanup has finished.
			changed = backgroundRuns.delete(tintinwebKey(run.id)) || changed;
		}
	}
	if (!hasTintinwebQueuedRuns()) {
		clearTintinwebReconcileTimer();
	}
	if (changed) {
		publishBackgroundCountIfChanged();
		backgroundRunsCompleted();
	}
}

function armTintinwebReconcileTimer() {
	if (tintinwebReconcileTimer || !hasTintinwebQueuedRuns()) {
		return;
	}
	tintinwebReconcileTimer = setTimeout(() => {
		tintinwebReconcileTimer = null;
		reconcileTintinwebRuns();
		armTintinwebReconcileTimer();
	}, TINTINWEB_RECONCILE_MS);
	tintinwebReconcileTimer.unref?.();
}

function observeTintinwebEvent(kind, payload) {
	if (!isRecord(payload) || payload.parentAgentId !== undefined || payload.workflowId !== undefined) {
		return;
	}
	const id = normalizeText(payload.id);
	if (!id || id !== payload.id || id.length > 512 || retiredTintinwebIds.has(id)) {
		return;
	}
	if (isAnotherSession(normalizeText(payload.sessionId))) {
		return;
	}
	if (kind === "created" && payload.isBackground !== true) {
		return;
	}
	observedTintinwebIds.add(id);
	const key = tintinwebKey(id);
	const run = backgroundRuns.get(key);
	const record = readTintinwebRecord(id);
	if (record?.owned) {
		return;
	}
	if (kind === "terminal") {
		// A delayed terminal for the previous generation cannot end a native
		// record that is already queued/running again under the same ID.
		if (record?.pending) {
			if (record.status === "queued" && run) {
				// Cleanup of the previous generation can finish after a resume
				// queued this same ID. Its queued cancellation has no event, so
				// do not retain the previous generation's started fence.
				const wasStarted = run.started;
				run.started = false;
				if (wasStarted) armBackgroundHoldTimer();
				armTintinwebReconcileTimer();
			}
			return;
		}
		if (backgroundRuns.delete(key)) {
			publishBackgroundCountIfChanged();
			clearCompletedWorkerWarning(id);
			if (!hasTintinwebQueuedRuns()) clearTintinwebReconcileTimer();
			backgroundRunsCompleted();
		}
		return;
	}
	if (kind === "started" && run) {
		// Lookup loss or an early stopped status cannot undo native start
		// evidence for admitted work: asynchronous cleanup may still be active.
		run.started = true;
		if (!hasTintinwebQueuedRuns()) clearTintinwebReconcileTimer();
	}
	// No new work is inferred from `created` alone or a foreign/unknown
	// manager. Native terminal status also rejects late registration without
	// tombstones, while pending status admits same-ID queued resumes.
	if (!record?.pending || !record.detached) return;
	const started = kind === "started" || record.status === "running";
	const newQueuedGeneration = run?.started === true && !started;
	if (!run) {
		backgroundRuns.set(key, { provider: "tintinweb", id, mode: null, started });
	} else {
		run.started = started;
	}
	publishBackgroundCountIfChanged();
	if (!run || kind === "started" || newQueuedGeneration) {
		clearBackgroundWakeGraceTimer();
		armBackgroundHoldTimer();
	}
	// Running admission includes foreground-to-background handoff, whose
	// earlier foreground `started` was correctly ignored while blocking.
	if (!hasTintinwebQueuedRuns()) clearTintinwebReconcileTimer();
	armTintinwebReconcileTimer();
}

function subscribeToBackgroundSubagentEvents(pi) {
	if (typeof pi.events?.on !== "function") {
		return null;
	}
	let active = true;
	const unsubscribers = [];
	function on(name, handler) {
		const guardedHandler = (payload) => {
			if (active) handler(payload);
		};
		const unsubscribe = pi.events.on(name, guardedHandler);
		if (typeof unsubscribe === "function") {
			unsubscribers.push(unsubscribe);
		} else if (typeof pi.events.off === "function") {
			unsubscribers.push(() => pi.events.off(name, guardedHandler));
		}
	}
	on(SUBAGENT_ASYNC_STARTED_EVENT, (payload) => {
		if (!isRecord(payload)) return;
		const id = normalizeText(payload.id);
		if (!id || isAnotherSession(normalizeText(payload.sessionId))) return;
		backgroundRuns.set("nico:" + id, {
			provider: "nico",
			mode: normalizeText(payload.mode),
			parentWorkflowRunId: normalizeText(payload.parentWorkflowRunId),
		});
		publishBackgroundCountIfChanged();
		clearBackgroundWakeGraceTimer();
		armBackgroundHoldTimer();
	});

	on(SUBAGENT_ASYNC_COMPLETE_EVENT, (payload) => {
		const runId = resolveAsyncCompleteRunId(payload);
		if (!runId || isAnotherSession(normalizeText(payload.sessionId))) return;
		const key = "nico:" + runId;
		const completedRun = backgroundRuns.get(key);
		let changed = backgroundRuns.delete(key);
		if (completedRun?.mode === "workflow" || payload.mode === "workflow") {
			for (const [childId, child] of backgroundRuns) {
				if (child.provider === "nico" && child.parentWorkflowRunId === runId) {
					backgroundRuns.delete(childId);
					changed = true;
				}
			}
		}
		if (changed) {
			publishBackgroundCountIfChanged();
			const noWakeComing = payload.awaitedByWorkflow !== true &&
				(payload.triggerTurn === false || payload.intercomDelivered === true);
			backgroundRunsCompleted(noWakeComing);
		}
	});
	on("subagents:created", (payload) => observeTintinwebEvent("created", payload));
	on("subagents:started", (payload) => observeTintinwebEvent("started", payload));
	on("subagents:completed", (payload) => observeTintinwebEvent("terminal", payload));
	on("subagents:failed", (payload) => observeTintinwebEvent("terminal", payload));
	on("pi-dankhole:model-stall", observeModelStall);
	on("pi-dankhole:compaction-stall", observeCompactionStall);
	return () => {
		active = false;
		for (const unsubscribe of unsubscribers) {
			try {
				unsubscribe();
			} catch {
				// The inert guard still fences callbacks on a disposed bus.
			}
		}
	};
}

export default function quarterdeckLifecycle(pi) {
	// The optional live-settings capability is consumed before any lifecycle hook
	// can spawn a subprocess. Failure must not affect lifecycle delivery.
	try { activatePiLiveSettings(pi); } catch { delete process.env.QUARTERDECK_PI_LIVE_SETTINGS; }
	// Freeze launch authority at initialization so later environment changes cannot
	// move it. The adapter supplies one verified canonical checkout.
	const trustScope = process.env[WORKTREE_TRUST_SCOPE_ENV];
	const managedTrustScope =
		trustScope &&
		isAbsolute(trustScope) &&
		[HOOK_HTTP_TASK_ID_ENV, HOOK_HTTP_PROJECT_ID_ENV, HOOK_HTTP_SESSION_INSTANCE_ID_ENV].every((key) =>
			Boolean(process.env[key]?.trim()),
		)
			? trustScope
			: null;
	pi.on("project_trust", async (event, ctx) => {
		if (managedTrustScope && typeof event.cwd === "string" && typeof ctx.cwd === "string") {
			try {
				if (isAbsolute(event.cwd) && isAbsolute(ctx.cwd)) {
					const [scope, eventCwd, contextCwd] = await Promise.all([
						realpath(managedTrustScope),
						realpath(event.cwd),
						realpath(ctx.cwd),
					]);
					if (scope === managedTrustScope && eventCwd === scope && contextCwd === scope) {
						return { trusted: "yes", remember: false };
					}
				}
			} catch {
				// Deleted or redirected paths cannot retain the launch's trust authority.
			}
		}
		return { trusted: "undecided" };
	});

	pi.on("session_start", (_event, ctx) => {
		// A completed shutdown may be followed by Pi's explicit replacement
		// session_start. Nothing can reopen producers while cleanup is pending.
		if (shuttingDown) {
			if (!shutdownComplete) return;
			shuttingDown = false;
			shutdownComplete = false;
			shutdownPromise = null;
			deliveryAbortController = new AbortController();
			// This launch's producer may still have replay-owned predecessors.
			// Reload/reimport never resets its process-global replay handoff.
		}
		lastCtx = ctx;
		activeRunId = null;
		lastAssistantSummary = null;
		lastAssistantFailed = false;
		currentSessionId = getSessionId(ctx);
		currentSessionFileId = getSessionFileId(ctx);
		startPiUsage(ctx);
		// New/replaced session: pi-subagents does not re-emit starts for
		// restored runs, so any previously tracked background work can never
		// be resolved here. Flush whatever Review this session already owes
		// before dropping tracking, so a reload cannot strand the previous
		// turn's deferred settlement in Running forever; falls back to
		// today's Review behavior for the new session.
		const previousSettlement = flushDeferredSettlement();
		unsubscribeBackgroundEvents?.();
		clearBackgroundTracking();
		unsubscribeBackgroundEvents = subscribeToBackgroundSubagentEvents(pi);
		return Promise.all([previousSettlement, enqueueDurableHook(
			"activity",
			{
				hookEventName: "session_meta",
				sessionId: currentSessionId,
				backgroundSubagentCount: 0,
			},
			ctx,
		)]);
	});

	pi.on("session_shutdown", shutdownLifecycle);

	pi.on("model_select", (_event, ctx) => {
		if (!usagePublisher || shuttingDown) return;
		usageCtx = ctx;
		publishPiUsage(true);
	});

	pi.on("session_before_compact", (_event, ctx) => {
		observeNativeCompactionStart(ctx);
		if (!usagePublisher || shuttingDown) return;
		usageCtx = ctx;
		usageCompacting = true;
		publishPiUsage(true);
	});

	pi.on("session_compact", (_event, ctx) => {
		observeNativeCompactionSuccess(ctx);
		if (usagePublisher && !shuttingDown) {
			usageCtx = ctx;
			usageCompacting = false;
			publishPiUsage(true);
		}
	});

	pi.on("session_compact_failed", (_event, ctx) => {
		// A delayed native manual failure has no originating attempt ID. It
		// cannot cancel a newer compaction; use the producer's exact end.
		if (usagePublisher && !shuttingDown) {
			usageCtx = ctx;
			usageCompacting = false;
			publishPiUsage();
		}
	});

	pi.on("session_tree", (_event, ctx) => {
		if (!usagePublisher || shuttingDown) return;
		usageCtx = ctx;
		publishPiUsage(true);
		queuePiUsage(ctx);
	});

	// message_end precedes the local append. turn_end and agent_settled see
	// finalized assistant history, including any persisted partial reply.
	pi.on("turn_end", (_event, ctx) => queuePiUsage(ctx));
	pi.on("context", (_event, ctx) => queuePiUsage(ctx));

	pi.on("agent_start", (_event, ctx) => {
		if (shuttingDown) return;
		lastCtx = ctx;
		activeRunId = randomUUID();
		retireCompactionRun();
		compactionRunStartedAt = Date.now();
		foregroundActivity = "Pi is working";
		lastAssistantSummary = null;
		lastAssistantFailed = false;
		currentSessionId = getSessionId(ctx);
		currentSessionFileId = getSessionFileId(ctx);
		// The new run supersedes any run awaiting a deferred Review; keep
		// tracked background runs, they still belong to this session.
		deferredSettlement = null;
		clearBackgroundWakeGraceTimer();
		if (backgroundRuns.size === 0) clearBackgroundHoldTimer();
		return enqueueDurableHook(
			"to_in_progress",
			{
				hookEventName: "AgentStart",
				activityText: modelStallText() ?? foregroundActivity,
				backgroundSubagentCount: Math.min(999, countDisplayableBackgroundRuns()),
			},
			ctx,
		);
	});

	pi.on("agent_end", (event, ctx) => {
		if (shuttingDown) return;
		lastCtx = ctx;
		foregroundActivity = "Pi agent loop ended; waiting for settlement";
		const assistantMessage = lastAssistantMessage(event.messages);
		lastAssistantFailed = assistantMessage?.stopReason === "error";
		lastAssistantSummary = lastAssistantFailed
			? null
			: truncateReply(textFromContent(assistantMessage?.content)) ?? lastAssistantSummary;
		return enqueueDurableHook(
			"activity",
			{
				hookEventName: "AgentEnd",
				activityText: modelStallText() ?? foregroundActivity,
			},
			ctx,
		);
	});

	pi.on("agent_settled", (event, ctx) => {
		if (shuttingDown) return;
		lastCtx = ctx;
		queuePiUsage(ctx);
		const settledRunId = activeRunId;
		const aborted = event.aborted === true;
		const failed = lastAssistantFailed;
		const finalMessage = aborted || failed ? null : lastAssistantSummary;
		currentSessionId = getSessionId(ctx);
		currentSessionFileId = getSessionFileId(ctx);
		// Reconcile only not-yet-started queued cancellations/startup failures
		// that have no terminal event before deciding whether work remains.
		reconcileTintinwebRuns();
		publishBackgroundCountIfChanged();
		// Interruption/failure must surface immediately even with background
		// work pending; only a clean settle can be deferred.
		if (!aborted && !failed && backgroundRuns.size > 0) {
			for (const [id, stall] of modelStalls) {
				if (!stall.agentId || !backgroundRuns.has(tintinwebKey(stall.agentId))) modelStalls.delete(id);
			}
			const pendingCount = countDisplayableBackgroundRuns();
			deferredSettlement = { runId: settledRunId, finalMessage, sessionId: currentSessionId,
				transcriptPath: getSessionFilePath(ctx) };
			// The deferred record owns the run identity now; reset synchronously so a
			// completion arriving before this hook is delivered still sees Pi idle.
			activeRunId = null;
			lastAssistantSummary = null;
			lastAssistantFailed = false;
			return enqueueDurableHook(
				"activity",
				{
					hookEventName: "AgentSettledBackgroundPending",
					activityText: modelStallText() ?? describeBackgroundPendingActivity(finalMessage, pendingCount),
					finalMessage,
					turnId: settledRunId,
				},
				ctx,
			);
		}
		// An abort before the next run's agent_start settles with no active run;
		// it then ends the run still awaiting a deferred Review.
		modelStalls.clear();
		retireCompactionRun();
		const reviewRunId = settledRunId ?? deferredSettlement?.runId ?? null;
		deferredSettlement = null;
		clearBackgroundWakeGraceTimer();
		if (backgroundRuns.size === 0) clearBackgroundHoldTimer();
		// Retire this run before a queued next run can begin.
		activeRunId = null;
		lastAssistantSummary = null;
		lastAssistantFailed = false;
		return enqueueDurableHook(
			"to_review",
			{
				hookEventName: aborted ? "Interrupt" : failed ? "StopFailure" : "AgentSettled",
				activityText: aborted
					? "Pi interrupted"
					: failed
						? "Pi failed"
						: finalMessage ? "Final: " + finalMessage : "Waiting for review",
				finalMessage,
				turnId: reviewRunId,
			},
			ctx,
		);
	});

	pi.on("session_before_switch", (_event, ctx) => {
		if (usagePublisher && !shuttingDown) {
			usageCtx = ctx;
			publishPiUsage(true, true);
			// This handler vetoes the switch. Refresh from the same live context
			// after invalidating; a real replacement calls shutdown/start instead.
			armPiUsageTimer(PI_USAGE_REFRESH_DELAY_MS, false);
		}
		ctx.ui.notify("Quarterdeck-managed Pi sessions cannot switch provider session identity. Restart the task instead.", "warning");
		return { cancel: true };
	});

	pi.on("session_before_fork", (_event, ctx) => {
		ctx.ui.notify("Quarterdeck-managed Pi sessions cannot fork provider session identity.", "warning");
		return { cancel: true };
	});

	pi.on("tool_execution_start", (event, ctx) => {
		if (shuttingDown) return;
		lastCtx = ctx;
		const toolInput = rememberToolInput(event);
		foregroundActivity = formatToolActivity("Using", event.toolName, toolInput);
		const toolInputSummary = summarizeToolInput(event.toolName, toolInput);
		void emitQuarterdeckHook(
			"activity",
			{
				hookEventName: "ToolExecutionStart",
				activityText: foregroundActivity,
				toolName: event.toolName,
				toolInputSummary,
				toolUseId: getToolCallId(event),
			},
			ctx,
		);
	});

	pi.on("tool_execution_update", (event, _ctx) => {
		if (shuttingDown) return;
		rememberToolInput(event);
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (shuttingDown) return;
		lastCtx = ctx;
		const toolInput = resolveToolInput(event);
		foregroundActivity = formatToolActivity(event.isError ? "Failed" : "Completed", event.toolName, toolInput);
		const toolInputSummary = summarizeToolInput(event.toolName, toolInput);
		void emitQuarterdeckHook(
			"activity",
			{
				hookEventName: event.isError ? "ToolExecutionFailure" : "ToolExecutionEnd",
				activityText: foregroundActivity,
				toolName: event.toolName,
				toolInputSummary,
				toolUseId: getToolCallId(event),
			},
			ctx,
		);
		forgetToolInput(event);
	});
}
