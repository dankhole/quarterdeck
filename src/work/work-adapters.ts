import type { WorkCredentialSlot, WorkCredentialStatus } from "../core/api/work.js";
import {
	createIntegrationCommandRunner,
	type IntegrationCredentialBackend,
	integrationCommandEnvironment,
	isIsolatedIntegrationRuntime,
} from "../integrations/credential-store.js";
import { createMacOSCredentialBackend } from "../integrations/credential-store-macos.js";
import { createWindowsCredentialBackend } from "../integrations/credential-store-windows.js";
import { isIntegrationAuthUrlAllowed } from "../integrations/host-normalization.js";
import { INTEGRATION_HTTP_TIMEOUT_MS } from "../integrations/http-client.js";
import { integrationWebUrl } from "../integrations/link-parsing.js";
import type { WorkCredentialAccess, WorkHttpClient, WorkHttpRequest, WorkHttpResult } from "./types.js";
import { WorkHttpAdmission } from "./work-http-admission.js";

const RESOURCE = "Quarterdeck Work";
const UNAVAILABLE = { status: "unavailable", reason: "The system credential store is unavailable." } as const;

export function createWorkCredentialBackend(): IntegrationCredentialBackend {
	if (isIsolatedIntegrationRuntime(process.env)) {
		const secrets = new Map<string, string>();
		return {
			read: async (account) => {
				const secret = secrets.get(account);
				return secret === undefined ? { status: "missing" } : { status: "found", secret };
			},
			write: async (account, secret) => {
				secrets.set(account, secret);
				return { status: "ok" };
			},
			delete: async (account) => {
				secrets.delete(account);
				return { status: "ok" };
			},
		};
	}
	const run = createIntegrationCommandRunner();
	const env = integrationCommandEnvironment(process.env, process.platform);
	if (process.platform === "darwin") return createMacOSCredentialBackend(run, env, RESOURCE);
	if (process.platform === "win32") return createWindowsCredentialBackend(run, env, RESOURCE);
	return { read: async () => UNAVAILABLE, write: async () => UNAVAILABLE, delete: async () => UNAVAILABLE };
}

const isWorkSecret = (value: string) => /^[\x21-\x7e]{1,4096}$/.test(value);

export class WorkCredentials {
	private readonly pending = new Map<string, Promise<unknown>>();

	constructor(private readonly backend: IntegrationCredentialBackend) {}

	forProfile(id: string, outlookCurrent?: () => Promise<boolean>): WorkCredentialAccess {
		let outlookToken: string | null = null;
		const access: WorkCredentialAccess = {
			read: async (slot, options) => {
				try {
					const result = await this.backend.read(`${id}:${slot}`, options);
					if (outlookCurrent && slot === "outlook")
						outlookToken = result.status === "found" ? result.secret : null;
					return result;
				} catch {
					return UNAVAILABLE;
				}
			},
		};
		if (outlookCurrent)
			access.rotate = async (slot, secret, options) => {
				const previous = outlookToken;
				if (slot !== "outlook" || !previous || !isWorkSecret(secret)) return { ok: false };
				const account = `${id}:${slot}`;
				const ok = await this.mutate(account, async () => {
					if (options?.signal?.aborted || !(await outlookCurrent())) return false;
					const current = await this.backend.read(account, options);
					if (
						current.status !== "found" ||
						current.secret !== previous ||
						options?.signal?.aborted ||
						!(await outlookCurrent())
					)
						return false;
					return (await this.backend.write(account, secret)).status === "ok";
				}).catch(() => false);
				if (ok) outlookToken = secret;
				return { ok };
			};
		return access;
	}

	private async mutate<T>(account: string, operation: () => Promise<T>): Promise<T> {
		const result = (this.pending.get(account) ?? Promise.resolve()).catch(() => {}).then(operation);
		this.pending.set(account, result);
		try {
			return await result;
		} finally {
			if (this.pending.get(account) === result) this.pending.delete(account);
		}
	}

	async status(id: string, slot: WorkCredentialSlot): Promise<WorkCredentialStatus> {
		const result = await this.forProfile(id).read(slot);
		return {
			slot,
			status: result.status === "found" ? "saved" : result.status,
			message: result.status === "unavailable" ? UNAVAILABLE.reason : null,
		};
	}

