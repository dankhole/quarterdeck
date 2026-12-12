import type { WorkSourceContext } from "../../types.js";
import { hasOutlookConnection, refreshOutlookAccessToken } from "./device-login.js";
import {
	createOutlookGraph,
	type OutlookGraph,
	type OutlookResult,
	outlookAuthRequired,
	outlookError,
	outlookIdentity,
	outlookVersion,
} from "./graph.js";

const MAX_CACHED_PROFILES = 64;
const EXPIRY_MARGIN_MS = 30_000;
type CachedToken = { token: string; expiresAt: number; credentialHash: string };
const cachedTokens = new Map<string, CachedToken>();

type ConnectionContext = Pick<WorkSourceContext, "profile" | "credentials" | "http" | "signal" | "now">;
export type OutlookConnection = { graph: OutlookGraph; id: string; account: string; addresses: Set<string> };
type Session = OutlookConnection & { entry: CachedToken };

function rememberToken(key: string, entry: CachedToken) {
	cachedTokens.delete(key);
	cachedTokens.set(key, entry);
	if (cachedTokens.size > MAX_CACHED_PROFILES) {
		const oldest = cachedTokens.keys().next().value;
		if (oldest !== undefined) cachedTokens.delete(oldest);
	}
}

export async function connectOutlook(context: ConnectionContext): Promise<OutlookResult<OutlookConnection>> {
	const { profile, signal, credentials, http, now } = context;
	const configured = profile.connections.outlook;
	if (!hasOutlookConnection(configured)) return outlookError("Set the Outlook tenant and client IDs first.");
	const connection = configured;
	const account = connection.account.trim().toLowerCase();
	let expectedId = connection.verifiedAccountId;
	const key = JSON.stringify([
		profile.id,
		connection.tenantId.toLowerCase(),
		connection.clientId.toLowerCase(),
		expectedId ?? account,
	]);
	function evict(entry: CachedToken) {
		if (cachedTokens.get(key) === entry) cachedTokens.delete(key);
	}

	async function openSession(useCache: boolean): Promise<OutlookResult<Session>> {
		if (signal.aborted) return outlookError("The Outlook request was cancelled.");
		const credential = await credentials.read("outlook", { signal });
		if (credential.status === "missing") {
			cachedTokens.delete(key);
			return outlookAuthRequired("Sign in to Outlook in Work settings.");
		}
		if (credential.status === "unavailable") return outlookError("The system credential store could not be read.");
		const hash = outlookVersion(credential.secret);
		let entry = useCache ? cachedTokens.get(key) : undefined;
		let rotatedToken: string | null = null;
		if (!entry || entry.credentialHash !== hash || entry.expiresAt <= now() + EXPIRY_MARGIN_MS) {
			const refreshed = await refreshOutlookAccessToken(http, connection, credential.secret, signal, now);
			if (!refreshed.ok) return refreshed;
			entry = { token: refreshed.accessToken, expiresAt: refreshed.expiresAt, credentialHash: hash };
			rotatedToken = refreshed.refreshToken;
		}
		const graph = createOutlookGraph(http, entry.token, signal, now);
		const identity = await outlookIdentity(graph);
		if (!identity.ok) {
			if (identity.httpStatus === 401) evict(entry);
			return identity;
		}
		if (signal.aborted) return outlookError("The Outlook request was cancelled.");
		if (expectedId ? identity.data.id !== expectedId : account && !identity.data.addresses.has(account)) {
			evict(entry);
			return outlookAuthRequired(
				"The saved Outlook sign-in belongs to a different account. Sign in again in Work settings.",
			);
		}
		if (rotatedToken && rotatedToken !== credential.secret && credentials.rotate) {
			const rotated = await credentials.rotate("outlook", rotatedToken, { signal });
			if (rotated.ok) entry.credentialHash = outlookVersion(rotatedToken);
		}
		if (signal.aborted) return outlookError("The Outlook request was cancelled.");
		expectedId = identity.data.id;
		rememberToken(key, entry);
		return { ok: true, data: { graph, entry, ...identity.data } };
	}

	let initial = await openSession(true);
	if (!initial.ok && initial.httpStatus === 401) initial = await openSession(false);
	if (!initial.ok) return initial;
	let session = initial.data;
	const graph: OutlookGraph = {
		async get(url, prefer) {
			const first = await session.graph.get(url, prefer);
			if (first.ok || first.httpStatus !== 401) return first;
			evict(session.entry);
			const refreshed = await openSession(false);
			if (!refreshed.ok) return refreshed;
			session = refreshed.data;
			const retried = await session.graph.get(url, prefer);
			if (!retried.ok && retried.httpStatus === 401) evict(session.entry);
			return retried;
		},
	};
	return { ok: true, data: { graph, id: session.id, account: session.account, addresses: session.addresses } };
}
