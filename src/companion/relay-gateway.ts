import { randomBytes, randomUUID } from "node:crypto";
import { type ClientOptions, WebSocket } from "ws";
import { z } from "zod";
import {
	type MobileRequest,
	type MobileResponse,
	mobileRequestSchema,
	mobileResponseSchema,
} from "./mobile-protocol.js";
import { deriveRelayChallengeKey, deriveRelaySessionKey, openRelay, sealRelay } from "./relay-crypto.js";
import { isRelayDirtyHint, type RelayDirtyHint } from "./relay-dirty-hint.js";
import { RelayProjectionTooLarge } from "./relay-projection-budget.js";
import { RelayReadinessMonitor } from "./relay-readiness.js";

function httpsOrigin(input?: string) {
	if (!input || !URL.canParse(input)) return null;
	const url = new URL(input);
	return url.protocol === "https:" && (input === url.origin || input === `${url.origin}/`) ? url.origin : null;
}
export function operatorRelayConfig() {
	const relay = httpsOrigin(process.env.QUARTERDECK_RELAY_ORIGIN);
	const phone = httpsOrigin(process.env.QUARTERDECK_PHONE_ORIGIN);
	return relay && phone && relay !== phone ? { relay, phone } : null;
}

const requestSchema = z.strictObject({
	id: z.uuid(),
	at: z.number().int(),
	path: z.enum(["/pair", "/resume", "/mobile"]),
	payload: z.unknown().optional(),
});
const resumeSchema = z.strictObject({ type: z.literal("resume"), nonce: z.string().regex(/^[A-Za-z0-9_-]{22}$/) });
const freshKey = () => randomBytes(32).toString("base64url");
const freshNonce = () => randomBytes(16).toString("base64url");
const maxClockSkew = 60_000;
// A 6 KiB mobile JSON payload grows under the request envelope and base64url JWE.
// Keep the inbound frame bounded, but above the largest valid mobile request and
// well below the relay's 256 KiB WebSocket payload limit.
const maxRequest = 12 * 1024;
const maxResponse = 256 * 1024;
const maxRemembered = 1024;
const inviteLifetime = 120_000;
const sessionLifetime = 24 * 3600_000;
const dirtyInterval = 500;
const connect = (url: string, options: ClientOptions) => new WebSocket(url, options);
// One counter per room, never keyed on untrusted relay or phone input.
class MinuteBudget {
	private until = 0;
	private count = 0;
	constructor(private readonly max: number) {}
	take() {
		const now = Date.now();
		if (now >= this.until) {
			this.until = now + 60_000;
			this.count = 0;
		}
		if (this.count >= this.max) return false;
		this.count++;
		return true;
	}
}

interface Adapter {
	/** The grant ID is stable across socket reconnects. */
	request(request: MobileRequest, assertCurrent: () => void, grantId: string): Promise<MobileResponse>;
	/** Releases runtime-memory grant receipts when the relay room is no longer authorized. */
	onGrantInvalidated?: (grantId: string) => void;
}
interface Room {
	id: string;
	grantId: string;
	socket: WebSocket | null;
	grantKey: string;
	key: string;
	ready: boolean;
	phase: "invite" | "confirm" | "paired";
	expires: number;
	timer: NodeJS.Timeout;
	retry: NodeJS.Timeout | null;
	attempt: number;
	seen: Map<string, number>;
	lastAdmission: number;
	budget: MinuteBudget;
	inFlight: number;
	/** Serializes encrypted response-direction writes, including unsolicited hints. */
	sendTail: Promise<void>;
	hintSubscriber: WebSocket | null;
	hintTimer: NodeJS.Timeout | null;
	hintPending: boolean;
	hintSending: boolean;
	nextHintAt: number;
	hintSeq: number;
}

