import { z } from "zod";
import { WORK_DATADOG_SITE_HOSTS, type WorkDatadogSite } from "../../../core/api/work.js";
import type { WorkSourceContext, WorkSourceFailure } from "../../types.js";

type ConnectionContext = Pick<WorkSourceContext, "profile" | "credentials" | "http" | "signal" | "now">;
type DatadogResult<T> = { ok: true; data: T } | { ok: false; failure: WorkSourceFailure; status?: number };

export interface DatadogClient {
	site: WorkDatadogSite;
	webBase: string;
	get(path: string, params?: Record<string, string>): Promise<DatadogResult<unknown>>;
}

const cancelled: WorkSourceFailure = { kind: "error", message: "The Datadog check was cancelled." };

function retryDelay(headers: Record<string, string>): number | null {
	// Datadog's reset header is seconds remaining in the rate-limit window, not an epoch timestamp.
	const value = Object.entries(headers)
		.find(([key]) => key.toLowerCase() === "x-ratelimit-reset")?.[1]
		.trim();
	return value && /^\d+$/.test(value) ? Math.min(Number(value), 86_400) * 1000 : null;
}

export async function connectDatadog(context: ConnectionContext): Promise<DatadogResult<DatadogClient>> {
	const site = context.profile.connections.datadog?.site;
	if (!site) return { ok: false, failure: { kind: "error", message: "Select a Datadog site before connecting." } };
	const { api: apiBase, web: webBase } = WORK_DATADOG_SITE_HOSTS[site];
	if (context.signal.aborted) return { ok: false, failure: cancelled };
	const [api, app] = await Promise.all([
		context.credentials.read("datadog_api", { signal: context.signal }),
		context.credentials.read("datadog_app", { signal: context.signal }),
	]);
	if (api.status === "unavailable" || app.status === "unavailable")
		return { ok: false, failure: { kind: "error", message: "The system credential store could not be read." } };
	if (api.status !== "found" || !api.secret.trim() || app.status !== "found" || !app.secret.trim())
		return { ok: false, failure: { kind: "auth_required", message: "Save both Datadog keys before connecting." } };
	const headers = { Accept: "application/json", "DD-API-KEY": api.secret, "DD-APPLICATION-KEY": app.secret };
	return {
		ok: true,
		data: {
			site,
			webBase,
			async get(path, params) {
				if (context.signal.aborted) return { ok: false, failure: cancelled };
				const query = params ? `?${new URLSearchParams(params)}` : "";
				const response = await context.http.request({
					method: "GET",
					url: `${apiBase}${path}${query}`,
					headers,
					signal: context.signal,
				});
				switch (response.kind) {
					case "ok":
						return { ok: true, data: response.body };
					case "aborted":
						return { ok: false, failure: cancelled };
					case "timeout":
						return { ok: false, failure: { kind: "unreachable", message: "Datadog did not respond in time." } };
					case "unreachable":
						return { ok: false, failure: { kind: "unreachable", message: "Datadog could not be reached." } };
					case "http_error": {
						const { status } = response;
						if (status === 429)
							return {
								ok: false,
								status,
								failure: {
									kind: "rate_limited",
									message: "Datadog is limiting requests.",
									retryAfterMs: retryDelay(response.headers),
								},
							};
						if (status === 401 || status === 403)
							return {
								ok: false,
								status,
								failure: {
									kind: "auth_required",
									message: "Datadog rejected the saved keys or their permissions.",
								},
							};
						return { ok: false, status, failure: { kind: "error", message: `Datadog returned HTTP ${status}.` } };
					}
				}
			},
		},
	};
}

const validationSchema = z.object({ valid: z.boolean() });
const currentUserSchema = z.object({
	data: z.object({
		id: z.string().nullish(),
		attributes: z.object({ name: z.string().nullish(), email: z.string().nullish(), handle: z.string().nullish() }),
	}),
});

export async function testDatadogConnection(client: DatadogClient) {
	const validation = await client.get("/api/v1/validate");
	if (!validation.ok) return { ok: false, message: validation.failure.message, identity: null };
	if (!validationSchema.safeParse(validation.data).data?.valid)
		return { ok: false, message: "Datadog did not validate the saved API key.", identity: null };
	const monitors = await client.get("/api/v1/monitor", { page_size: "1" });
	if (!monitors.ok)
		return {
			ok: false,
			message:
				monitors.status === 403
					? "The application key can't read monitors (needs monitors_read)."
					: monitors.failure.message,
			identity: null,
		};
	const result = await client.get("/api/v2/current_user");
	const user = result.ok ? currentUserSchema.safeParse(result.data).data?.data : undefined;
	const identity = [user?.attributes.name, user?.attributes.email, user?.attributes.handle, user?.id]
		.map((value) => value?.trim())
		.find(Boolean);
	return {
		ok: true,
		message: identity ? "Connected to Datadog." : "Connected to Datadog. The account identity could not be read.",
		identity: identity?.slice(0, 255) ?? null,
	};
}
