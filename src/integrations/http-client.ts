import type { RuntimeIntegrationFetchOutcome } from "../core/api/integrations.js";
import type { IntegrationAuth } from "./contracts.js";
import { integrationWebUrl } from "./link-parsing.js";

export const INTEGRATION_HTTP_TIMEOUT_MS = 10_000;
export const AUTOMATIC_REQUESTS_PER_MINUTE = 30;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 600_000;
const RATE_LIMIT_MAX_MS = 86_400_000;
const REACHABILITY_TTL_MS = 120_000;

export type IntegrationFetchFailure = {
	outcome: Exclude<RuntimeIntegrationFetchOutcome, "ok">;
	/** Local admission deferred this attempt; no observation to store. */
	deferred?: boolean;
	httpStatus?: number;
};
export type IntegrationFetchResult<T> =
	| { outcome: "ok"; data: T; degraded?: IntegrationFetchFailure["outcome"] }
	| IntegrationFetchFailure;

/** A multi-request provider may observe new status before a follow-up request is deferred. */
export type IntegrationStatusResult<T> = IntegrationFetchResult<T> | { outcome: "busy"; deferred: true; observed: T };

const outcomeMessages: Record<RuntimeIntegrationFetchOutcome, string | null> = {
	ok: null,
	not_configured: "This host is not configured for the project.",
	unsupported: "Status is not supported for this link.",
	auth_missing: "No credentials are available for this host.",
	credential_store_unavailable: "The system credential store could not be read. Unlock it or try again later.",
	busy: "Quarterdeck deferred this request. Try again shortly.",
	auth_rejected: "The host rejected the credentials or their permissions.",
	not_found: "The host could not find this resource.",
	unreachable: "The host could not be reached.",
	certificate_error:
		"The host’s TLS certificate could not be verified. Check your trusted certificates and try again.",
	rate_limited: "The host is limiting requests. Try again later.",
	error: "The host returned an invalid or unsuccessful response.",
};

export function integrationOutcomeMessage(outcome: RuntimeIntegrationFetchOutcome): string | null {
	return outcomeMessages[outcome];
}

function statusOutcome(response: Response): IntegrationFetchFailure["outcome"] {
	switch (response.status) {
		case 401:
		case 403:
			return response.headers.has("retry-after") || hasNoRateAllowance(response.headers)
				? "rate_limited"
				: "auth_rejected";
		case 404:
			return "not_found";
		case 429:
			return "rate_limited";
		default:
			return "error";
	}
}

function hasNoRateAllowance(headers: Headers): boolean {
	return headers.get("x-ratelimit-remaining") === "0" || headers.get("ratelimit-remaining") === "0";
}

function rateLimitUntil(headers: Headers, now: number): number {
	const retryAfter = headers.get("retry-after");
	const delay =
		retryAfter && /^\d+$/.test(retryAfter)
			? now + Number(retryAfter) * 1_000
			: retryAfter
				? Date.parse(retryAfter)
				: 0;
	const reset = Number(headers.get("x-ratelimit-reset")) * 1_000;
	return Math.min(Math.max(now + BACKOFF_BASE_MS, delay || 0, reset || 0), now + RATE_LIMIT_MAX_MS);
}

const CERTIFICATE_ERRORS = new Set([
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE",
	"UNABLE_TO_GET_ISSUER_CERT",
	"UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
	"UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY",
	"UNABLE_TO_GET_CRL",
	"INVALID_CA",
	"SELF_SIGNED_CERT_IN_CHAIN",
	"DEPTH_ZERO_SELF_SIGNED_CERT",
	"CERT_HAS_EXPIRED",
	"CERT_NOT_YET_VALID",
	"CERT_REVOKED",
	"CERT_REJECTED",
	"CERT_UNTRUSTED",
	"CERT_SIGNATURE_FAILURE",
	"PATH_LENGTH_EXCEEDED",
	"INVALID_PURPOSE",
	"ERR_TLS_CERT_ALTNAME_INVALID",
	"ERR_SSL_CERTIFICATE_VERIFY_FAILED",
]);

