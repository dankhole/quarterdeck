import { randomBytes, randomUUID } from "node:crypto";
import type { z } from "zod";
import type {
	WorkOutlookConnection,
	WorkProfileSettings,
	workBrowserLoginStartResponseSchema,
	workDeviceLoginPollResponseSchema,
	workDeviceLoginStartResponseSchema,
} from "../core/api/work.js";
import { safeIntegrationNavigationUrl } from "../integrations/link-parsing.js";
import { buildAuthorizeUrl, createPkcePair, exchangeAuthorizationCode } from "./sources/outlook/browser-login.js";
import {
	hasOutlookConnection,
	pollOutlookDeviceLogin,
	startOutlookDeviceLogin,
} from "./sources/outlook/device-login.js";
import type { WorkHttpClient } from "./types.js";
import { WorkError } from "./work-errors.js";
import { listenWorkOAuthCallback, type WorkOAuthCallback } from "./work-oauth-loopback.js";

type PollReply = z.infer<typeof workDeviceLoginPollResponseSchema>;
type LoginFlow =
	| { kind: "device"; code: string; interval: number; nextPollAt: number }
	| {
			kind: "browser";
			redirectUri: string;
			codeVerifier: string;
			callback: WorkOAuthCallback | null;
			close: () => void;
	  };
type Session = {
	id: string;
	controller: AbortController;
	profileUpdatedAt: number;
	connection: WorkOutlookConnection;
	flow: LoginFlow | null;
	expiresAt: number;
	polling: boolean;
	committing?: Promise<PollReply>;
	timer?: ReturnType<typeof setTimeout>;
};
export type VerifiedOutlookSignIn = { account: string; accountId: string; refreshToken: string };
const MINUTE = 60_000;
const BROWSER_LOGIN_MS = 10 * MINUTE;
const MAX_LOGIN_MS = 30 * MINUTE;
const expired: PollReply = { status: "expired", account: null, message: "Start Outlook sign-in again." };
const pending: PollReply = { status: "pending", account: null, message: null };
const conflict = () => new WorkError("CONFLICT", "The Work profile changed. Start Outlook sign-in again.");
const microsoftVerificationOrigins = new Set([
	"https://microsoft.com",
	"https://www.microsoft.com",
	"https://login.microsoft.com",
	"https://login.microsoftonline.com",
	"https://aka.ms",
]);

/** One active OAuth sign-in per profile. Secrets and the loopback listener are never serialized. */
export class WorkDeviceLogins {
	private readonly sessions = new Map<string, Session>();
	private readonly completed = new Map<string, { profileId: string; account: string; until: number }>();

	constructor(
		private readonly http: WorkHttpClient,
		private readonly now: () => number,
		private readonly shutdown: AbortSignal,
		private readonly listen = listenWorkOAuthCallback,
	) {}

	private begin(profile: WorkProfileSettings, expected: number): Session {
		if (profile.updatedAt !== expected) throw conflict();
		if (!hasOutlookConnection(profile.connections.outlook))
			throw new WorkError("BAD_REQUEST", "Save valid Outlook tenant and application IDs first.");
		if (this.shutdown.aborted) throw new WorkError("PRECONDITION_FAILED", "Quarterdeck is shutting down.");
		if (this.sessions.get(profile.id)?.committing)
			throw new WorkError("CONFLICT", "Outlook sign-in is finishing. Wait for the result before starting again.");
		this.forget(profile.id);
		const session = {
			id: randomUUID(),
			controller: new AbortController(),
			profileUpdatedAt: expected,
			connection: profile.connections.outlook,
			flow: null,
			expiresAt: this.now() + BROWSER_LOGIN_MS,
			polling: false,
		};
		this.sessions.set(profile.id, session);
		return session;
	}

