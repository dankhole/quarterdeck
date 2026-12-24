import type { WorkCredentialSlot } from "../../core/api/work.js";
import { isIntegrationAuthUrlAllowed, normalizeIntegrationBaseUrl } from "../../integrations/host-normalization.js";
import type { WorkActionContext, WorkActionExecutionResult, WorkHttpRequest } from "../types.js";

type ErrorResult = Exclude<WorkActionExecutionResult, { status: "succeeded" }>;
export type Checked<T> = { ok: true; value: T } | { ok: false; result: ErrorResult };
type Transport = Pick<WorkActionContext, "credentials" | "http" | "signal">;
type HttpChecked = { ok: true; value: unknown; headers: Record<string, string> } | { ok: false; result: ErrorResult };

export const failed = (message: string) => ({ status: "failed", message }) as const;
export const blocked = (message: string) => ({ status: "blocked", message }) as const;
export const unknown = (message: string) => ({ status: "unknown_outcome", message }) as const;
export const succeeded = (resultUrl: string | null, message: string | null = null) =>
	({ status: "succeeded", resultUrl: resultUrl && resultUrl.length <= 2048 ? resultUrl : null, message }) as const;

export function safeBase(input: string): string | null {
	const normalized = normalizeIntegrationBaseUrl(input);
	return normalized && isIntegrationAuthUrlAllowed(normalized.baseUrl) ? normalized.baseUrl : null;
}

export async function credential(context: Transport, slot: WorkCredentialSlot): Promise<Checked<string>> {
	if (context.signal.aborted) return { ok: false, result: failed("Cancelled before sending the action.") };
	try {
		const result = await context.credentials.read(slot, { signal: context.signal });
		if (result.status === "found") {
			return /^[!-~]+$/.test(result.secret)
				? { ok: true, value: result.secret }
				: { ok: false, result: failed("The saved credential is not a valid token. Replace it in Work Settings.") };
		}
		if (result.status !== "unavailable") {
			return { ok: false, result: failed("Save a credential for this connection in Work Settings.") };
		}
	} catch {
		// Do not put exception messages or credential store details into action history.
	}
	return { ok: false, result: failed("The system credential store could not be read.") };
}

/** GraphQL queries can POST without writing. Only a write can produce an unknown outcome. */
export function actionHttp(context: Transport, authorization: string, accept = "application/json") {
	return async (
		phase: "read" | "write",
		request: Omit<WorkHttpRequest, "headers" | "signal">,
	): Promise<HttpChecked> => {
		if (context.signal.aborted) return { ok: false, result: failed("Cancelled before sending the action.") };
		const ambiguous = unknown("The host did not confirm the action. Check the destination before trying again.");
		const unavailable = failed("The host could not be reached before the action was sent.");
		try {
			const response = await context.http.request({
				...request,
				signal: context.signal,
				headers: { Accept: accept, Authorization: authorization },
			});
			switch (response.kind) {
				case "ok":
					return { ok: true, value: response.body, headers: response.headers };
				case "http_error": {
					const { status } = response;
					if (phase === "write" && (status >= 500 || status < 400 || status === 408)) {
						return { ok: false, result: ambiguous };
					}
					if (status === 404 || status === 409 || status === 410 || status === 412) {
						return {
							ok: false,
							result: blocked(
								`The destination was not found or has changed (HTTP ${status}). Check it before approving again.`,
							),
						};
					}
					return { ok: false, result: failed(`The host rejected the request (HTTP ${status}).`) };
				}
				case "timeout":
				case "unreachable":
				case "aborted":
					return { ok: false, result: phase === "write" && !response.notSent ? ambiguous : unavailable };
			}
		} catch {
			// A rejected adapter promise carries no proof that the mutation was never sent.
			return { ok: false, result: phase === "write" ? ambiguous : unavailable };
		}
	};
}

export type ActionHttp = ReturnType<typeof actionHttp>;

export function numericId(value: unknown): string | null {
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
	return typeof value === "string" && /^[1-9]\d{0,19}$/.test(value) ? value : null;
}

export function record(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}
