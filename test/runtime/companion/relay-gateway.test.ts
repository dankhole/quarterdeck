import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { type ClientOptions, WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import type { MobileRequest, MobileResponse } from "../../../src/companion/mobile-protocol";
import {
	deriveRelayChallengeKey,
	deriveRelaySessionKey,
	openRelay,
	sealRelay,
} from "../../../src/companion/relay-crypto";
import { RelayGateway } from "../../../src/companion/relay-gateway";
import { RelayProjectionTooLarge } from "../../../src/companion/relay-projection-budget";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0)) await close();
});
async function fixture() {
	const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	await once(server, "listening");
	const addr = server.address();
	if (typeof addr === "string" || !addr) throw Error("Missing fixture port");
	const snapshot = vi.fn(async () => ({ projectName: "Saved project", tasks: [] as unknown[], hidden: "private" }));
	const action = vi.fn(async (_id: string, _cmd: unknown, check: () => void) => {
		check();
		return { ok: true, hidden: "private" };
	});
	const request = vi.fn(
		async (_request: MobileRequest): Promise<MobileResponse> => ({ kind: "projects", projects: [] }),
	);
	const dial = vi.fn((_url: string, options: ClientOptions) => new WebSocket(`ws://127.0.0.1:${addr.port}`, options));
	const gateway = new RelayGateway(
		{ snapshot, action, request },
		{ phone: "https://phone.example", relay: "https://relay.example" },
		dial,
	);
	cleanup.push(async () => {
		gateway.shutdown();
		for (const client of server.clients) client.terminate();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	gateway.enable({ projectId: "saved", generation: gateway.status().generation });
	const pending = once(server, "connection");
	const invite = await gateway.pair(gateway.status());
	const [peer] = (await pending) as [WebSocket];
	const fragment = new URLSearchParams(new URL(invite.url).hash.slice(1));
	const room = fragment.get("room") ?? "";
	let key = fragment.get("key") ?? "";
	expect(invite.url).toMatch(/^https:\/\/phone\.example\/#room=[\da-f]{32}&key=[\w-]{43}$/);
	expect(dial).toHaveBeenCalledWith(
		`wss://relay.example/v1/desktop/${room}`,
		expect.objectContaining({ autoPong: false }),
	);
	const seal = (path: string, payload?: unknown, at = Date.now()) =>
		sealRelay(key, room, "request", { id: randomUUID(), at, path, payload });
	const exchange = async (frame: Uint8Array) => {
		const response = once(peer, "message");
		peer.send(frame);
		const [bytes] = (await response) as [Buffer];
		return z
			.object({ id: z.uuid(), status: z.number(), body: z.unknown() })
			.parse(await openRelay(key, room, "response", bytes));
	};
	const inviteReplay = await seal("/pair");
	const pair = await exchange(inviteReplay);
	key = z.object({ ok: z.literal(true), key: z.string().length(43) }).parse(pair.body).key;
	expect(gateway.status().paired).toBe(false);
	return {
		gateway,
		peer,
		socket: dial.mock.results[0].value,
		seal,
		exchange,
		inviteReplay,
		snapshot,
		action,
		request,
		room,
		getKey: () => key,
		server,
	};
}
const cmd = { taskId: "card", sessionInstanceId: null, kind: "start", operationId: randomUUID() };

it("requires session-key confirmation, filters responses and rejects replay and stale commands before dispatch", async () => {
	const f = await fixture();
	expect((await f.exchange(await f.seal("/action", cmd))).status).toBe(403);
	f.peer.send(f.inviteReplay);
	expect((await f.exchange(await f.seal("/tasks"))).body).toEqual({ projectName: "Saved project", tasks: [] });
	expect(f.gateway.status().paired).toBe(true);
	f.peer.send(await f.seal("/action", cmd, Date.now() - 120_000));
	const start = await f.seal("/action", cmd);
	expect((await f.exchange(start)).body).toEqual({ ok: true });
	f.peer.send(start);
	expect((await f.exchange(await f.seal("/action", { ...cmd, cmd: "extra" }))).status).toBe(400);
	expect(f.action).toHaveBeenCalledTimes(1);
	const prior = f.gateway.status();
	f.peer.terminate();
	await vi.waitFor(() => expect(f.socket.readyState).toBe(WebSocket.CLOSED));
	// A socket is not a grant: the desktop redials the same opaque room without a new QR.
	expect(f.gateway.status()).toMatchObject({ paired: true, generation: prior.generation });
	await vi.waitFor(() => expect(f.gateway.status().paired).toBe(true));
	f.gateway.revoke(prior);
	expect(f.gateway.status().paired).toBe(false);
});

it("requires a successful extended projects read on this socket before sending bounded encrypted hints", async () => {
	const f = await fixture();
	const unsolicited: unknown[] = [];
	f.peer.on("message", (bytes: Buffer) => {
		void openRelay(f.getKey(), f.room, "response", bytes).then((value) => {
			if (typeof value === "object" && value !== null && "type" in value) unsolicited.push(value);
		});
	});
	await f.exchange(await f.seal("/mobile", { kind: "projects" }));
	f.gateway.notifyMobileChange();
	await new Promise((resolve) => setTimeout(resolve, 60));
	expect(unsolicited).toEqual([]);
	f.request.mockResolvedValueOnce({ kind: "error", code: "unavailable" });
	expect((await f.exchange(await f.seal("/mobile", { kind: "projects", push: true }))).body).toMatchObject({
		kind: "error",
	});
	f.gateway.notifyMobileChange();
	await new Promise((resolve) => setTimeout(resolve, 60));
	expect(unsolicited).toEqual([]);
	const optIn = await f.exchange(await f.seal("/mobile", { kind: "projects", push: true }));
	expect(optIn).toMatchObject({ status: 200, body: { kind: "projects" } });
	const hint = once(f.peer, "message");
	for (let i = 0; i < 30; i++) f.gateway.notifyMobileChange();
	const [first] = (await hint) as [Buffer];
	expect(await openRelay(f.getKey(), f.room, "response", first)).toEqual({ type: "dirty", seq: 1 });
	await vi.waitFor(() => expect(unsolicited).toEqual([{ type: "dirty", seq: 1 }]));
	await new Promise((resolve) => setTimeout(resolve, 80));
	expect(unsolicited).toHaveLength(1);
	const next = once(f.peer, "message");
	f.gateway.notifyMobileChange();
	const [second] = (await next) as [Buffer];
	expect(await openRelay(f.getKey(), f.room, "response", second)).toEqual({ type: "dirty", seq: 2 });
	f.gateway.revoke(f.gateway.status());
	f.gateway.notifyMobileChange();
	await new Promise((resolve) => setTimeout(resolve, 60));
	expect(unsolicited).toHaveLength(2);
});

it("allows the authenticated confirming projects read to opt in without a second round trip", async () => {
	const f = await fixture();
	expect(f.gateway.status().paired).toBe(false);
	expect(await f.exchange(await f.seal("/mobile", { kind: "projects", push: true }))).toMatchObject({
		status: 200,
		body: { kind: "projects" },
	});
	const hint = once(f.peer, "message");
	f.gateway.notifyMobileChange();
	const [bytes] = (await hint) as [Buffer];
	expect(await openRelay(f.getKey(), f.room, "response", bytes)).toEqual({ type: "dirty", seq: 1 });
});

it("keeps the prior strict projects reader rejecting the extension, so old desktops cannot silently opt in", () => {
	const previousProjectsRequest = z.strictObject({ kind: z.literal("projects") });
	expect(previousProjectsRequest.safeParse({ kind: "projects", push: true }).success).toBe(false);
	expect(previousProjectsRequest.safeParse({ kind: "projects" }).success).toBe(true);
});

it("drops optional hints at the transport cap without closing the grant", async () => {
	const f = await fixture();
	await f.exchange(await f.seal("/mobile", { kind: "projects", push: true }));
	const send = vi.spyOn(f.socket, "send");
	const buffer = vi.spyOn(f.socket, "bufferedAmount", "get").mockReturnValue(256 * 1024 - 1);
	f.gateway.notifyMobileChange();
	await new Promise((resolve) => setTimeout(resolve, 60));
	expect(send).not.toHaveBeenCalled();
	expect(f.gateway.status().paired).toBe(true);
	buffer.mockRestore();
	const hint = once(f.peer, "message");
	f.gateway.notifyMobileChange();
	const [bytes] = (await hint) as [Buffer];
	expect(await openRelay(f.getKey(), f.room, "response", bytes)).toEqual({ type: "dirty", seq: 1 });
});

it("drops queued hints on reconnect and requires a fresh extended read with a new traffic key", async () => {
	const f = await fixture();
	await f.exchange(await f.seal("/mobile", { kind: "projects", push: true }));
	const grantKey = f.getKey();
	const connected = once(f.server, "connection");
	f.peer.terminate();
	const [peer] = (await connected) as [WebSocket];
	const nonce = Buffer.alloc(16, 7).toString("base64url");
	const challenge = once(peer, "message");
	peer.send(Buffer.from(JSON.stringify({ type: "resume", nonce })));
	const [challengeBytes] = (await challenge) as [Buffer];
	const decoded = await openRelay(await deriveRelayChallengeKey(grantKey, f.room), f.room, "response", challengeBytes);
	const confirmation = z
		.object({ type: z.literal("challenge"), phoneNonce: z.string(), desktopNonce: z.string() })
		.parse(decoded);
	expect(confirmation.phoneNonce).toBe(nonce);
	const key = await deriveRelaySessionKey(grantKey, f.room, nonce, confirmation.desktopNonce);
	const exchange = async (path: string, payload?: unknown) => {
		const reply = once(peer, "message");
		peer.send(await sealRelay(key, f.room, "request", { id: randomUUID(), at: Date.now(), path, payload }));
		const [bytes] = (await reply) as [Buffer];
		return openRelay(key, f.room, "response", bytes);
	};
	expect(await exchange("/resume")).toMatchObject({ status: 200 });
	expect(await exchange("/mobile", { kind: "projects" })).toMatchObject({ status: 200 });
	f.gateway.notifyMobileChange();
	const received = vi.fn();
	peer.on("message", received);
	await new Promise((resolve) => setTimeout(resolve, 60));
	expect(received).not.toHaveBeenCalled();
	expect(await exchange("/mobile", { kind: "projects", push: true })).toMatchObject({ status: 200 });
	const hint = once(peer, "message");
	f.gateway.notifyMobileChange();
	const [bytes] = (await hint) as [Buffer];
	expect(await openRelay(key, f.room, "response", bytes)).toEqual({ type: "dirty", seq: 1 });
});

it("closes an inbound frame beyond the bounded request cap before dispatch", async () => {
	const f = await fixture();
	await f.exchange(await f.seal("/tasks"));
	const oversized = await f.seal("/action", { ...cmd, text: "界".repeat(4096) });
	expect(oversized.byteLength).toBeGreaterThan(12 * 1024);
	const closed = once(f.peer, "close");
	f.peer.send(oversized);
	const [code] = await closed;
	expect(code).toBe(1009);
	expect(f.action).not.toHaveBeenCalled();
});

it("rechecks the room in the lifecycle admission callback after revoke", async () => {
	const f = await fixture();
	await f.exchange(await f.seal("/tasks"));
	let admitted = false;
	f.action.mockImplementation(async (_id, _cmd, check) => {
		f.gateway.revoke(f.gateway.status());
		check();
		admitted = true;
		return { ok: true, hidden: "private" };
	});
	const closed = once(f.peer, "close");
	f.peer.send(await f.seal("/action", cmd));
	await closed;
	expect(f.action).toHaveBeenCalledTimes(1);
	expect(admitted).toBe(false);
});

it("echoes an admitted ping once and closes when the shared ping/pong budget runs out", async () => {
	const f = await fixture();
	const outgoing = vi.spyOn(f.socket, "pong");
	const reply = once(f.peer, "pong");
	f.peer.ping("heartbeat");
	expect(await reply).toEqual([Buffer.from("heartbeat")]);
	const closed = once(f.peer, "close");
	for (let i = 0; i < 31; i++) f.peer.pong();
	f.peer.ping("over budget");
	await closed;
	expect(outgoing).toHaveBeenCalledTimes(1);
});

it.each(["ping", "response"])("terminates instead of queueing a %s beyond the combined buffer limit", async (kind) => {
	const f = await fixture();
	vi.spyOn(f.socket, "bufferedAmount", "get").mockReturnValue(256 * 1024 - 1);
	const send = vi.spyOn(f.socket, "send");
	const pong = vi.spyOn(f.socket, "pong");
	const closed = once(f.peer, "close");
	if (kind === "ping") f.peer.ping();
	else f.peer.send(await f.seal("/tasks"));
	await closed;
	expect(send).not.toHaveBeenCalled();
	expect(pong).not.toHaveBeenCalled();
});

it("returns projection-budget failures as visible encrypted 413s", async () => {
	const f = await fixture();
	f.snapshot.mockRejectedValueOnce(new RelayProjectionTooLarge());
	expect(await f.exchange(await f.seal("/tasks"))).toMatchObject({
		status: 413,
		body: { error: "Response too large" },
	});
	expect(f.gateway.status().paired).toBe(true);
});

it("expires the paired room after 24 hours even when its timer has not fired", async () => {
	const f = await fixture();
	await f.exchange(await f.seal("/tasks"));
	const before = f.gateway.status();
	const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 24 * 3600_000 + 1);
	try {
		expect(f.gateway.status()).toMatchObject({ paired: false, enabled: true });
		expect(() => f.gateway.revoke(before)).toThrow();
	} finally {
		now.mockRestore();
	}
});

it("reports an oversized projected snapshot as encrypted 413 without ending the pairing", async () => {
	const f = await fixture();
	const card = {
		id: "id",
		title: "t".repeat(200),
		columnId: "review",
		state: "review",
		indicator: null,
		preview: "x".repeat(500),
		sessionInstanceId: null,
		canStart: false,
		canStop: false,
	};
	f.snapshot.mockResolvedValueOnce({ projectName: "Project", tasks: Array(500).fill(card), hidden: "private" });
	expect(await f.exchange(await f.seal("/tasks"))).toMatchObject({
		status: 413,
		body: { error: "Response too large" },
	});
	expect((await f.exchange(await f.seal("/tasks"))).status).toBe(200);
});
