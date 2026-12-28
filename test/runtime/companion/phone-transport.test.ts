import { afterEach, expect, it, vi } from "vitest";
import { createPhoneTransport, PhonePairingEndedError } from "../../../src/companion/phone-transport.js";
import {
	deriveRelayChallengeKey,
	deriveRelaySessionKey,
	openRelay,
	sealRelay,
} from "../../../src/companion/relay-crypto.js";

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
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	Socket.all = [];
});
function setup(callbacks: { onDirty?: () => void; onResumed?: () => void } = {}) {
	vi.stubGlobal("WebSocket", Socket);
	const close = vi.fn();
	return { transport: createPhoneTransport("https://relay.example", { onClose: close, ...callbacks }), close };
}
async function pairedTransport(callbacks: { onDirty?: () => void; onResumed?: () => void } = {}) {
	const result = setup(callbacks);
	const pair = result.transport.request("/pair", { token });
	await vi.waitFor(() => expect(Socket.all).toHaveLength(1));
	const socket = Socket.all[0];
	socket.readyState = Socket.OPEN;
	socket.onopen?.();
	await vi.waitFor(() => expect(socket.send).toHaveBeenCalledOnce());
	const request = (await openRelay(invite, room, "request", socket.send.mock.calls[0][0])) as { id: string };
	const bytes = await sealRelay(invite, room, "response", {
		id: request.id,
		status: 200,
		body: { ok: true, key: sessionKey, expires: Date.now() + 3600_000 },
	});
	socket.onmessage?.({ data: new Uint8Array(bytes).buffer });
	await pair;
	return { ...result, socket };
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
	const action = transport.request("/mobile", { kind: "start" });
	await vi.waitFor(() => expect(socket.send).toHaveBeenCalledTimes(2));
	const frame = socket.send.mock.calls[1][0];
	await expect(openRelay(invite, room, "request", frame)).rejects.toThrow();
	await expect(openRelay(sessionKey, room, "request", frame)).resolves.toMatchObject({
		path: "/mobile",
		payload: { kind: "start" },
	});
	socket.onclose?.();
	await expect(action).rejects.toThrow();
	expect(close).toHaveBeenCalledTimes(1);
	await expect(transport.request("/mobile", { kind: "start" })).rejects.toThrow();
	expect(Socket.all).toHaveLength(1);
	expect(socket.send).toHaveBeenCalledTimes(2);
});

it("dispatches encrypted dirty hints during an exchange without consuming its response", async () => {
	const onDirty = vi.fn();
	const { transport, socket } = await pairedTransport({ onDirty });
	const action = transport.request("/mobile", { kind: "start" });
	await vi.waitFor(() => expect(socket.send).toHaveBeenCalledTimes(2));
	const request = (await openRelay(sessionKey, room, "request", socket.send.mock.calls[1][0])) as { id: string };
	const hint = await sealRelay(sessionKey, room, "response", { type: "dirty", seq: 1 });
	socket.onmessage?.({ data: new Uint8Array(hint).buffer });
	await vi.waitFor(() => expect(onDirty).toHaveBeenCalledOnce());
	const response = await sealRelay(sessionKey, room, "response", { id: request.id, status: 200, body: { ok: true } });
	socket.onmessage?.({ data: new Uint8Array(response).buffer });
	await expect(action).resolves.toMatchObject({ ok: true });
	expect(onDirty).toHaveBeenCalledTimes(1);
});

it("accepts idle dirty hints but rejects a replayed sequence", async () => {
	const onDirty = vi.fn();
	const { socket } = await pairedTransport({ onDirty });
	const hint = await sealRelay(sessionKey, room, "response", { type: "dirty", seq: 1 });
	socket.onmessage?.({ data: new Uint8Array(hint).buffer });
	await vi.waitFor(() => expect(onDirty).toHaveBeenCalledOnce());
	socket.onmessage?.({ data: new Uint8Array(hint).buffer });
	await vi.waitFor(() => expect(socket.close).toHaveBeenCalledOnce());
	expect(onDirty).toHaveBeenCalledOnce();
});

it("rejects a malformed idle dirty hint without exposing its content", async () => {
	const onDirty = vi.fn();
	const { socket } = await pairedTransport({ onDirty });
	const malformed = await sealRelay(sessionKey, room, "response", { type: "dirty", seq: 1, projectId: "nope" });
	socket.onmessage?.({ data: new Uint8Array(malformed).buffer });
	await vi.waitFor(() => expect(socket.close).toHaveBeenCalledOnce());
	expect(onDirty).not.toHaveBeenCalled();
});

