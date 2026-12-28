import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { type ClientOptions, WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import {
	MOBILE_MAX_SNAPSHOT_BYTES,
	type MobileRequest,
	type MobileResponse,
} from "../../../src/companion/mobile-protocol";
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
	const request = vi.fn(
		async (_request: MobileRequest, _assertCurrent: () => void, _grantId: string): Promise<MobileResponse> => ({
			kind: "projects",
			projects: [],
		}),
	);
	const dial = vi.fn((_url: string, options: ClientOptions) => new WebSocket(`ws://127.0.0.1:${addr.port}`, options));
	const gateway = new RelayGateway(
		{ request },
		{ phone: "https://phone.example", relay: "https://relay.example" },
		dial,
	);
	cleanup.push(async () => {
		gateway.shutdown();
		for (const client of server.clients) client.terminate();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	server.once("connection", (probe) => probe.close(1000));
	gateway.enable({ generation: gateway.status().generation });
	await vi.waitFor(() => expect(gateway.status().relayAvailable).toBe(true));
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
		dial,
		socket: dial.mock.results[1].value,
		seal,
		exchange,
		inviteReplay,
		request,
		room,
		getKey: () => key,
		server,
	};
}
it("confirms with a projects read, rejects stale or invalid requests, and keeps the grant after reconnect", async () => {
	const f = await fixture();
	expect(
		(await f.exchange(await f.seal("/mobile", { kind: "snapshot", projectId: "p", projectToken: "t" }))).status,
	).toBe(403);
	f.peer.send(f.inviteReplay);
	expect((await f.exchange(await f.seal("/mobile", { kind: "projects" }))).body).toEqual({
		kind: "projects",
		projects: [],
	});
	expect(f.gateway.status().paired).toBe(true);
	f.peer.send(await f.seal("/mobile", { kind: "projects" }, Date.now() - 120_000));
	const read = await f.seal("/mobile", { kind: "projects" });
	expect((await f.exchange(read)).status).toBe(200);
	f.peer.send(read);
	expect((await f.exchange(await f.seal("/mobile", { kind: "projects", extra: true }))).status).toBe(400);
	expect(f.request).toHaveBeenCalledTimes(2);
	const prior = f.gateway.status();
	f.peer.terminate();
	await vi.waitFor(() => expect(f.socket.readyState).toBe(WebSocket.CLOSED));
	// A socket is not a grant: the desktop redials the same opaque room without a new QR.
	expect(f.gateway.status()).toMatchObject({ paired: true, generation: prior.generation });
	await vi.waitFor(() => expect(f.gateway.status().paired).toBe(true));
	f.gateway.revoke(prior);
	expect(f.gateway.status().paired).toBe(false);
});

it("reports the live paired socket despite a failed spare probe, and distinguishes waiting for phone resume", async () => {
	vi.useFakeTimers();
	try {
		const f = await fixture();
		await f.exchange(await f.seal("/mobile", { kind: "projects" }));
		f.server.once("connection", (probe) => probe.terminate());
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.waitFor(() => expect(f.dial.mock.results[2]?.value.readyState).toBe(WebSocket.CLOSED));
		expect(f.gateway.status()).toMatchObject({ paired: true, relayAvailable: true, awaitingPhoneResume: false });
		expect((await f.exchange(await f.seal("/mobile", { kind: "projects" }))).status).toBe(200);
		f.peer.terminate();
		await vi.waitFor(() => expect(f.socket.readyState).toBe(WebSocket.CLOSED));
		await vi.advanceTimersByTimeAsync(100);
		await vi.waitFor(() =>
			expect(f.gateway.status()).toMatchObject({ paired: true, relayAvailable: true, awaitingPhoneResume: true }),
		);
		f.gateway.revoke(f.gateway.status());
		// Without the room, the failed probe is authoritative again.
		expect(f.gateway.status().relayAvailable).toBe(false);
	} finally {
		vi.useRealTimers();
	}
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
	await f.exchange(await f.seal("/mobile", { kind: "projects" }));
	const oversized = await f.seal("/mobile", { kind: "projects", text: "界".repeat(4096) });
	expect(oversized.byteLength).toBeGreaterThan(12 * 1024);
	const closed = once(f.peer, "close");
	f.peer.send(oversized);
	const [code] = await closed;
	expect(code).toBe(1009);
	expect(f.request).toHaveBeenCalledTimes(1);
});

it("rechecks the room in the lifecycle admission callback after revoke", async () => {
	const f = await fixture();
	await f.exchange(await f.seal("/mobile", { kind: "projects" }));
	let admitted = false;
	f.request.mockImplementation(async (_request, check) => {
		f.gateway.revoke(f.gateway.status());
		check();
		admitted = true;
		return { kind: "projects", projects: [] };
	});
	const closed = once(f.peer, "close");
	f.peer.send(await f.seal("/mobile", { kind: "projects" }));
	await closed;
	expect(f.request).toHaveBeenCalledTimes(2);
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
	else f.peer.send(await f.seal("/mobile", { kind: "projects" }));
	await closed;
	expect(send).not.toHaveBeenCalled();
	expect(pong).not.toHaveBeenCalled();
});

it("returns projection-budget failures as visible encrypted 413s", async () => {
	const f = await fixture();
	f.request.mockRejectedValueOnce(new RelayProjectionTooLarge());
	expect(await f.exchange(await f.seal("/mobile", { kind: "projects" }))).toMatchObject({
		status: 413,
		body: { error: "Response too large" },
	});
	expect(f.gateway.status().paired).toBe(true);
});

it("classifies only aggregate size failures as 413 without changing the legacy snapshot or losing the grant", async () => {
	const f = await fixture();
	const exchange = async (payload: unknown) => f.exchange(await f.seal("/mobile", payload));
	await exchange({ kind: "projects", push: true });
	const project = { projectId: "p", projectToken: "t" };
	const request = { kind: "snapshot", ...project };
	const task = {
		taskId: "a",
		taskCreatedAt: 1,
		title: "A",
		columnId: "review",
		indicator: null,
		state: "review",
		preview: null,
		sessionInstanceId: null,
		launchId: null,
		canStart: true,
		canStop: false,
		canInput: false,
	} as const;
	const snapshot = {
		kind: "snapshot",
		...project,
		projectName: "Project",
		revision: 3,
		tasks: [task],
	} satisfies MobileResponse;
	const count = { ...snapshot, tasks: Array.from({ length: 513 }, (_, i) => ({ ...task, taskId: String(i) })) };
	const bytes = { ...snapshot, tasks: count.tasks.slice(0, 140).map((row) => ({ ...row, preview: "€".repeat(500) })) };
	expect(Buffer.byteLength(JSON.stringify(count))).toBeLessThan(MOBILE_MAX_SNAPSHOT_BYTES);
	expect(JSON.stringify(bytes).length).toBeLessThan(MOBILE_MAX_SNAPSHOT_BYTES);
	expect(Buffer.byteLength(JSON.stringify(bytes))).toBeGreaterThan(MOBILE_MAX_SNAPSHOT_BYTES);
	for (const oversized of [count, bytes, { kind: "error", code: "too_large" } as const]) {
		f.request.mockResolvedValueOnce(oversized);
		expect(await exchange(request)).toMatchObject({ status: 413, body: { error: "Response too large" } });
	}
	for (const projection of [snapshot, bytes]) {
		f.request.mockResolvedValueOnce({ ...projection, projectName: "" });
		expect(await exchange(request)).toMatchObject({ status: 409 });
	}
	f.request.mockResolvedValueOnce({ kind: "error", code: "task_changed" });
	const page = { kind: "taskPage", ...project, page: 0 } as const;
	const focus = { taskId: "a", taskCreatedAt: 1 };
	expect(await exchange({ ...page, focus })).toMatchObject({
		status: 200,
		body: { kind: "error", code: "task_changed" },
	});
	const bounded = {
		...page,
		projectName: snapshot.projectName,
		revision: snapshot.revision,
		total: 1,
		rows: [{ ...focus, title: "A", columnId: "review", state: "review", indicator: null }],
		focusedTask: task,
	} satisfies MobileResponse;
	f.request.mockResolvedValueOnce(bounded);
	expect(await exchange({ ...page, focus })).toMatchObject({ status: 200, body: bounded });
	const calls = f.request.mock.calls.length;
	for (const invalid of [{ ...page, focus: { taskId: "a" } }, { ...request, page: 1 }, { kind: "unsupported" }])
		expect(await exchange(invalid)).toMatchObject({ status: 400 });
	expect(f.request).toHaveBeenCalledTimes(calls);
	f.request.mockResolvedValueOnce(snapshot);
	expect((await exchange(request)).body).toEqual(snapshot);
	expect(f.gateway.status().paired).toBe(true);
});

it("expires the paired room after 24 hours even when its timer has not fired", async () => {
	const f = await fixture();
	await f.exchange(await f.seal("/mobile", { kind: "projects" }));
	const before = f.gateway.status();
	const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 24 * 3600_000 + 1);
	try {
		expect(f.gateway.status()).toMatchObject({ paired: false, enabled: true });
		expect(() => f.gateway.revoke(before)).toThrow();
	} finally {
		now.mockRestore();
	}
});

it("never admits retired /tasks and /action paths or dispatches their payloads", async () => {
	const f = await fixture();
	await f.exchange(await f.seal("/mobile", { kind: "projects" }));
	const count = f.request.mock.calls.length;
	f.peer.send(await f.seal("/tasks"));
	f.peer.send(await f.seal("/action", { kind: "start" }));
	await new Promise((resolve) => setTimeout(resolve, 30));
	expect(f.request).toHaveBeenCalledTimes(count);
	expect((await f.exchange(await f.seal("/mobile", { kind: "projects" }))).status).toBe(200);
});
