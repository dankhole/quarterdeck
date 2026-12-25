import type { MobileRequest } from "./mobile-protocol.js";
import { deriveRelayChallengeKey, deriveRelaySessionKey, openRelay, sealRelay } from "./relay-crypto.js";
import { isRelayDirtyHint } from "./relay-dirty-hint.js";
import { createPhoneGrantStore } from "./relay-grant-store.js";

const maxFrame = 256 * 1024;
// Match the desktop's bounded inbound cap (6 KiB mobile JSON + envelope + JWE).
const maxRequestFrame = 12 * 1024;
const exchangeDeadlineMs = 15_000;
const keyPattern = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const invitePattern = /^room=([0-9a-f]{32})&key=([A-Za-z0-9_-]{43})$/;
const noncePattern = /^[A-Za-z0-9_-]{22}$/;
const ended = () => new Error("Pairing ended");
/** Only an authenticated denial or a missing/expired local grant ends pairing. */
export class PhonePairingEndedError extends Error {
	readonly code = "PHONE_PAIRING_ENDED";
	constructor() {
		super("Phone pairing is no longer available");
	}
}
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

type Path = "/pair" | "/tasks" | "/action" | (string & {});
interface Reply {
	status: number;
	ok: boolean;
	json(): Promise<unknown>;
}
interface Session {
	socket: WebSocket;
	room: string;
	key: string;
	response?: (value: unknown) => void;
	inbound: Promise<void>;
}

export interface PhoneTransportOptions {
	onClose?: () => void;
	/** A content-free encrypted invalidation cue; callers reconcile with an ordinary read. */
	onDirty?: () => void;
	/** A transparent authenticated socket resume completed; callers must restore push subscription. */
	onResumed?: () => void;
}

/** No offline action queue. A lost acknowledgement always rejects; only a later read reconnects. */
export function createPhoneTransport(
	origin: string,
	options?: PhoneTransportOptions,
): ReturnType<typeof createTransport>;
/** @deprecated Pass callbacks in PhoneTransportOptions. */
export function createPhoneTransport(origin: string, onClose?: () => void): ReturnType<typeof createTransport>;
export function createPhoneTransport(
	origin: string,
	options: PhoneTransportOptions | (() => void) = {},
): ReturnType<typeof createTransport> {
	return createTransport(origin, typeof options === "function" ? { onClose: options } : options);
}