it.each([
	{ kind: "activity" },
	{ kind: "taskPage", projectId: "p", projectToken: "token", page: 0, focus: { taskId: "t", taskCreatedAt: 1 } },
])("resumes a $kind read and preserves dirty fencing across reconnect", async (payload) => {
	const onDirty = vi.fn();
	const onResumed = vi.fn();
	const { transport, socket } = await pairedTransport({ onDirty, onResumed });
	const staleMessage = socket.onmessage;
	socket.onclose?.();
	const read = transport.request("/mobile", payload);
	await vi.waitFor(() => expect(Socket.all).toHaveLength(2));
	const replacement = Socket.all[1];
	const staleHint = await sealRelay(sessionKey, room, "response", { type: "dirty", seq: 1 });
	staleMessage?.({ data: new Uint8Array(staleHint).buffer });
	expect(onDirty).not.toHaveBeenCalled();
	expect(replacement.close).not.toHaveBeenCalled();

	replacement.readyState = Socket.OPEN;
	replacement.onopen?.();
	await vi.waitFor(() => expect(replacement.send).toHaveBeenCalledOnce());
	const hello = JSON.parse(new TextDecoder().decode(replacement.send.mock.calls[0][0])) as { nonce: string };
	const desktopNonce = Buffer.alloc(16, 3).toString("base64url");
	const challenge = await sealRelay(await deriveRelayChallengeKey(sessionKey, room), room, "response", {
		type: "challenge",
		phoneNonce: hello.nonce,
		desktopNonce,
	});
	replacement.onmessage?.({ data: new Uint8Array(challenge).buffer });
	await vi.waitFor(() => expect(replacement.send).toHaveBeenCalledTimes(2));
	const resumedKey = await deriveRelaySessionKey(sessionKey, room, hello.nonce, desktopNonce);
	const resume = (await openRelay(resumedKey, room, "request", replacement.send.mock.calls[1][0])) as { id: string };
	const resumeReply = await sealRelay(resumedKey, room, "response", {
		id: resume.id,
		status: 200,
		body: { ok: true, expires: Date.now() + 3600_000 },
	});
	replacement.onmessage?.({ data: new Uint8Array(resumeReply).buffer });
	await vi.waitFor(() => expect(replacement.send).toHaveBeenCalledTimes(3));
	const request = (await openRelay(resumedKey, room, "request", replacement.send.mock.calls[2][0])) as { id: string };
	expect(request).toMatchObject({ path: "/mobile", payload });
	const body = { kind: "error", code: "unavailable" };
	const response = await sealRelay(resumedKey, room, "response", { id: request.id, status: 200, body });
	replacement.onmessage?.({ data: new Uint8Array(response).buffer });
	const reply = await read;
	expect(reply.ok).toBe(true);
	await expect(reply.json()).resolves.toEqual(body);
	await vi.waitFor(() => expect(onResumed).toHaveBeenCalledOnce());
	expect(onDirty).not.toHaveBeenCalled();
});

it("times out a missing action reply even with a non-aborted caller signal, without replaying it", async () => {
	const { transport, close, socket } = await pairedTransport();
	const caller = new AbortController();
	const deadline = new AbortController();
	const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
	const action = transport.request("/mobile", { kind: "start" }, caller.signal);
	const rejected = expect(action).rejects.toThrow("Pairing ended");
	await vi.waitFor(() => expect(socket.send).toHaveBeenCalledTimes(2));
	expect(timeout).toHaveBeenCalledWith(15_000);
	deadline.abort();
	await rejected;
	expect(caller.signal.aborted).toBe(false);
	expect(close).toHaveBeenCalledOnce();
	expect(socket.close).toHaveBeenCalledOnce();
	await expect(transport.request("/mobile", { kind: "start" }, caller.signal)).rejects.toThrow();
	expect(Socket.all).toHaveLength(1);
	expect(socket.send).toHaveBeenCalledTimes(2);
});

it("bounds read-only resume retries with a caller signal that stays live", async () => {
	const { transport, socket } = await pairedTransport();
	socket.onclose?.();
	const caller = new AbortController();
	const deadline = new AbortController();
	const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
	const read = transport.request("/mobile", { kind: "projects" }, caller.signal);
	const rejected = expect(read).rejects.toThrow("Pairing ended");
	await vi.waitFor(() => expect(Socket.all).toHaveLength(2));
	expect(timeout).toHaveBeenCalledWith(15_000);
	deadline.abort();
	await rejected;
	expect(caller.signal.aborted).toBe(false);
	expect(Socket.all).toHaveLength(2);
	expect(Socket.all[1].close).toHaveBeenCalledOnce();
});

it("honors caller abort before the deadline for a missing reply", async () => {
	const { transport, close, socket } = await pairedTransport();
	const caller = new AbortController();
	const action = transport.request("/mobile", { kind: "stop" }, caller.signal);
	const rejected = expect(action).rejects.toThrow("Pairing ended");
	await vi.waitFor(() => expect(socket.send).toHaveBeenCalledTimes(2));
	caller.abort();
	await rejected;
	expect(close).toHaveBeenCalledOnce();
	expect(socket.close).toHaveBeenCalledOnce();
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
	await expect(transport.request("/mobile", { kind: "projects" })).rejects.toBeInstanceOf(PhonePairingEndedError);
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
	const bytes = await sealRelay(invite, room, "response", {
		id: request.id,
		status: 200,
		body: { ok: true, key: sessionKey, expires: Date.now() + 3600_000 },
	});
	socket.onmessage?.({ data: new Uint8Array(bytes).buffer });
	await pair;
	socket.onclose?.();
	const read = transport.request("/mobile", { kind: "projects" }, AbortSignal.timeout(250));
	await vi.waitFor(() => expect(Socket.all.length).toBeGreaterThan(1));
	Socket.all[1].onclose?.();
	await expect(read).rejects.not.toBeInstanceOf(PhonePairingEndedError);
});

it("rejects unsupported paths without dialing", async () => {
	const { transport } = setup();
	// @ts-expect-error Only the pairing and mobile envelope are public request paths.
	await expect(transport.request("/unsupported")).rejects.toThrow("Pairing ended");
	expect(Socket.all).toHaveLength(0);
});

it("never dials from an invalid QR fragment or without a QR", async () => {
	const { transport } = setup();
	await expect(transport.request("/mobile", { kind: "projects" })).rejects.toThrow();
	for (const malformed of [
		`${token}&relay=https://elsewhere.example`,
		token.replace(room, room.toUpperCase()),
		`room=${room}&key=${"B".repeat(43)}`,
	]) {
		await expect(transport.request("/pair", { token: malformed })).rejects.toThrow();
	}
	expect(Socket.all).toHaveLength(0);
});
