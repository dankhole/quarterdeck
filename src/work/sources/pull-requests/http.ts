import type { WorkGitHostConnection } from "../../../core/api/work.js";
import { isIntegrationAuthUrlAllowed, normalizeIntegrationBaseUrl } from "../../../integrations/host-normalization.js";
import { integrationWebUrl } from "../../../integrations/link-parsing.js";
import { githubApiOrigin } from "../../../integrations/providers/github.js";
import type { WorkSourceContext, WorkSourceFailure } from "../../types.js";
import { WORK_REQUEST_BUDGET_MESSAGE } from "../../work-http-admission.js";
import { invalid, type Read } from "./model.js";

type ConnectionContext = Pick<WorkSourceContext, "credentials" | "http" | "signal" | "now">;
type Response = { body: unknown; headers: Record<string, string> };

export function trackRequestBudget(http: ConnectionContext["http"]) {
	let exhausted = false;
	return {
		client: {
			async request(input: Parameters<ConnectionContext["http"]["request"]>[0]) {
				if (exhausted) return { kind: "unreachable", message: WORK_REQUEST_BUDGET_MESSAGE, notSent: true } as const;
				const result = await http.request(input);
				exhausted ||=
					result.kind === "unreachable" &&
					result.notSent === true &&
					result.message === WORK_REQUEST_BUDGET_MESSAGE;
				return result;
			},
		},
		get exhausted() {
			return exhausted;
		},
	};
}

export function header(headers: Record<string, string>, name: string): string | undefined {
	return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
}

function retryAfter(headers: Record<string, string>, now: number): number | null {
	const retry = header(headers, "retry-after");
	if (retry) {
		const time = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - now;
		if (Number.isFinite(time)) return Math.max(0, time);
	}
	const reset = header(headers, "x-ratelimit-reset");
	const time = reset && /^\d+$/.test(reset) ? Number(reset) * 1000 - now : NaN;
	return Number.isFinite(time) ? Math.max(0, time) : null;
}

export function pullRequestHostBases(
	host: WorkGitHostConnection,
): { web: string; rest: string; graphql: string } | null {
	const normalized = normalizeIntegrationBaseUrl(host.baseUrl);
	if (!normalized || !isIntegrationAuthUrlAllowed(normalized.baseUrl)) return null;
	if (host.provider === "bitbucket_server") {
		return { web: normalized.baseUrl, rest: normalized.baseUrl, graphql: normalized.baseUrl };
	}
	const url = integrationWebUrl(normalized.baseUrl);
	if (!url) return null;
	if (url.origin === "https://api.github.com") {
		return { web: "https://github.com", rest: url.origin, graphql: url.origin };
	}
	const cloud = githubApiOrigin(normalized.baseUrl);
	if (cloud !== url.origin) return { web: normalized.baseUrl, rest: cloud, graphql: cloud };
	const web = normalized.baseUrl.replace(/\/api(?:\/v3)?$/, "");
	return { web, rest: `${web}/api/v3`, graphql: `${web}/api` };
}

export class HostReader {
	#stopped: WorkSourceFailure | null = null;

	constructor(
		readonly connection: WorkGitHostConnection,
		readonly bases: { web: string; rest: string; graphql: string },
		private readonly secret: string,
		private readonly context: ConnectionContext,
	) {}

	stop(failure: WorkSourceFailure): void {
		this.#stopped = failure;
	}

	get blockingFailure(): WorkSourceFailure | null {
		return this.#stopped;
	}

	async request(
		path: string,
		options: {
			graphql?: { query: string; variables: Record<string, unknown> };
			repositoryList?: boolean;
			accept?: string;
		} = {},
	): Promise<Read<Response> & { status?: number }> {
		const { graphql } = options;
		if (this.#stopped) return { ok: false, failure: this.#stopped };
		if (this.context.signal.aborted) return invalid("Pull request check was cancelled.");
		const response = await this.context.http.request({
			method: graphql ? "POST" : "GET",
			url: `${graphql ? this.bases.graphql : this.bases.rest}${path}`,
			headers: {
				Authorization: `Bearer ${this.secret}`,
				Accept:
					options.accept ??
					(this.connection.provider === "github" ? "application/vnd.github+json" : "application/json"),
			},
			body: graphql,
			signal: this.context.signal,
		});
		switch (response.kind) {
			case "ok":
				return { ok: true, value: response };
			case "http_error": {
				const { status, headers } = response;
				if (
					status === 429 ||
					(status === 403 &&
						(header(headers, "x-ratelimit-remaining") === "0" ||
							header(headers, "ratelimit-remaining") === "0" ||
							header(headers, "retry-after") !== undefined))
				) {
					const failure = {
						kind: "rate_limited",
						message: "Git host rate limit reached.",
						retryAfterMs: retryAfter(headers, this.context.now()),
					} as const;
					this.stop(failure);
					return { ok: false, failure, status };
				}
				// A list can be forbidden for just one repository; a later failure stops the
				// host after it had allowed the repository list to be read.
				if (status === 401 || (status === 403 && !options.repositoryList)) {
					const failure = {
						kind: "auth_required",
						message: "Git host rejected the credential or its permissions.",
					} as const;
					this.stop(failure);
					return { ok: false, failure, status };
				}
				return { ...invalid(`Git host read failed (HTTP ${status}).`), status };
			}
			case "unreachable":
			case "timeout":
				return { ok: false, failure: { kind: "unreachable", message: "Git host could not be reached." } };
			case "aborted":
				return invalid("Pull request check was cancelled.");
		}
	}
}

export async function connectHost(host: WorkGitHostConnection, context: ConnectionContext): Promise<Read<HostReader>> {
	const urls = pullRequestHostBases(host);
	if (!urls || !/^[A-Za-z0-9_-]{1,64}$/.test(host.id))
		return invalid("Git host settings are invalid; use a secure base URL and a valid connection ID.");
	const credential = await context.credentials.read(`git_host:${host.id}`, { signal: context.signal });
	if (credential.status === "unavailable") return invalid("Git host credential store is unavailable.");
	if (credential.status !== "found" || !credential.secret.trim()) {
		return {
			ok: false,
			failure: { kind: "auth_required", message: "Save a credential for the Git host in Work Settings." },
		};
	}
	return {
		ok: true,
		value: new HostReader({ ...host, username: host.username.trim() }, urls, credential.secret, context),
	};
}
