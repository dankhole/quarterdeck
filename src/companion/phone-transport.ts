import { openRelay, sealRelay } from "./relay-crypto.js";

const maxFrame = 256 * 1024;
// A 32-byte unpadded base64url key has two zero padding bits in the last sextet.
const keyPattern = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const invitePattern = /^room=([0-9a-f]{32})&key=([A-Za-z0-9_-]{43})$/;
const ended = () => new Error("Pairing ended");
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

interface Reply {
	status: number;
	ok: boolean;
	json(): Promise<unknown>;
}

/** One live socket, one request in flight, no storage, replay, or reconnect. */
export function createPhoneTransport(origin: string, onClose: () => void) {
	let session: { socket: WebSocket; room: string; key: string } | undefined;
	let pending: { reject: () => void; receive: (bytes: Uint8Array) => Promise<void> } | undefined;
	function close() {
		const prior = session;
		session = undefined;
		if (prior) {
			prior.key = "";
			prior.socket.onmessage = prior.socket.onopen = prior.socket.onerror = prior.socket.onclose = null;
			prior.socket.close();
		}
		pending?.reject();
		pending = undefined;
		onClose();
	}

	async function request(
		path: "/pair" | "/tasks" | "/action",
		payload?: unknown,
		signal = AbortSignal.timeout(15000),
	): Promise<Reply> {
		if (path === "/pair") {
			if (session) close();
			const invite = record(payload) && typeof payload.token === "string" && invitePattern.exec(payload.token);
			if (!invite || !keyPattern.test(invite[2])) {
				close();
				throw ended();
			}
			try {
				const url = new URL(`/v1/phone/${invite[1]}`, origin);
				url.protocol = "wss:";
				const socket = new WebSocket(url.href);
				socket.binaryType = "arraybuffer";
				session = { socket, room: invite[1], key: invite[2] };
				socket.onclose = socket.onerror = close;
				socket.onmessage = ({ data }) => {
					if (!pending || !(data instanceof ArrayBuffer) || data.byteLength > maxFrame) return close();
					void pending.receive(new Uint8Array(data)).catch(() => {
						if (session?.socket === socket) close();
					});
				};
			} catch {
				close();
				throw ended();
			}
		}
		const live = session;
		if (!live || pending || signal.aborted) {
			close();
			throw ended();
		}
		const id = crypto.randomUUID();
		const key = live.key;
		let awaiting = false;
		try {
			return await new Promise<Reply>((resolve, reject) => {
				pending = {
					reject: () => reject(ended()),
					async receive(bytes) {
						if (!awaiting) throw ended();
						awaiting = false;
						const value = await openRelay(key, live.room, "response", bytes);
						if (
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
						if (status === 401 || status === 403) throw ended();
						if (path === "/pair") {
							if (
								status !== 200 ||
								!record(body) ||
								body.ok !== true ||
								typeof body.key !== "string" ||
								!keyPattern.test(body.key) ||
								body.key === key
							)
								throw ended();
							live.key = body.key;
						}
						pending = undefined;
						resolve({ status, ok: status < 300, json: async () => (path === "/pair" ? { ok: true } : body) });
					},
				};
				const send = async () => {
					try {
						const bytes = await sealRelay(key, live.room, "request", {
							id,
							at: Date.now(),
							path,
							...(path === "/action" ? { payload } : {}),
						});
						if (session !== live) return;
						if (bytes.byteLength > maxFrame) throw ended();
						awaiting = true;
						live.socket.send(new Uint8Array(bytes));
					} catch {
						if (session === live) close();
					}
				};
				signal.addEventListener("abort", close, { once: true });
				if (live.socket.readyState === WebSocket.OPEN) void send();
				else
					live.socket.onopen = () => {
						live.socket.onopen = null;
						void send();
					};
			});
		} finally {
			signal.removeEventListener("abort", close);
		}
	}
	return { request, close };
}
