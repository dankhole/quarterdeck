import { randomBytes, randomUUID } from "node:crypto";
import { type ClientOptions, WebSocket } from "ws";
import { z } from "zod";
import type { CompanionGateway } from "./gateway.js";
import { actionResponse, commandSchema, MinuteBudget, snapshotResponse } from "./gateway-http.js";
import { openRelay, sealRelay } from "./relay-crypto.js";
import { RelayProjectionTooLarge } from "./relay-projection-budget.js";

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
	path: z.enum(["/pair", "/tasks", "/action"]),
	payload: z.unknown().optional(),
});
const freshKey = () => randomBytes(32).toString("base64url");
const maxClockSkew = 60_000;
const maxRequest = 8192;
const maxResponse = 256 * 1024;
const maxRemembered = 1024;
const inviteLifetime = 120_000;
const sessionLifetime = 24 * 3600_000;
const connect = (url: string, options: ClientOptions) => new WebSocket(url, options);
interface Room {
	id: string;
	projectId: string;
	socket: WebSocket;
	key: string;
	phase: "invite" | "confirm" | "paired";
	expires: number;
	timer: NodeJS.Timeout;
	seen: Map<string, number>;
	lastAdmission: number;
	budget: MinuteBudget;
	inFlight: number;
}

export class RelayGateway {
	private generation = randomUUID();
	private projectId: string | null = null;
	private room: Room | null = null;
	constructor(
		private readonly adapter: ConstructorParameters<typeof CompanionGateway>[0],
		private readonly config = operatorRelayConfig(),
		private readonly dial = connect,
	) {}
	get available() {
		return this.config !== null;
	}
	status() {
		if (this.room && Date.now() >= this.room.expires) this.invalidate();
		return {
			generation: this.generation,
			enabled: this.projectId !== null,
			projectId: this.projectId,
			origin: this.projectId ? (this.config?.phone ?? null) : null,
			port: null,
			paired: this.room?.phase === "paired",
		};
	}
	private guard(input: { generation: string }) {
		if (this.status().generation !== input.generation)
			throw new Error("Companion settings changed. Refresh and try again.");
	}
	enable(input: { projectId: string; generation: string }) {
		this.guard(input);
		if (!this.config) throw new Error("Relay origins are not configured.");
		this.invalidate();
		this.projectId = input.projectId;
	}
	revoke(input: { generation: string }) {
		this.guard(input);
		this.invalidate();
	}
	disable(input: { generation: string }) {
		this.guard(input);
		this.shutdown();
	}
	shutdown() {
		this.invalidate();
		this.projectId = null;
	}
	private invalidate() {
		const prior = this.room;
		this.room = null;
		this.generation = randomUUID();
		if (prior) {
			clearTimeout(prior.timer);
			prior.socket.terminate();
		}
	}
	private expiry(socket: WebSocket, lifetime: number) {
		return setTimeout(() => {
			if (this.room?.socket === socket) this.invalidate();
		}, lifetime).unref();
	}
	async pair(input: { generation: string }) {
		this.guard(input);
		if (!this.projectId || !this.config) throw new Error("Companion disabled.");
		this.invalidate();
		const id = randomBytes(16).toString("hex");
		const key = freshKey();
		const url = new URL(`/v1/desktop/${id}`, this.config.relay);
		url.protocol = "wss:";
		const socket = this.dial(url.href, {
			autoPong: false,
			followRedirects: false,
			perMessageDeflate: false,
			handshakeTimeout: 8000,
			maxPayload: maxRequest,
		});
		const room: Room = {
			id,
			projectId: this.projectId,
			socket,
			key,
			phase: "invite",
			expires: Date.now() + inviteLifetime,
			timer: this.expiry(socket, inviteLifetime),
			seen: new Map(),
			lastAdmission: 0,
			budget: new MinuteBudget(240),
			inFlight: 0,
		};
		this.room = room;
		const invalidate = () => {
			if (this.room === room) this.invalidate();
		};
		const controlBudget = new MinuteBudget(32);
		const allowControl = () => this.room === room && socket.readyState === WebSocket.OPEN && controlBudget.take();
		socket.on("pong", () => {
			if (!allowControl()) invalidate();
		});
		socket.on("ping", (bytes: Buffer) => {
			// Client control frames carry a 2-byte header and a 4-byte mask in addition to payload.
			if (!allowControl() || socket.bufferedAmount + 6 + bytes.byteLength > maxResponse) {
				invalidate();
				return;
			}
			socket.pong(bytes, true, (error) => {
				if (error) invalidate();
			});
		});
		socket.on("error", invalidate);
		socket.on("close", invalidate);
		socket.on("message", (bytes, binary) => {
			if (
				!binary ||
				!Buffer.isBuffer(bytes) ||
				bytes.length > maxRequest ||
				!room.budget.take() ||
				room.inFlight >= 4
			) {
				invalidate();
				return;
			}
			room.inFlight++;
			void this.handle(room, bytes)
				.catch(invalidate)
				.finally(() => {
					room.inFlight--;
				});
		});
		await new Promise<void>((resolve, reject) => {
			const failed = () => reject(new Error("Relay connection unavailable."));
			socket.once("close", failed);
			socket.once("error", failed);
			socket.once("open", () => {
				socket.off("close", failed);
				socket.off("error", failed);
				resolve();
			});
		});
		if (this.room !== room) throw new Error("Relay connection unavailable.");
		return { url: `${this.config.phone}/#room=${id}&key=${key}`, generation: this.generation };
	}
	private async handle(room: Room, bytes: Uint8Array) {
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
			this.room === room && room.socket.readyState === WebSocket.OPEN && Date.now() < room.expires;
		const admitted = () => current() && room.key === key && Math.abs(Date.now() - at) <= maxClockSkew;
		if (!admitted()) return;
		// Do not reopen a pruned replay window after the desktop clock moves backwards.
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
		if (path === "/pair" && room.phase === "invite" && payload === undefined) {
			room.key = freshKey();
			room.phase = "confirm";
			body = { ok: true, key: room.key };
		} else if (room.phase === "invite" || path === "/pair" || (room.phase === "confirm" && path !== "/tasks")) {
			status = 403;
		} else if (path === "/tasks" && payload === undefined) {
			if (room.phase === "confirm") {
				room.phase = "paired";
				room.expires = now + sessionLifetime;
				clearTimeout(room.timer);
				room.timer = this.expiry(room.socket, sessionLifetime);
				this.generation = randomUUID();
			}
			try {
				body = snapshotResponse.parse(await this.adapter.snapshot(room.projectId));
			} catch (error) {
				status = error instanceof RelayProjectionTooLarge ? 413 : 409;
			}
		} else if (path === "/action") {
			const cmd = commandSchema.safeParse(payload);
			if (!cmd.success) status = 400;
			else
				try {
					body = actionResponse.parse(
						await this.adapter.action(room.projectId, cmd.data, () => {
							if (!admitted()) throw new Error("Request expired.");
						}),
					);
				} catch (error) {
					status = error instanceof RelayProjectionTooLarge ? 413 : 409;
				}
		} else status = 400;
		if (!current()) return;
		let encoded: Uint8Array;
		try {
			encoded = await sealRelay(key, room.id, "response", {
				id,
				status,
				body: body ?? { error: status === 413 ? "Response too large" : "Request rejected" },
			});
		} catch (error) {
			if (!(error instanceof RangeError)) throw error;
			encoded = await sealRelay(key, room.id, "response", {
				id,
				status: 413,
				body: { error: "Response too large" },
			});
		}
		if (!current()) return;
		if (room.socket.bufferedAmount + encoded.byteLength > maxResponse) throw new Error("Relay transport limit.");
		await new Promise<void>((resolve, reject) =>
			room.socket.send(encoded, (error) => (error ? reject(error) : resolve())),
		);
	}
}