export class RelayGateway {
	private generation = randomUUID();
	private readonly readiness: RelayReadinessMonitor;
	private pairingRoomUnavailable = false;
	private room: Room | null = null;
	constructor(
		private readonly adapter: Adapter,
		private readonly config = operatorRelayConfig(),
		private readonly dial = connect,
	) {
		this.readiness = new RelayReadinessMonitor(config, dial);
	}
	status() {
		if (this.room && Date.now() >= this.room.expires) this.invalidate();
		const paired = this.room?.phase === "paired";
		const roomOpen = this.room?.socket?.readyState === WebSocket.OPEN;
		// Once paired, the actual room is stronger evidence than a separate probe
		// that could be refused because the proxy has no spare connections.
		const readiness = paired ? (roomOpen ? "ready" : "unavailable") : this.readiness.state;
		return {
			generation: this.generation,
			enabled: readiness !== "off",
			origin: readiness !== "off" ? (this.config?.phone ?? null) : null,
			readiness,
			relayAvailable: readiness === "ready",
			paired,
			invitationPending: this.room !== null && !paired,
			pairingRoomUnavailable: this.pairingRoomUnavailable,
			awaitingPhoneResume: paired && roomOpen && !this.room?.ready,
		};
	}
	private guard(input: { generation: string }) {
		if (this.status().generation !== input.generation)
			throw new Error("Companion settings changed. Refresh and try again.");
	}
	enable(input: { generation: string }) {
		this.guard(input);
		this.invalidate();
		this.readiness.start();
	}
	revoke(input: { generation: string }) {
		this.guard(input);
		this.invalidate();
	}
	shutdown() {
		this.invalidate();
		this.readiness.stop();
	}
	private clearHints(room: Room) {
		if (room.hintTimer) clearTimeout(room.hintTimer);
		room.hintTimer = null;
		room.hintSubscriber = null;
		room.hintPending = false;
		room.hintSending = false;
		room.nextHintAt = 0;
	}
	private invalidate(pairingRoomUnavailable = false) {
		this.pairingRoomUnavailable = pairingRoomUnavailable;
		const prior = this.room;
		this.room = null;
		this.generation = randomUUID();
		if (prior) {
			this.clearHints(prior);
			clearTimeout(prior.timer);
			if (prior.retry) clearTimeout(prior.retry);
			prior.socket?.terminate();
			prior.key = prior.grantKey = "";
			this.adapter.onGrantInvalidated?.(prior.grantId);
		}
	}
	private expiry(room: Room, lifetime: number) {
		return setTimeout(() => {
			if (this.room === room) this.invalidate();
		}, lifetime).unref();
	}
	private reconnect(room: Room) {
		if (this.room !== room || room.phase !== "paired" || Date.now() >= room.expires || room.retry) return;
		room.retry = setTimeout(
			() => {
				room.retry = null;
				if (this.room !== room || Date.now() >= room.expires) return;
				try {
					void this.open(room).catch(() => this.reconnect(room));
				} catch {
					this.reconnect(room);
				}
			},
			Math.min(5000, 100 * 2 ** Math.min(room.attempt++, 6)),
		).unref();
	}
	private open(room: Room): Promise<void> {
		if (!this.config) throw new Error("Relay origins are not configured.");
		const url = new URL(`/v1/desktop/${room.id}`, this.config.relay);
		url.protocol = "wss:";
		const socket = this.dial(url.href, {
			autoPong: false,
			followRedirects: false,
			perMessageDeflate: false,
			handshakeTimeout: 8000,
			maxPayload: maxRequest,
		});
		room.socket = socket;
		this.clearHints(room);
		room.sendTail = Promise.resolve();
		// A grant survives loss of a relay room, but no previous connection's traffic key does.
		if (room.phase === "paired") {
			room.key = "";
			room.ready = false;
		}
		let opened = false;
		const gone = () => {
			if (this.room !== room || room.socket !== socket) return;
			room.socket = null;
			this.clearHints(room);
			if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
			if (room.phase === "paired") {
				room.key = "";
				room.ready = false;
				this.reconnect(room);
			} else this.invalidate(!opened);
		};
		const controlBudget = new MinuteBudget(32);
		const allowControl = () =>
			this.room === room && room.socket === socket && socket.readyState === WebSocket.OPEN && controlBudget.take();
		socket.on("pong", () => {
			if (!allowControl()) gone();
		});
		socket.on("ping", (bytes: Buffer) => {
			if (!allowControl() || socket.bufferedAmount + 6 + bytes.byteLength > maxResponse) {
				gone();
				socket.terminate();
				return;
			}
			socket.pong(bytes, true, (error) => {
				if (error) {
					gone();
					socket.terminate();
				}
			});
		});
		socket.on("error", gone);
		socket.on("close", gone);
		socket.on("message", (bytes, binary) => {
			if (
				!binary ||
				!Buffer.isBuffer(bytes) ||
				bytes.length > maxRequest ||
				!room.budget.take() ||
				room.inFlight >= 4
			) {
				gone();
				socket.terminate();
				return;
			}
			room.inFlight++;
			void this.handle(room, socket, bytes)
				.catch(() => {
					gone();
					socket.terminate();
				})
				.finally(() => {
					room.inFlight--;
				});
		});
		return new Promise<void>((resolve, reject) => {
			const failed = () => reject(new Error("Relay connection unavailable."));
			socket.once("close", failed);
			socket.once("error", failed);
			socket.once("open", () => {
				opened = true;
				socket.off("close", failed);
				socket.off("error", failed);
				room.attempt = 0;
				resolve();
			});
		});
	}
	async pair(input: { generation: string }) {
		this.guard(input);
		if (!this.config || !this.status().relayAvailable) throw new Error("Relay not ready for pairing.");
		if (this.room?.phase === "paired") throw new Error("Revoke phone access before pairing again.");
		this.invalidate();
		const id = randomBytes(16).toString("hex");
		const key = freshKey();
		const room: Room = {
			id,
			grantId: randomUUID(),
			socket: null,
			grantKey: "",
			key,
			ready: false,
			phase: "invite",
			expires: Date.now() + inviteLifetime,
			timer: undefined as unknown as NodeJS.Timeout,
			retry: null,
			attempt: 0,
			seen: new Map(),
			lastAdmission: 0,
			budget: new MinuteBudget(240),
			inFlight: 0,
			sendTail: Promise.resolve(),
			hintSubscriber: null,
			hintTimer: null,
			hintPending: false,
			hintSending: false,
			nextHintAt: 0,
			hintSeq: 0,
		};
		room.timer = this.expiry(room, inviteLifetime);
		this.room = room;
		try {
			await this.open(room);
		} catch (error) {
			if (this.room === room) this.invalidate(true);
			throw error;
		}
		if (this.room !== room) throw new Error("Relay connection unavailable.");
		return { url: `${this.config.phone}/#room=${id}&key=${key}`, generation: this.generation };
	}
	private send(room: Room, socket: WebSocket, key: string, body: unknown, optional = false): Promise<boolean> {
		const send = async () => {
			if (
				this.room !== room ||
				room.socket !== socket ||
				socket.readyState !== WebSocket.OPEN ||
				Date.now() >= room.expires ||
				(room.phase === "paired" && room.key !== "" && room.key !== key)
			)
				return false;
			const encoded = await sealRelay(key, room.id, "response", body);
			if (
				this.room !== room ||
				room.socket !== socket ||
				socket.readyState !== WebSocket.OPEN ||
				Date.now() >= room.expires ||
				(room.phase === "paired" && room.key !== "" && room.key !== key)
			)
				return false;
			if (socket.bufferedAmount + encoded.byteLength > maxResponse) {
				if (optional) return false;
				throw new Error("Relay transport limit.");
			}
			await new Promise<void>((resolve, reject) =>
				socket.send(encoded, (error) => (error ? reject(error) : resolve())),
			);
			return true;
		};
		const result = room.sendTail.then(send);
		room.sendTail = result.then(
			() => {},
			() => {},
		);
		return result;
	}
	/** A best-effort invalidation, never a task update or a command receipt. */
	notifyMobileChange() {
		const room = this.room;
		if (
			!room?.hintSubscriber ||
			room.hintSubscriber !== room.socket ||
			!room.ready ||
			!room.key ||
			room.phase !== "paired" ||
			Date.now() >= room.expires
		)
			return;
		room.hintPending = true;
		this.scheduleHint(room, room.hintSubscriber);
	}
	private scheduleHint(room: Room, socket: WebSocket) {
		if (
			!room.hintPending ||
			room.hintTimer ||
			room.hintSending ||
			this.room !== room ||
			room.hintSubscriber !== socket ||
			room.socket !== socket
		)
			return;
		room.hintTimer = setTimeout(
			() => {
				room.hintTimer = null;
				if (
					!room.hintPending ||
					this.room !== room ||
					room.hintSubscriber !== socket ||
					room.socket !== socket ||
					!room.ready ||
					!room.key ||
					Date.now() >= room.expires
				)
					return;
				room.hintPending = false;
				room.hintSending = true;
				room.nextHintAt = Date.now() + dirtyInterval;
				const key = room.key;
				const seq = room.hintSeq + 1;
				if (!Number.isSafeInteger(seq)) {
					this.clearHints(room);
					return;
				}
				const hint: RelayDirtyHint = { type: "dirty", seq };
				if (!isRelayDirtyHint(hint)) throw new Error("Invalid relay dirty hint");
				void this.send(room, socket, key, hint, true)
					.then(
						(sent) => {
							if (sent && this.room === room && room.hintSubscriber === socket) room.hintSeq = seq;
						},
						() => {
							// Optional hints never close a room or supersede an authenticated read.
						},
					)
					.finally(() => {
						if (this.room !== room || room.hintSubscriber !== socket) return;
						room.hintSending = false;
						this.scheduleHint(room, socket);
					});
			},
			Math.max(0, room.nextHintAt - Date.now()),
		).unref();
	}
	private async handle(room: Room, socket: WebSocket, bytes: Uint8Array) {
		if (this.room !== room || room.socket !== socket || Date.now() >= room.expires) return;
		if (room.phase === "paired" && !room.key) {
			let hello: unknown;
			try {
				hello = JSON.parse(Buffer.from(bytes).toString("utf8"));
			} catch {
				return;
			}
			const parsed = resumeSchema.safeParse(hello);
			if (!parsed.success) return;
			const desktopNonce = freshNonce();
			const key = await deriveRelaySessionKey(room.grantKey, room.id, parsed.data.nonce, desktopNonce);
			// The challenge is authenticated with the desktop-held grant key. Only a device
			// holding the nonextractable grant can derive the fresh session traffic key.
			await this.send(room, socket, await deriveRelayChallengeKey(room.grantKey, room.id), {
				type: "challenge",
				phoneNonce: parsed.data.nonce,
				desktopNonce,
			});
			if (this.room === room && room.socket === socket) room.key = key;
			return;
		}
		const key = room.key;
		let decrypted: unknown;
		try {
			decrypted = await openRelay(key, room.id, "request", bytes);
		} catch {
			return;
		}
		const parsed = requestSchema.safeParse(decrypted);
		if (!parsed.success) return;
		const { id, at, path, payload } = parsed.data;
		const now = Date.now();
		const current = () =>
			this.room === room &&
			room.socket === socket &&
			socket.readyState === WebSocket.OPEN &&
			Date.now() < room.expires &&
			room.key === key;
		const admitted = () => current() && Math.abs(Date.now() - at) <= maxClockSkew;
		const assertAdmission = () => {
			if (!admitted()) throw new Error("Companion request expired.");
		};
		if (!admitted()) return;
		if (now < room.lastAdmission) {
			this.invalidate();
			return;
		}
		room.lastAdmission = now;
		for (const [seen, until] of room.seen) if (until < now) room.seen.delete(seen);
		if (room.seen.has(id)) return;
		if (room.seen.size >= maxRemembered) {
			this.invalidate();
			return;
		}
		room.seen.set(id, at + maxClockSkew);
		let status = 200;
		let body: unknown;
		let optIn = false;
		const mobileRead = path === "/mobile" ? mobileRequestSchema.safeParse(payload) : null;
		if (path === "/pair" && room.phase === "invite" && payload === undefined) {
			room.grantKey = freshKey();
			room.key = room.grantKey;
			room.phase = "confirm";
			body = { ok: true, key: room.grantKey, grantId: room.grantId, expires: now + sessionLifetime };
		} else if (
			room.phase === "invite" ||
			path === "/pair" ||
			(room.phase === "confirm" && path !== "/mobile") ||
			(room.phase === "paired" && path !== "/resume" && !room.key)
		) {
			status = 403;
		} else if (path === "/resume") {
			if (room.phase !== "paired" || payload !== undefined || key === room.grantKey) status = 403;
			else {
				room.ready = true;
				body = { ok: true, grantId: room.grantId, expires: room.expires };
			}
		} else if (
			room.phase === "confirm" &&
			path === "/mobile" &&
			mobileRead?.success &&
			mobileRead.data.kind === "projects"
		) {
			this.confirm(room, now);
			try {
				const response = mobileResponseSchema.parse(
					await this.adapter.request(mobileRead.data, assertAdmission, room.grantId),
				);
				body = response;
				optIn = "push" in mobileRead.data && mobileRead.data.push === true && response.kind === "projects";
			} catch (error) {
				status = error instanceof RelayProjectionTooLarge ? 413 : 409;
			}
		} else if (room.phase === "confirm") {
			status = 403;
		} else if (!room.ready) {
			status = 403;
		} else if (path === "/mobile") {
			if (!mobileRead?.success) status = 400;
			else
				try {
					const response = mobileResponseSchema.parse(
						await this.adapter.request(mobileRead.data, assertAdmission, room.grantId),
					);
					body = response;
					optIn =
						mobileRead.data.kind === "projects" &&
						"push" in mobileRead.data &&
						mobileRead.data.push === true &&
						response.kind === "projects";
				} catch (error) {
					status = error instanceof RelayProjectionTooLarge ? 413 : 409;
				}
		} else status = 400;
		if (!current() && !(path === "/pair" && room.phase === "confirm" && this.room === room && room.socket === socket))
			return;
		try {
			const sent = await this.send(room, socket, key, {
				id,
				status,
				body: body ?? { error: status === 413 ? "Response too large" : "Request rejected" },
			});
			if (sent && optIn && status >= 200 && status < 300 && current() && room.ready && room.phase === "paired")
				room.hintSubscriber = socket;
		} catch (error) {
			if (!(error instanceof RangeError)) throw error;
			await this.send(room, socket, key, { id, status: 413, body: { error: "Response too large" } });
		}
	}
	private confirm(room: Room, now: number) {
		room.phase = "paired";
		room.ready = true;
		room.expires = now + sessionLifetime;
		clearTimeout(room.timer);
		room.timer = this.expiry(room, sessionLifetime);
		this.generation = randomUUID();
	}
}