function createTransport(origin: string, { onClose = () => {}, onDirty, onResumed }: PhoneTransportOptions) {
	const store = createPhoneGrantStore();
	let session: Session | undefined;
	let pending: (() => void) | undefined;
	let dirtySequence = 0;
	let busy = false;
	function disconnect(notify = true) {
		const prior = session;
		session = undefined;
		if (prior) {
			prior.key = "";
			prior.socket.onmessage = prior.socket.onopen = prior.socket.onclose = null;
			// ws emits an error if a connecting socket is closed; consume that expected
			// cancellation rather than leaving an unhandled event during reconnect.
			prior.socket.onerror = () => {};
			prior.socket.close();
		}
		pending?.();
		pending = undefined;
		if (prior && notify) onClose();
	}
	function connect(room: string): Session {
		const url = new URL(`/v1/phone/${room}`, origin);
		url.protocol = "wss:";
		const socket = new WebSocket(url.href);
		socket.binaryType = "arraybuffer";
		const live: Session = { socket, room, key: "", inbound: Promise.resolve() };
		session = live;
		socket.onerror = socket.onclose = () => {
			if (session === live) disconnect();
		};
		return live;
	}
	/** Handshake frames use a temporary key; normal encrypted traffic uses the persistent dispatcher. */
	function receiveRaw(live: Session, signal: AbortSignal, send: () => void): Promise<Uint8Array> {
		return new Promise((resolve, reject) => {
			if (session !== live || signal.aborted) {
				reject(ended());
				return;
			}
			let settled = false;
			const stop = () => {
				if (settled) return;
				settled = true;
				live.socket.onmessage = null;
				live.socket.onopen = null;
				signal.removeEventListener("abort", abort);
				if (pending === stop) pending = undefined;
				reject(ended());
			};
			const abort = () => {
				stop();
				disconnect();
			};
			pending = stop;
			signal.addEventListener("abort", abort, { once: true });
			live.socket.onmessage = ({ data }) => {
				if (!(data instanceof ArrayBuffer) || data.byteLength > maxFrame) {
					disconnect();
					return;
				}
				if (settled) return;
				settled = true;
				live.socket.onmessage = null;
				live.socket.onopen = null;
				signal.removeEventListener("abort", abort);
				if (pending === stop) pending = undefined;
				resolve(new Uint8Array(data));
			};
			if (live.socket.readyState === WebSocket.OPEN) send();
			else
				live.socket.onopen = () => {
					live.socket.onopen = null;
					send();
				};
		});
	}
	function startDispatcher(live: Session) {
		live.socket.onmessage = ({ data }) => {
			if (!(data instanceof ArrayBuffer) || data.byteLength > maxFrame) {
				if (session === live) disconnect();
				return;
			}
			const bytes = new Uint8Array(data);
			// JWE opening is asynchronous. Preserve receive order before checking the sequence
			// counter or resolving an exchange, so a replay cannot overtake its predecessor.
			live.inbound = live.inbound
				.then(async () => {
					if (session !== live || !live.key) return;
					let value: unknown;
					try {
						value = await openRelay(live.key, live.room, "response", bytes);
					} catch {
						if (session === live) disconnect();
						return;
					}
					if (session !== live) return;
					if (isRelayDirtyHint(value)) {
						if (value.seq <= dirtySequence) {
							disconnect();
							return;
						}
						dirtySequence = value.seq;
						try {
							onDirty?.();
						} catch {
							// UI notification cannot affect authenticated transport state.
						}
						return;
					}
					const response = live.response;
					if (!response) {
						disconnect();
						return;
					}
					response(value);
				})
				.catch(() => {
					if (session === live) disconnect();
				});
		};
	}
	function receiveResponse(live: Session, signal: AbortSignal, send: () => void): Promise<unknown> {
		return new Promise((resolve, reject) => {
			if (session !== live || signal.aborted || !live.key || live.response) {
				reject(ended());
				return;
			}
			let settled = false;
			const stop = () => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", abort);
				if (live.response === deliver) live.response = undefined;
				if (pending === stop) pending = undefined;
				reject(ended());
			};
			const abort = () => {
				stop();
				disconnect();
			};
			const deliver = (value: unknown) => {
				if (settled) return;
				settled = true;
				signal.removeEventListener("abort", abort);
				if (live.response === deliver) live.response = undefined;
				if (pending === stop) pending = undefined;
				resolve(value);
			};
			live.response = deliver;
			pending = stop;
			signal.addEventListener("abort", abort, { once: true });
			const sendOrClose = () => {
				if (session !== live || settled) return;
				try {
					send();
				} catch {
					stop();
					disconnect();
				}
			};
			if (live.socket.readyState === WebSocket.OPEN) sendOrClose();
			else
				live.socket.onopen = () => {
					live.socket.onopen = null;
					sendOrClose();
				};
		});
	}
	async function exchange(live: Session, path: Path, payload: unknown, signal: AbortSignal): Promise<Reply> {
		const id = crypto.randomUUID();
		const key = live.key;
		const frame = await sealRelay(key, live.room, "request", {
			id,
			at: Date.now(),
			path,
			...(payload === undefined ? {} : { payload }),
		});
		if (frame.byteLength > maxRequestFrame || session !== live || signal.aborted) throw ended();
		const value = await receiveResponse(live, signal, () => live.socket.send(new Uint8Array(frame)));
		if (
			signal.aborted ||
			session !== live ||
			!record(value) ||
			value.id !== id ||
			typeof value.status !== "number" ||
			!Number.isInteger(value.status) ||
			value.status < 200 ||
			value.status > 599 ||
			!("body" in value)
		)
			throw ended();
		const { status, body } = value;
		if (status === 401 || status === 403) {
			await store.clear();
			disconnect(false);
			throw new PhonePairingEndedError();
		}
		return { status, ok: status < 300, json: async () => body };
	}
	async function resume(signal: AbortSignal): Promise<Session> {
		const grant = await store.read();
		if (!grant) throw new PhonePairingEndedError();
		if (signal.aborted) throw ended();
		const live = connect(grant.room);
		// 16 bytes encoded with base64url; a fresh nonce is required on every socket.
		const random = new Uint8Array(16);
		crypto.getRandomValues(random);
		const phoneNonce = btoa(String.fromCharCode(...random))
			.replaceAll("+", "-")
			.replaceAll("/", "_")
			.replaceAll("=", "");
		if (!noncePattern.test(phoneNonce)) throw ended();
		const bytes = await receiveRaw(live, signal, () =>
			live.socket.send(new TextEncoder().encode(JSON.stringify({ type: "resume", nonce: phoneNonce }))),
		);
		const challenge = await openRelay(
			await deriveRelayChallengeKey(grant.key, grant.room),
			grant.room,
			"response",
			bytes,
		);
		if (
			!record(challenge) ||
			challenge.type !== "challenge" ||
			challenge.phoneNonce !== phoneNonce ||
			typeof challenge.desktopNonce !== "string" ||
			!noncePattern.test(challenge.desktopNonce)
		)
			throw ended();
		live.key = await deriveRelaySessionKey(grant.key, grant.room, phoneNonce, challenge.desktopNonce);
		startDispatcher(live);
		const reply = await exchange(live, "/resume", undefined, signal);
		const body = await reply.json();
		if (
			!reply.ok ||
			!record(body) ||
			body.ok !== true ||
			typeof body.expires !== "number" ||
			body.expires > grant.expires + 60_000 ||
			body.expires <= Date.now()
		)
			throw ended();
		return live;
	}
	function notifyResumed() {
		try {
			onResumed?.();
		} catch {
			// UI notification cannot affect authenticated transport state.
		}
	}
	async function request(path: Path, payload?: unknown, callerSignal?: AbortSignal): Promise<Reply> {
		if (busy) throw ended();
		busy = true;
		let resumed: Session | undefined;
		// A caller's cancellation must not replace the transport deadline. Bound the
		// entire exchange (including read-only resume retries) without replaying actions.
		const signal = callerSignal
			? AbortSignal.any([callerSignal, AbortSignal.timeout(exchangeDeadlineMs)])
			: AbortSignal.timeout(exchangeDeadlineMs);
		try {
			if (path === "/pair") {
				disconnect(false);
				await store.clear();
				const invite = record(payload) && typeof payload.token === "string" && invitePattern.exec(payload.token);
				if (!invite || !keyPattern.test(invite[2])) throw ended();
				const live = connect(invite[1]);
				live.key = invite[2];
				startDispatcher(live);
				const pair = await exchange(live, "/pair", undefined, signal);
				const body = await pair.json();
				if (
					!pair.ok ||
					!record(body) ||
					body.ok !== true ||
					typeof body.key !== "string" ||
					!keyPattern.test(body.key) ||
					body.key === invite[2] ||
					typeof body.expires !== "number" ||
					body.expires <= Date.now() ||
					body.expires > Date.now() + 24 * 3600_000 + 60_000
				)
					throw ended();
				await store.save(invite[1], body.key, body.expires);
				dirtySequence = 0;
				live.key = body.key;
				startDispatcher(live);
				return { status: 200, ok: true, json: async () => ({ ok: true }) };
			}
			if (!new Set(["/tasks", "/action", "/mobile"]).has(path)) throw ended();
			if (!session) {
				// Only explicit read intent may establish a connection; never queue or resend mutation intent.
				const read =
					path === "/tasks" ||
					(path === "/mobile" &&
						["projects", "snapshot", "conversation", "output", "operation"].includes(
							(payload as MobileRequest | undefined)?.kind ?? "",
						));
				if (!read) throw ended();
				for (let attempt = 0; !session; attempt++) {
					try {
						resumed = await resume(signal);
					} catch (error) {
						disconnect(false);
						if (error instanceof PhonePairingEndedError) throw error;
						if (signal.aborted || attempt >= 8) throw ended();
						await new Promise<void>((resolve, reject) => {
							const abort = () => {
								clearTimeout(timer);
								reject(ended());
							};
							const timer = setTimeout(
								() => {
									signal.removeEventListener("abort", abort);
									resolve();
								},
								Math.min(1000, 100 * 2 ** attempt),
							);
							signal.addEventListener("abort", abort, { once: true });
						});
					}
				}
			}
			if (!session) throw ended();
			return await exchange(session, path, payload, signal);
		} catch (error) {
			disconnect(!(error instanceof PhonePairingEndedError));
			throw error;
		} finally {
			busy = false;
			// A callback may schedule a read itself. Run after the caller observed this
			// exchange, and only while its resumed socket remains current.
			if (resumed)
				setTimeout(() => {
					if (session === resumed) notifyResumed();
				}, 0);
		}
	}
	return {
		request,
		close: () => disconnect(false),
		forget: async () => {
			disconnect(false);
			dirtySequence = 0;
			await store.clear();
		},
	};
}
