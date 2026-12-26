import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { z } from "zod";
import type { HookRuntimeContext } from "./hook-runtime-context";
import type { LiveSettingsControl, LiveSettingsResult } from "./live-settings";
import { openLiveSettingsPeer } from "./live-settings-wire";

export const PI_LIVE_SETTINGS_ENV = "QUARTERDECK_PI_LIVE_SETTINGS";
const token = z.string().min(1).max(256);
const acknowledgement = z.strictObject({
	id: z.uuid(),
	status: z.enum(["ready", "busy", "unsupported", "unknown", "rejected"]),
	current: z.strictObject({ agentId: z.literal("pi"), provider: token, model: token, thinking: token }).optional(),
});

function key(context: HookRuntimeContext): string {
	return JSON.stringify([context.projectId, context.taskId, context.sessionInstanceId]);
}

type Peer = ReturnType<typeof openLiveSettingsPeer>;

/** One private connection per managed launch. The listener retires on first
 * authentication. Neither an extension reload nor a new PTY inherits a command. */
class PiLaunch {
	private readonly listener = createServer((socket) => this.accept(socket));
	private readonly sockets = new Set<Socket>();
	private readonly token = randomBytes(32).toString("base64url");
	private readonly serverToken = randomBytes(32).toString("base64url");
	private peer?: Peer;
	private closed = false;
	private timer?: NodeJS.Timeout;
	private pending?: { id: string; finish: (result: LiveSettingsResult) => void };

	constructor(private readonly retire: () => void) {}

	async listen(): Promise<string | undefined> {
		return new Promise((resolve) => {
			this.listener.maxConnections = 8;
			this.listener.on("error", this.close);
			this.listener.once("close", () => resolve(undefined));
			this.listener.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
				const address = this.listener.address();
				if (this.closed || !address || typeof address === "string") {
					this.listener.close();
					resolve(undefined);
					return;
				}
				this.timer = setTimeout(this.close, 90_000).unref();
				resolve(JSON.stringify({ port: address.port, token: this.token, serverToken: this.serverToken }));
			});
			this.listener.unref();
		});
	}

	private accept(socket: Socket): void {
		if (this.closed || this.peer) {
			socket.destroy();
			return;
		}
		this.sockets.add(socket);
		socket.unref();
		socket.setTimeout(3000, () => socket.destroy());
		const peer = openLiveSettingsPeer(socket, (message) => {
			if (!this.peer) {
				if (this.closed || !z.strictObject({ token: z.literal(this.token) }).safeParse(message).success)
					return peer.close();
				this.peer = peer;
				clearTimeout(this.timer);
				socket.setTimeout(0);
				this.listener.close();
				for (const other of this.sockets) if (other !== socket) other.destroy();
				peer.send({ serverToken: this.serverToken });
				return;
			}
			if (this.peer !== peer) return peer.close();
			const reply = acknowledgement.safeParse(message);
			if (!reply.success || reply.data.id !== this.pending?.id) return this.close();
			const { status, current } = reply.data;
			this.pending.finish(status === "ready" ? (current ? { status, current } : { status: "unknown" }) : { status });
		});
		socket.once("close", () => {
			this.sockets.delete(socket);
			if (this.peer === peer) this.close();
		});
	}

	readonly control: LiveSettingsControl = async (target, change, beforeDispatch) => {
		const peer = this.peer;
		if (this.closed || !peer) return { status: "unsupported" };
		if (this.pending) return { status: "busy" };
		const id = randomUUID();
		beforeDispatch();
		return new Promise<LiveSettingsResult>((resolve) => {
			// A timeout retires the connection; late replies cannot satisfy a new operation.
			const deadline = setTimeout(this.close, 5000).unref();
			this.pending = {
				id,
				finish: (result) => {
					clearTimeout(deadline);
					this.pending = undefined;
					resolve(result);
				},
			};
			peer.send({ id, resumeSessionId: target.resumeSessionId, change });
		});
	};

	readonly close = (): void => {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.timer);
		this.listener.close();
		for (const socket of this.sockets) socket.destroy();
		this.pending?.finish({ status: "unknown" });
		this.retire();
	};
}

export class PiLiveSettingsRegistry {
	private readonly launches = new Map<string, PiLaunch>();

	async prepare(context: HookRuntimeContext) {
		if (!context.projectId || !context.taskId || !context.sessionInstanceId) return undefined;
		const identity = key(context);
		if (this.launches.has(identity)) return undefined;
		const launch = new PiLaunch(() => this.launches.delete(identity));
		this.launches.set(identity, launch);
		const env = await launch.listen().catch(() => undefined);
		if (!env) {
			launch.close();
			return undefined;
		}
		return { env, close: launch.close };
	}

	readonly control: LiveSettingsControl = async (target, change, beforeDispatch) => {
		const launch = target.agentId === "pi" && target.resumeSessionId && this.launches.get(key(target));
		return launch ? launch.control(target, change, beforeDispatch) : { status: "unsupported" };
	};

	close(): void {
		for (const launch of this.launches.values()) launch.close();
	}
}