	async start(
		profile: WorkProfileSettings,
		expected: number,
	): Promise<z.infer<typeof workDeviceLoginStartResponseSchema>> {
		const session = this.begin(profile, expected);
		try {
			const result = await startOutlookDeviceLogin(this.http, session.connection, this.signal(session));
			if (!this.current(session)) throw conflict();
			if (!result.ok)
				throw new WorkError(
					"PRECONDITION_FAILED",
					result.failure.kind === "unreachable"
						? "Couldn't reach Microsoft. Check your network connection."
						: result.failure.message.slice(0, 1000),
				);
			const verificationUri = safeIntegrationNavigationUrl(result.verificationUri, false);
			const expiresAt = Math.min(result.expiresAt, this.now() + MAX_LOGIN_MS);
			if (!verificationUri || expiresAt <= this.now())
				throw new WorkError("PRECONDITION_FAILED", "Microsoft did not return a usable sign-in code.");
			if (!microsoftVerificationOrigins.has(new URL(verificationUri).origin))
				throw new WorkError("PRECONDITION_FAILED", "Microsoft did not return a valid sign-in page.");
			session.flow = {
				kind: "device",
				code: result.deviceCode,
				interval: result.intervalSeconds * 1000,
				nextPollAt: this.now() + result.intervalSeconds * 1000,
			};
			this.expireAt(profile.id, session, expiresAt);
			return {
				loginId: session.id,
				userCode: result.userCode,
				verificationUri,
				expiresAt,
				intervalSeconds: result.intervalSeconds,
				message: result.message,
			};
		} catch (error) {
			this.forget(profile.id, session.id);
			throw error;
		}
	}

	async startBrowser(
		profile: WorkProfileSettings,
		expected: number,
	): Promise<z.infer<typeof workBrowserLoginStartResponseSchema>> {
		const session = this.begin(profile, expected);
		try {
			const state = randomBytes(32).toString("base64url");
			const { codeVerifier, codeChallenge } = createPkcePair();
			const listener = await this.listen(
				state,
				(callback) => {
					if (session.flow?.kind === "browser" && this.current(session)) session.flow.callback = callback;
				},
				AbortSignal.any([session.controller.signal, this.shutdown]),
			);
			const flow = { kind: "browser" as const, ...listener, codeVerifier, callback: null };
			session.flow = flow;
			if (!this.current(session)) {
				flow.close();
				throw conflict();
			}
			const authorizeUrl = buildAuthorizeUrl({
				...session.connection,
				redirectUri: flow.redirectUri,
				state,
				codeChallenge,
			});
			this.expireAt(profile.id, session, session.expiresAt);
			return {
				loginId: session.id,
				authorizeUrl,
				expiresAt: session.expiresAt,
				message: "Complete sign-in in your browser.",
			};
		} catch (error) {
			this.forget(profile.id, session.id);
			if (error instanceof WorkError) throw error;
			throw new WorkError(
				"PRECONDITION_FAILED",
				"Could not start the local Outlook sign-in listener. Try again or use device sign-in.",
			);
		}
	}

