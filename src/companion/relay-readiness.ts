import type { ClientOptions, WebSocket } from "ws";

export interface RelayConfig {
	phone: string;
	relay: string;
}
export type RelayDial = (url: string, options: ClientOptions) => WebSocket;
export type RelayReadiness = "off" | "connecting" | "unavailable" | "ready";

// The probe never joins a room. Require the dedicated v1 upgrade with the pinned
// phone Origin; a reachable HTTP endpoint (including an old relay) proves nothing.
function probe(config: RelayConfig, dial: RelayDial, signal: AbortSignal): Promise<boolean> {
	return new Promise((resolve) => {
		const url = new URL("/v1/ready", config.relay);
		url.protocol = "wss:";
		const socket = dial(url.href, {
			origin: config.phone,
			followRedirects: false,
			perMessageDeflate: false,
			autoPong: false,
			maxPayload: 128,
			handshakeTimeout: 5000,
		});
		let opened = false;
		const abort = () => {
			socket.terminate();
			finish(false); // The deadline also bounds a peer that never completes the close.
		};
		function finish(ready: boolean) {
			clearTimeout(deadline);
			signal.removeEventListener("abort", abort);
			resolve(ready);
		}
		const deadline = setTimeout(abort, 5000).unref();
		signal.addEventListener("abort", abort, { once: true });
		socket.once("open", () => {
			opened = true;
		});
		socket.on("error", () => {}); // ws always follows handshake/socket errors with close.
		socket.once("close", (code) => {
			finish(!signal.aborted && opened && code === 1000);
		});
	});
}

/** One enabled lifetime, one bounded probe at a time. No room or grant state. */
export class RelayReadinessMonitor {
	state: RelayReadiness = "off";
	private lifetime: AbortController | null = null;
	private next: NodeJS.Timeout | null = null;

	constructor(
		private readonly config: RelayConfig | null,
		private readonly dial: RelayDial,
	) {}

	start() {
		if (this.lifetime) return;
		const lifetime = new AbortController();
		this.lifetime = lifetime;
		const config = this.config;
		if (!config) {
			this.state = "unavailable";
			return; // Operator origins are fixed for the lifetime of the runtime.
		}
		this.state = "connecting";
		let delay = 1000;
		const check = async () => {
			if (this.lifetime !== lifetime) return;
			this.next = null;
			const ready = await probe(config, this.dial, lifetime.signal).catch(() => false);
			if (this.lifetime !== lifetime) return;
			this.state = ready ? "ready" : "unavailable";
			this.next = setTimeout(check, ready ? 30_000 : delay).unref();
			delay = ready ? 1000 : Math.min(30_000, delay * 2);
		};
		void check();
	}

	stop() {
		this.lifetime?.abort();
		this.lifetime = null;
		if (this.next) clearTimeout(this.next);
		this.next = null;
		this.state = "off";
	}
}