function transportOutcome(error: unknown): "unreachable" | "certificate_error" {
	for (let depth = 0; depth < 4 && error && typeof error === "object"; depth++) {
		if ("code" in error && typeof error.code === "string" && CERTIFICATE_ERRORS.has(error.code))
			return "certificate_error";
		error = "cause" in error ? error.cause : undefined;
	}
	return "unreachable";
}

interface JsonRequestOptions {
	/** Trusted API base from settings (with fixed GitHub service mappings). */
	baseUrl: string;
	/** A provider-owned path, never the pasted task URL. */
	path: string;
	auth: IntegrationAuth;
	body?: object;
	signal?: AbortSignal;
	automatic?: boolean;
}

export type IntegrationJsonClient = Pick<IntegrationHttpClient, "requestJson" | "noteRateLimit">;
type OriginState = {
	active: number;
	healthyUntil: number;
	failureVersion: number;
	failureDelay: number;
	retryAt: number;
	rateLimitUntil: number;
	automaticStarts: number[];
};

export class IntegrationHttpClient {
	private readonly origins = new Map<string, OriginState>();
	private readonly active = new Set<{ state: OriginState }>();

	constructor(
		private readonly fetchImpl: typeof fetch = fetch,
		private readonly now = Date.now,
	) {}

	isKnownReachable(origin: string): boolean {
		return this.isHealthy(this.origins.get(origin));
	}

	hasConnectivityFailure(origin: string): boolean {
		return (this.origins.get(origin)?.failureDelay ?? 0) > 0;
	}

	private isHealthy(state?: OriginState): boolean {
		return !!state && state.healthyUntil > this.now();
	}

	private originState(origin: string): OriginState {
		let state = this.origins.get(origin);
		if (!state) {
			state = {
				active: 0,
				healthyUntil: 0,
				failureVersion: 0,
				failureDelay: 0,
				retryAt: 0,
				rateLimitUntil: 0,
				automaticStarts: [],
			};
			this.origins.set(origin, state);
		}
		return state;
	}

	private pruneBudget(state: OriginState, now: number): void {
		while (state.automaticStarts.length && (state.automaticStarts[0] ?? Number.POSITIVE_INFINITY) <= now - 60_000)
			state.automaticStarts.shift();
	}

	isDeferred(origin: string, automatic: boolean): boolean {
		const state = this.origins.get(origin);
		if (!state) return false;
		const now = this.now();
		this.pruneBudget(state, now);
		return (
			state.rateLimitUntil > now ||
			state.retryAt > now ||
			(automatic && state.automaticStarts.length >= AUTOMATIC_REQUESTS_PER_MINUTE)
		);
	}

	resetBackoff(origin: string): void {
		const state = this.origins.get(origin);
		if (state) state.retryAt = 0;
		// Manual recovery permits a probe, not a burst, and never overrides a host rate-limit deadline.
	}

	noteRateLimit(origin: string): void {
		const state = this.originState(origin);
		state.rateLimitUntil = Math.max(state.rateLimitUntil, this.now() + BACKOFF_BASE_MS);
	}

	forAutomaticRequests(): IntegrationJsonClient {
		return {
			requestJson: (options) => this.requestJson({ ...options, automatic: true }),
			noteRateLimit: (origin) => this.noteRateLimit(origin),
		};
	}

