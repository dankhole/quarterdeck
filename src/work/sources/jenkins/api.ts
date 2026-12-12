import { z } from "zod";
import type { WorkJenkinsConnection } from "../../../core/api/work.js";
import { isIntegrationAuthUrlAllowed, normalizeIntegrationBaseUrl } from "../../../integrations/host-normalization.js";
import type { WorkHttpResult, WorkSourceContext, WorkSourceFailure } from "../../types.js";
import { WORK_REQUEST_BUDGET_MESSAGE } from "../../work-http-admission.js";

export const JENKINS_IDENTITY_PATH = "/me/api/json?tree=id,fullName";
export const jenkinsIdentitySchema = z.object({ id: z.string().min(1).max(255) });
export const jenkinsBuildNumber = z.int().positive();

export function jenkinsBase(settings: WorkJenkinsConnection): string | null {
	const normalized = normalizeIntegrationBaseUrl(settings.baseUrl);
	return /^[A-Za-z0-9_-]{1,64}$/.test(settings.id) &&
		/^[^:\s\p{Cc}]{1,255}$/u.test(settings.username) &&
		normalized &&
		isIntegrationAuthUrlAllowed(normalized.baseUrl)
		? normalized.baseUrl
		: null;
}

export function sameJenkinsUser(left: string | null | undefined, right: string): boolean {
	return !!left?.trim() && left.trim().toLowerCase() === right.trim().toLowerCase();
}

export function jenkinsAuthorization(username: string, token: string): string {
	return `Basic ${Buffer.from(`${username}:${token}`, "utf8").toString("base64")}`;
}

function validSegment(segment: string): boolean {
	if (!segment || /[\\/\p{Cc}\p{Cs}]/u.test(segment)) return false;
	// A proxy may decode Jenkins' encoded branch separators before forwarding the path.
	return !segment
		.replace(/%2e/gi, ".")
		.split(/%2f/i)
		.some((part) => part === "." || part === "..");
}

/** path is Jenkins' fullName: nested items are separated by '/', and branch item names can themselves contain '%2F'. */
export function jenkinsJobEndpoint(jobPath: string): string | null {
	const parts = jobPath.split("/");
	if (jobPath.length > 1000 || !parts.every(validSegment)) return null;
	return parts.map((part) => `/job/${encodeURIComponent(part)}`).join("");
}

export function jenkinsApi(path: string, tree: string): string {
	return `${path}/api/json?${new URLSearchParams({ tree })}`;
}

export function jenkinsHeader(headers: Record<string, string>, name: string): string | undefined {
	return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
}

export const JENKINS_CHECKPOINT_MESSAGE = "The Jenkins check stopped at its deadline and will resume next time.";
type ReadContext = Pick<WorkSourceContext, "credentials" | "http" | "signal" | "now" | "checkpointAt">;
export type JenkinsBudget = { remaining: number };
type Outcome = { body: unknown; headers: Record<string, string>; status: number };
export type JenkinsReader = {
	base: string;
	get(path: string, headers?: Record<string, string>): Promise<Outcome>;
};

export class JenkinsReadError extends Error {
	constructor(
		readonly failure: WorkSourceFailure,
		readonly httpStatus?: number,
	) {
		super(failure.message);
	}
}

export function readError(message: string): JenkinsReadError {
	return new JenkinsReadError({ kind: "error", message });
}

function checkDeadline(context: ReadContext) {
	if (context.signal.aborted) throw readError("Jenkins check was cancelled.");
	if (context.checkpointAt !== undefined && context.now() >= context.checkpointAt)
		throw readError(JENKINS_CHECKPOINT_MESSAGE);
}

function authError(message: string): JenkinsReadError {
	return new JenkinsReadError({ kind: "auth_required", message });
}

function parseResult(result: WorkHttpResult, now: number): Outcome {
	switch (result.kind) {
		case "ok":
			return result;
		case "aborted":
			throw readError("Jenkins check was cancelled.");
		case "timeout":
			throw new JenkinsReadError({ kind: "unreachable", message: "Jenkins did not respond in time." });
		case "unreachable":
			if (result.notSent && result.message === WORK_REQUEST_BUDGET_MESSAGE) throw readError(result.message);
			throw new JenkinsReadError({ kind: "unreachable", message: "Jenkins could not be reached." });
		case "http_error": {
			const retryAfter = jenkinsHeader(result.headers, "retry-after");
			const rateLimited = !!retryAfter || jenkinsHeader(result.headers, "x-ratelimit-remaining") === "0";
			if (result.status === 429 || (result.status === 403 && rateLimited) || (result.status === 503 && retryAfter)) {
				const delay = /^\d+$/.test(retryAfter ?? "")
					? Number(retryAfter) * 1000
					: Date.parse(retryAfter ?? "") - now;
				throw new JenkinsReadError({
					kind: "rate_limited",
					message: "Jenkins is limiting requests.",
					retryAfterMs: Number.isFinite(delay) ? Math.max(0, Math.min(delay, 86_400_000)) : null,
				});
			}
			if (result.status === 401 || result.status === 403) {
				throw authError("Jenkins rejected the saved credential or its permissions.");
			}
			throw new JenkinsReadError(
				{ kind: "error", message: `Jenkins returned HTTP ${result.status}.` },
				result.status,
			);
		}
	}
}

export async function jenkinsReader(
	context: ReadContext,
	settings: WorkJenkinsConnection,
	budget: JenkinsBudget,
): Promise<JenkinsReader> {
	const base = jenkinsBase(settings);
	if (!base) throw readError("Set a valid Jenkins URL and username in Work Settings.");
	checkDeadline(context);
	const token = await context.credentials.read(`jenkins:${settings.id}`, { signal: context.signal }).catch(() => null);
	if (token?.status === "missing") throw authError("Save a Jenkins API token in Work Settings.");
	if (token?.status !== "found") throw readError("The system credential store could not be read.");
	if (!/^[!-~]{1,4096}$/.test(token.secret))
		throw authError("Replace the invalid Jenkins API token in Work Settings.");
	const authorization = jenkinsAuthorization(settings.username, token.secret);
	return {
		base,
		async get(path, headers) {
			checkDeadline(context);
			if (budget.remaining <= 0) throw readError(WORK_REQUEST_BUDGET_MESSAGE);
			budget.remaining--;
			let response: WorkHttpResult;
			try {
				response = await context.http.request({
					method: "GET",
					url: `${base}${path}`,
					headers: { Accept: "application/json", ...headers, Authorization: authorization },
					signal: context.signal,
				});
			} catch {
				throw new JenkinsReadError({ kind: "unreachable", message: "Jenkins could not be reached." });
			}
			return parseResult(response, context.now());
		},
	};
}

export async function jenkinsIdentity(reader: JenkinsReader): Promise<string> {
	const response = await reader.get(JENKINS_IDENTITY_PATH);
	const parsed = jenkinsIdentitySchema.safeParse(response.body);
	if (!parsed.success) throw authError("Jenkins did not confirm the signed-in account.");
	return parsed.data.id;
}
