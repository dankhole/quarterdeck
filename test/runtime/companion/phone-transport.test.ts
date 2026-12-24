import { afterEach, expect, it, vi } from "vitest";
import { createPhoneTransport, PhonePairingEndedError } from "../../../src/companion/phone-transport.js";
import { openRelay, sealRelay } from "../../../src/companion/relay-crypto.js";

const room = "f".repeat(32);
const invite = Buffer.alloc(32, 1).toString("base64url");
const sessionKey = Buffer.alloc(32, 2).toString("base64url");
const token = `room=${room}&key=${invite}`;
class Socket {
	static OPEN = 1;
	static all: Socket[] = [];
	readyState = 0;
	binaryType = "";
	onopen: (() => void) | null = null;
	onclose: (() => void) | null = null;
	onmessage: ((event: { data: unknown }) => void) | null = null;
	close = vi.fn();
	send = vi.fn<(bytes: Uint8Array) => void>();
	constructor(readonly url: string) {
		Socket.all.push(this);
	}
}
afterEach(() => {
	vi.unstubAllGlobals();
	Socket.all = [];
});
function setup() {
	vi.stubGlobal("WebSocket", Socket);
	const close = vi.fn();
	return { transport: createPhoneTransport("https://relay.example", close), close };
}
it("pairs once without disclosing the invite, rotates the key, and never retries an uncertain action", async () => {
	const { transport, close } = setup();
	const pair = transport.request("/pair", { token });
	await vi.waitFor(() => expect(Socket.all).toHaveLength(1));
	const [socket] = Socket.all;
	expect(socket.url).toBe(`wss://relay.example/v1/phone/${room}`);
	expect(socket.binaryType).toBe("arraybuffer");
	socket.readyState = 1;
	socket.onopen?.();
	await vi.waitFor(() => expect(socket.send).toHaveBeenCalledTimes(1));
	const request = (await openRelay(invite, room, "request", socket.send.mock.calls[0][0])) as { id: string };
	expect(request).toEqual({ id: expect.stringMatching(/^[a-f0-9-]{36}$/), at: expect.any(Number), path: "/pair" });
	const bytes = await sealRelay(invite, room, "response", {
		id: request.id,
		status: 200,
		body: { ok: true, key: sessionKey, expires: Date.now() + 24 * 3600_000 },
	});
	socket.onmessage?.({ data: new Uint8Array(bytes).buffer });
	expect(await (await pair).json()).toEqual({ ok: true });
	const action = transport.request("/action", { kind: "start" });
	await vi.waitFor(() => expect(socket.send).toHaveBeenCalledTimes(2));
	const frame = socket.send.mock.calls[1][0];
	await expect(openRelay(invite, room, "request", frame)).rejects.toThrow();
	await expect(openRelay(sessionKey, room, "request", frame)).resolves.toMatchObject({
		path: "/action",
		payload: { kind: "start" },
	});
	socket.onclose?.();
	await expect(action).rejects.toThrow();
	expect(close).toHaveBeenCalledTimes(1);
	await expect(transport.request("/action", { kind: "start" })).rejects.toThrow();
	expect(Socket.all).toHaveLength(1);
	expect(socket.send).toHaveBeenCalledTimes(2);
});

it.each(["hello", new ArrayBuffer(256 * 1024 + 1)])("closes on nonbinary or oversized frames", async (data) => {
	const { transport, close } = setup();
	const pair = transport.request("/pair", { token });
	await vi.waitFor(() => expect(Socket.all).toHaveLength(1));
	Socket.all[0].onmessage?.({ data });
	await expect(pair).rejects.toThrow();
	expect(close).toHaveBeenCalledOnce();
});

it.each(["wrong request id", "unauthenticated", "unrotated key"])("terminates pairing on %s", async (fault) => {
	const { transport, close } = setup();
	const pair = transport.request("/pair", { token });
	await vi.waitFor(() => expect(Socket.all).toHaveLength(1));
	const [socket] = Socket.all;
	socket.readyState = 1;
	socket.onopen?.();
	await vi.waitFor(() => expect(socket.send).toHaveBeenCalledOnce());
	const request = (await openRelay(invite, room, "request", socket.send.mock.calls[0][0])) as { id: string };
	const bytes = await sealRelay(fault === "unauthenticated" ? sessionKey : invite, room, "response", {
		id: fault === "wrong request id" ? crypto.randomUUID() : request.id,
		status: 200,
		body: { ok: true, key: fault === "unrotated key" ? invite : sessionKey, expires: Date.now() + 24 * 3600_000 },
	});
	socket.onmessage?.({ data: new Uint8Array(bytes).buffer });
	await expect(pair).rejects.toThrow();
	expect(close).toHaveBeenCalledOnce();
	expect(socket.close).toHaveBeenCalledOnce();
});

it("reports a missing grant as terminal without dialing or retrying", async () => {
	const { transport } = setup();
	await expect(transport.request("/tasks")).rejects.toBeInstanceOf(PhonePairingEndedError);
	expect(Socket.all).toHaveLength(0);
});

it.each([401, 403])("reports authenticated %i denial as terminal and closes the socket", async (status) => {
	const { transport } = setup();
	const pair = transport.request("/pair", { token });
	await vi.waitFor(() => expect(Socket.all).toHaveLength(1));
	const [socket] = Socket.all;
	socket.readyState = 1;
	socket.onopen?.();
	await vi.waitFor(() => expect(socket.send).toHaveBeenCalledOnce());
	const request = (await openRelay(invite, room, "request", socket.send.mock.calls[0][0])) as { id: string };
	const bytes = await sealRelay(invite, room, "response", { id: request.id, status, body: { ok: false } });
	socket.onmessage?.({ data: new Uint8Array(bytes).buffer });
	await expect(pair).rejects.toBeInstanceOf(PhonePairingEndedError);
	expect(socket.close).toHaveBeenCalledOnce();
});

it("keeps an opaque room loss transient rather than declaring the grant revoked", async () => {
	const { transport } = setup();
	const pair = transport.request("/pair", { token });
	await vi.waitFor(() => expect(Socket.all).toHaveLength(1));
	const socket = Socket.all[0];
	socket.readyState = 1;
	socket.onopen?.();
	await vi.waitFor(() => expect(socket.send).toHaveBeenCalledOnce());
	const request = (await openRelay(invite, room, "request", socket.send.mock.calls[0][0])) as { id: string };
	const bytes = await sealRelay(invite, room, "response", { id: request.id, status: 200, body: { ok: true, key: sessionKey, expires: Date.now() + 3600_000 } });
	socket.onmessage?.({ data: new Uint8Array(bytes).buffer });
	await pair;
	socket.onclose?.();
	const read = transport.request("/tasks", undefined, AbortSignal.timeout(250));
	await vi.waitFor(() => expect(Socket.all.length).toBeGreaterThan(1));
	Socket.all[1].onclose?.();
	await expect(read).rejects.not.toBeInstanceOf(PhonePairingEndedError);
});

it("never dials from an invalid QR fragment or without a QR", async () => {
	const { transport } = setup();
	await expect(transport.request("/tasks")).rejects.toThrow();
	for (const malformed of [
		`${token}&relay=https://elsewhere.example`,
		token.replace(room, room.toUpperCase()),
		`room=${room}&key=${"B".repeat(43)}`,
	]) {
		await expect(transport.request("/pair", { token: malformed })).rejects.toThrow();
	}
	expect(Socket.all).toHaveLength(0);
});