	async requestJson({
		baseUrl,
		path,
		auth,
		body,
		signal,
		automatic = false,
	}: JsonRequestOptions): Promise<IntegrationFetchResult<unknown>> {
		if (auth.kind === "none")
			return { outcome: auth.state === "unavailable" ? "credential_store_unavailable" : "auth_missing" };
		const base = integrationWebUrl(baseUrl);
		if (!base || base.search || base.hash || !path.startsWith("/") || path.startsWith("//"))
			return { outcome: "error" };
		const basePath = base.pathname.replace(/\/+$/, "");
		const endpoint = integrationWebUrl(`${base.origin}${basePath}${path}`);
		if (!endpoint || endpoint.origin !== base.origin || !endpoint.pathname.startsWith(`${basePath}/`)) {
			return { outcome: "error" };
		}
		const state = this.originState(endpoint.origin);
		const now = this.now();
		if (this.isDeferred(endpoint.origin, automatic)) return { outcome: "busy", deferred: true };
		const cold = !this.isHealthy(state);
		if (
			this.active.size >= 6 ||
			state.active >= (cold ? 1 : 3) ||
			(cold && [...this.active].filter((entry) => !this.isHealthy(entry.state)).length >= 2)
		) {
			return { outcome: "busy", deferred: true };
		}
		if (signal?.aborted) return { outcome: "busy", deferred: true };
		if (automatic) state.automaticStarts.push(now);
		const active = { state };
		state.active++;
		this.active.add(active);
		const failureVersion = state.failureVersion;
		const deadline = AbortSignal.timeout(INTEGRATION_HTTP_TIMEOUT_MS);
		const requestSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
		let receivedResponse = false;
		try {
			const authorization =
				auth.kind === "basic"
					? `Basic ${Buffer.from(`${auth.username}:${auth.token}`, "utf8").toString("base64")}`
					: `Bearer ${auth.token}`;
			const response = await this.fetchImpl(endpoint, {
				method: body ? "POST" : "GET",
				headers: {
					Accept: "application/json",
					Authorization: authorization,
					"User-Agent": "Quarterdeck",
					...(body ? { "Content-Type": "application/json" } : {}),
				},
				body: body ? JSON.stringify(body) : undefined,
				redirect: "manual",
				signal: requestSignal,
			});
			requestSignal.throwIfAborted();
			// An HTTP status (including 401 or 5xx) proves DNS and TLS worked.
			receivedResponse = true;
			state.healthyUntil = this.now() + REACHABILITY_TTL_MS;
			state.failureDelay = 0;
			state.retryAt = 0;
			const outcome = response.ok ? "ok" : statusOutcome(response);
			if (outcome === "rate_limited" || hasNoRateAllowance(response.headers)) {
				state.rateLimitUntil = Math.max(state.rateLimitUntil, rateLimitUntil(response.headers, this.now()));
			}
			if (
				!response.ok ||
				response.redirected ||
				Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES
			) {
				void response.body?.cancel().catch(() => {});
				return {
					outcome: response.ok ? "error" : statusOutcome(response),
					...(response.status === 400 ? { httpStatus: 400 } : {}),
				};
			}
			return await readJson(response, requestSignal);
		} catch (error) {
			if (signal?.aborted && signal.reason?.name !== "TimeoutError") return { outcome: "busy", deferred: true };
			// A deadline while reading a response body doesn't invalidate the
			// connection evidence already established by its headers.
			if (!receivedResponse && (state.failureVersion === failureVersion || state.failureDelay === 0)) {
				state.healthyUntil = 0;
				state.failureVersion++;
				state.failureDelay = Math.min(
					state.failureDelay ? state.failureDelay * 2 : BACKOFF_BASE_MS,
					BACKOFF_MAX_MS,
				);
				state.retryAt = this.now() + state.failureDelay;
			}
			return { outcome: transportOutcome(error) };
		} finally {
			state.active--;
			this.active.delete(active);
		}
	}
}

async function readJson(response: Response, signal: AbortSignal): Promise<IntegrationFetchResult<unknown>> {
	if (!response.body) return { outcome: "error" };
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		for (;;) {
			const part = await reader.read();
			signal.throwIfAborted();
			if (part.done) break;
			bytes += part.value.byteLength;
			if (bytes > MAX_RESPONSE_BYTES) {
				void reader.cancel().catch(() => {});
				return { outcome: "error" };
			}
			chunks.push(part.value);
		}
	} finally {
		reader.releaseLock();
	}
	try {
		const data: unknown = JSON.parse(Buffer.concat(chunks, bytes).toString("utf8"));
		return { outcome: "ok", data };
	} catch {
		return { outcome: "error" };
	}
}
