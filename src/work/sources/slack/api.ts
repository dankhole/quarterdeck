import { z } from "zod";
import type { WorkSourceContext, WorkSourceFailure } from "../../types.js";

const apiUrl = "https://slack.com/api/";
const methodLimits = {
	"auth.test": 1,
	"users.conversations": 2,
	"conversations.history": 1,
	"conversations.replies": 1,
	"search.messages": 4,
	"users.info": 10,
} as const;
type Method = keyof typeof methodLimits;
export type LimitedMethod = "conversations.history" | "conversations.replies";

export class SlackReadError extends Error {
	constructor(
		readonly failure: WorkSourceFailure,
		readonly code: string | null = null,
	) {
		super(failure.message);
	}
}

export function isFatalRead(error: SlackReadError): boolean {
	return error.failure.kind === "auth_required" || error.failure.kind === "rate_limited" || error.code === "aborted";
}

export async function createSlackReader(
	context: Pick<WorkSourceContext, "credentials" | "http" | "signal" | "now">,
	nextReadAt: Record<LimitedMethod, number>,
) {
	const credential = await context.credentials.read("slack", { signal: context.signal });
	if (credential.status !== "found") {
		throw new SlackReadError(
			credential.status === "missing"
				? { kind: "auth_required", message: "Save a Slack user token in Work settings." }
				: { kind: "error", message: "The system credential store is unavailable for Slack." },
		);
	}
	const token = credential.secret;
	const counts = new Map<Method, number>();
	let successfulReads = 0;

	function canRead(method: Method): boolean {
		return (
			(counts.get(method) ?? 0) < methodLimits[method] &&
			(!isLimitedMethod(method) || nextReadAt[method] <= context.now())
		);
	}

	async function read<T>(method: Method, schema: z.ZodType<T>, form?: Record<string, string>): Promise<T> {
		if (context.signal.aborted) throw aborted();
		if (!canRead(method)) throw new Error(`Slack read budget exceeded: ${method}`);
		counts.set(method, (counts.get(method) ?? 0) + 1);
		// Slack's stricter history/replies tier allows one request per minute and 15 messages per page.
		if (isLimitedMethod(method)) nextReadAt[method] = context.now() + 60_000;
		const result = await context.http.request({
			method: "POST",
			url: `${apiUrl}${method}`,
			headers: { Authorization: `Bearer ${token}` },
			form: form ?? {},
			signal: context.signal,
		});
		if (result.kind === "aborted") throw aborted();
		if (result.kind === "unreachable" || result.kind === "timeout") {
			throw new SlackReadError({ kind: "unreachable", message: `Could not reach Slack (${method}).` });
		}
		const envelope = z.object({ ok: z.boolean(), error: z.string().optional(), needed: z.string().optional() });
		const parsed = envelope.safeParse(result.body);
		const error = parsed.data?.error ?? null;
		if (result.status === 429 || error === "ratelimited") {
			const header = Object.entries(result.headers).find(([name]) => name.toLowerCase() === "retry-after")?.[1];
			const retryAfterMs = parseRetryAfter(header, context.now());
			if (isLimitedMethod(method) && retryAfterMs !== null) {
				nextReadAt[method] = Math.max(nextReadAt[method], context.now() + retryAfterMs);
			}
			throw new SlackReadError({ kind: "rate_limited", message: `Slack is rate limiting ${method}.`, retryAfterMs });
		}
		if (result.status === 401 || error === "invalid_auth" || error === "not_authed" || error === "token_revoked") {
			throw new SlackReadError({
				kind: "auth_required",
				message: "Slack rejected the user token. Check it in Work settings.",
			});
		}
		if (error === "missing_scope" || error === "not_allowed_token_type") {
			const needed = parsed.data?.needed?.slice(0, 200);
			const scope = needed && /^[a-z0-9:,._ -]+$/i.test(needed) ? needed : expectedScope(method, form);
			throw new SlackReadError(
				{ kind: "error", message: `Slack ${method} needs a user token with ${scope} scope.` },
				error,
			);
		}
		if (result.kind !== "ok" || !parsed.data?.ok) {
			throw new SlackReadError({ kind: "error", message: `Slack could not complete ${method}.` }, error);
		}
		const data = schema.safeParse(result.body);
		if (!data.success) {
			throw new SlackReadError({ kind: "error", message: `Slack returned an incomplete ${method} response.` });
		}
		if (method !== "auth.test" && method !== "users.info") successfulReads++;
		return data.data;
	}
	return {
		canRead,
		read,
		hasReadData: () => successfulReads > 0,
		hasAttemptedData: () => counts.size > Number(counts.has("auth.test")),
	};
}

export type SlackReader = Awaited<ReturnType<typeof createSlackReader>>;

function isLimitedMethod(method: Method): method is LimitedMethod {
	return method === "conversations.history" || method === "conversations.replies";
}

function aborted(): SlackReadError {
	return new SlackReadError({ kind: "unreachable", message: "Slack check was cancelled." }, "aborted");
}

function parseRetryAfter(value: string | undefined, now: number): number | null {
	if (!value?.trim()) return null;
	if (/^\d+(?:\.\d+)?$/.test(value.trim())) {
		const ms = Number(value) * 1000;
		return Number.isSafeInteger(ms) ? ms : null;
	}
	const date = Date.parse(value);
	return Number.isFinite(date) ? Math.max(0, date - now) : null;
}

function expectedScope(method: Method, form?: Record<string, string>): string {
	switch (method) {
		case "search.messages":
			return "search:read";
		case "users.info":
			return "users:read";
		case "users.conversations":
			return form?.types === "im,mpim" ? "im:read / mpim:read" : "channels:read / groups:read";
		case "conversations.history":
		case "conversations.replies":
			return "im:history, mpim:history, channels:history or groups:history (depending on the conversation)";
		case "auth.test":
			return "the workspace's Slack user-token permissions";
	}
}