	async poll(
		profile: WorkProfileSettings,
		id: string,
		complete: (proof: VerifiedOutlookSignIn, stillCurrent: () => boolean) => Promise<void>,
	): Promise<PollReply> {
		const success = this.receipt(profile.id, id);
		if (success) return { status: "succeeded", account: success.account, message: null };
		const session = this.sessions.get(profile.id);
		if (!session || session.id !== id) return expired;
		if (session.committing) return session.committing;
		const valid = () => this.current(session);
		if (!valid()) {
			this.forget(profile.id, id);
			return expired;
		}
		if (session.profileUpdatedAt !== profile.updatedAt) {
			this.forget(profile.id, id);
			throw conflict();
		}
		const flow = session.flow;
		if (!flow || session.polling || (flow.kind === "device" ? this.now() < flow.nextPollAt : !flow.callback))
			return pending;
		session.polling = true;
		let keepPolling = false;
		try {
			const result =
				flow.kind === "device"
					? await pollOutlookDeviceLogin(this.http, session.connection, flow.code, this.signal(session))
					: await this.exchangeBrowser(session, flow);
			if (!valid()) return expired;
			if (result.status === "pending" && flow.kind === "device") {
				if (result.slowDown) flow.interval += 5000;
				flow.nextPollAt = this.now() + Math.max(flow.interval, result.retryAfterMs ?? 0);
				keepPolling = true;
				return pending;
			}
			if (result.status === "pending") return pending;
			if (result.status !== "succeeded")
				return { status: result.status, account: null, message: result.message.slice(0, 1000) };
			// Claim completion synchronously. A later explicit cancel waits for this result rather than racing the native write.
			session.committing = (async (): Promise<PollReply> => {
				await complete(result, valid);
				this.completed.set(id, {
					profileId: profile.id,
					account: result.account,
					until: this.now() + BROWSER_LOGIN_MS,
				});
				while (this.completed.size > 128) {
					const oldest = this.completed.keys().next();
					if (oldest.done) break;
					this.completed.delete(oldest.value);
				}
				return { status: "succeeded", account: result.account, message: null };
			})();
			return await session.committing;
		} finally {
			if (!keepPolling || !valid()) this.forget(profile.id, id);
			session.polling = false;
		}
	}

	private async exchangeBrowser(session: Session, flow: Extract<LoginFlow, { kind: "browser" }>) {
		const callback = flow.callback;
		flow.callback = null;
		if (callback?.kind === "code")
			return exchangeAuthorizationCode({
				...session.connection,
				redirectUri: flow.redirectUri,
				code: callback.code,
				codeVerifier: flow.codeVerifier,
				http: this.http,
				signal: this.signal(session),
			});
		if (callback?.kind === "denied") return { status: "denied", message: "Outlook sign-in was declined." } as const;
		return { status: "failed", message: "Microsoft did not return a sign-in code." } as const;
	}

	private receipt(profileId: string, id: string) {
		const result = this.completed.get(id);
		if (!result || result.profileId !== profileId) return null;
		if (result.until <= this.now()) {
			this.completed.delete(id);
			return null;
		}
		return result;
	}

	async cancel(
		profileId: string,
		id: string,
	): Promise<{ status: "cancelled"; account: null } | { status: "completed"; account: string }> {
		const receipt = this.receipt(profileId, id);
		if (receipt) return { status: "completed", account: receipt.account };
		const session = this.sessions.get(profileId);
		if (session?.id === id && session.committing) {
			const reply = await session.committing.catch(() => null);
			if (reply?.status === "succeeded" && reply.account !== null)
				return { status: "completed", account: reply.account };
		}
		this.forget(profileId, id);
		return { status: "cancelled", account: null };
	}

	/** Profile mutations invalidate immediately, even when a completion is queued behind that mutation. */
	forget(profileId: string, id?: string) {
		if (id === undefined) {
			for (const [key, value] of this.completed) if (value.profileId === profileId) this.completed.delete(key);
		}
		const session = this.sessions.get(profileId);
		if (!session || (id !== undefined && session.id !== id)) return;
		this.sessions.delete(profileId);
		if (session.timer) clearTimeout(session.timer);
		session.controller.abort();
		if (session.flow?.kind === "browser") session.flow.close();
		session.flow = null;
	}

	close() {
		for (const id of this.sessions.keys()) this.forget(id);
		this.completed.clear();
	}

	private expireAt(profileId: string, session: Session, at: number) {
		session.expiresAt = at;
		session.timer = setTimeout(() => this.forget(profileId, session.id), Math.max(0, at - this.now()));
		session.timer.unref();
	}

	private current(session: Session) {
		return !this.shutdown.aborted && !session.controller.signal.aborted && this.now() < session.expiresAt;
	}

	private signal(session: Session) {
		return AbortSignal.any([session.controller.signal, this.shutdown, AbortSignal.timeout(MINUTE)]);
	}
}
