import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { type ClientOptions, WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { openRelay, sealRelay } from "../../../src/companion/relay-crypto";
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
	const dial = vi.fn((_url: string, options: ClientOptions) => new WebSocket(`ws://127.0.0.1:${addr.port}`, options));
	const gateway = new RelayGateway(
		{ snapshot, action },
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
	return { gateway, peer, socket: dial.mock.results[0].value, seal, exchange, inviteReplay, snapshot, action };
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