	async set(id: string, slot: WorkCredentialSlot, secret: string) {
		if (!isWorkSecret(secret)) return false;
		const account = `${id}:${slot}`;
		return this.mutate(account, async () => (await this.backend.write(account, secret)).status === "ok");
	}

	async clear(id: string, slot: WorkCredentialSlot) {
		const account = `${id}:${slot}`;
		return this.mutate(account, async () => (await this.backend.delete(account)).status === "ok");
	}
}

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

async function readBoundedBody(response: Response, signal: AbortSignal): Promise<unknown> {
	if (!response.body) return null;
	if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
		void response.body.cancel().catch(() => {});
		return null;
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		for (;;) {
			const chunk = await reader.read();
			signal.throwIfAborted();
			if (chunk.done) break;
			bytes += chunk.value.byteLength;
			if (bytes > MAX_RESPONSE_BYTES) {
				void reader.cancel().catch(() => {});
				return null;
			}
			chunks.push(chunk.value);
		}
		if (!bytes) return null;
		const text = Buffer.concat(chunks, bytes).toString("utf8");
		const contentType = response.headers.get("content-type");
		if (contentType && !/\bjson\b/i.test(contentType)) return text;
		try {
			return JSON.parse(text) as unknown;
		} catch {
			return contentType ? null : text;
		}
	} finally {
		reader.releaseLock();
	}
}

/** Work needs raw status and headers plus form bodies and methods that the integrations JSON client does not expose. */
export function createWorkHttpClient(fetchImpl: typeof fetch = fetch): WorkHttpClient {
	const admission = new WorkHttpAdmission();
	async function send(
		{ method, url, headers, body, form, signal, timeoutMs }: WorkHttpRequest,
		beforeSend?: () => Promise<boolean>,
	): Promise<WorkHttpResult> {
		const endpoint = integrationWebUrl(url);
		if (
			!endpoint ||
			!isIntegrationAuthUrlAllowed(endpoint.href) ||
			endpoint.hash ||
			(body !== undefined && form !== undefined)
		) {
			return { kind: "http_error", status: 400, headers: {}, body: null };
		}
		const requestHeaders = new Headers(headers);
		if (!requestHeaders.has("accept")) requestHeaders.set("accept", "application/json");
		requestHeaders.set("user-agent", "Quarterdeck");
		let serialized: string | undefined;
		if (form) {
			requestHeaders.set("content-type", "application/x-www-form-urlencoded");
			serialized = new URLSearchParams(form).toString();
		} else if (body !== undefined) {
			requestHeaders.set("content-type", "application/json");
			serialized = JSON.stringify(body);
		}
		const release = await admission.acquire(endpoint.origin, signal);
		if (!release) return signal?.aborted ? { kind: "aborted", notSent: true } : { kind: "timeout", notSent: true };
		const deadline = AbortSignal.timeout(Math.max(1, Math.min(60_000, timeoutMs ?? INTEGRATION_HTTP_TIMEOUT_MS)));
		const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
		try {
			if (beforeSend && !(await beforeSend())) return { kind: "aborted", notSent: true };
			if (requestSignal.aborted)
				return signal?.aborted ? { kind: "aborted", notSent: true } : { kind: "timeout", notSent: true };
			const response = await fetchImpl(endpoint, {
				method,
				headers: requestHeaders,
				body: serialized,
				redirect: "manual",
				signal: requestSignal,
			});
			requestSignal.throwIfAborted();
			const responseHeaders = Object.fromEntries(response.headers);
			// Never follow redirects, even same-origin. A write may already have landed;
			// leave its status classification to the executor.
			if (response.redirected) {
				void response.body?.cancel().catch(() => {});
				return { kind: "unreachable", message: "The host redirected this request." };
			}
			const data = await readBoundedBody(response, requestSignal);
			return {
				kind: response.ok ? "ok" : "http_error",
				status: response.status,
				headers: responseHeaders,
				body: data,
			};
		} catch {
			if (signal?.aborted) return { kind: "aborted" };
			if (deadline.aborted) return { kind: "timeout" };
			return { kind: "unreachable", message: "The host could not be reached." };
		} finally {
			release();
		}
	}
	return { request: send, requestGuarded: send };
}
