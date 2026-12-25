import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createRelay } from "../../relay/relay.js";
import { createPhoneTransport } from "../../src/companion/phone-transport.ts";
import { RelayGateway } from "../../src/companion/relay-gateway.ts";

it("pairs a phone through the relay, confirms the rotated key, and closes access on desktop revocation", async () => {
	const config = { phone: "https://phone.invalid", relay: "https://relay.invalid" };
	const relay = createRelay(config.phone);
	const adapter = {
		request: vi.fn(async (request, checkAdmission) => {
			checkAdmission();
			if (request.kind === "projects") return { kind: "projects", projects: [] };
			return { kind: "error", code: "unavailable" };
		}),
	};
	// Only the test socket dials plaintext. Both production callers must still request WSS.
	function loopback(url) {
		const remote = new URL(url);
		expect(remote.origin).toBe("wss://relay.invalid");
		return `ws://127.0.0.1:${relay.server.address().port}${remote.pathname}${remote.search}`;
	}
	const gateway = new RelayGateway(adapter, config, (url, options) => new WebSocket(loopback(url), options));
	const closed = Promise.withResolvers();
	const phone = createPhoneTransport(config.relay, closed.resolve);
	try {
		relay.server.listen(0, "127.0.0.1");
		await once(relay.server, "listening");
		class BrowserSocket extends WebSocket {
			constructor(url) {
				super(loopback(url), { origin: config.phone });
			}
		}
		vi.stubGlobal("WebSocket", BrowserSocket);
		gateway.enable({ generation: gateway.status().generation });
		await vi.waitFor(() => expect(gateway.status().relayAvailable).toBe(true));
		const invite = await gateway.pair({ generation: gateway.status().generation });
		const url = new URL(invite.url);
		expect(url.origin).toBe(config.phone);
		const token = url.hash.slice(1);
		const pair = await phone.request("/pair", { token });
		expect(await pair.json()).toEqual({ ok: true });
		expect(gateway.status()).toMatchObject({ generation: invite.generation, paired: false });

		// The first authenticated projects read confirms the rotated pairing key.
		const projects = await phone.request("/mobile", { kind: "projects" });
		expect(projects.status).toBe(200);
		expect(await projects.json()).toEqual({ kind: "projects", projects: [] });
		expect(adapter.request).toHaveBeenCalledExactlyOnceWith({ kind: "projects" }, expect.any(Function), expect.any(String));
		const confirmed = gateway.status();
		expect(confirmed.paired).toBe(true);
		expect(confirmed.generation).not.toBe(invite.generation);

		gateway.revoke({ generation: confirmed.generation });
		await closed.promise;
		expect(gateway.status()).toMatchObject({ paired: false, enabled: true });
		await expect(phone.request("/mobile", { kind: "projects" })).rejects.toThrow("Pairing ended");
		await expect(phone.request("/pair", { token })).rejects.toThrow("Pairing ended");
		expect(adapter.request).toHaveBeenCalledTimes(1);
	} finally {
		phone.close();
		gateway.shutdown();
		await relay.close();
		vi.unstubAllGlobals();
	}
});

// Minimal asynchronous IndexedDB fixture. The saved value is a structured-cloned,
// nonextractable CryptoKey; a new transport instance reads it without the QR.
function stubIndexedDB() {
	const values = new Map();
	let created = false;
	const db = {
		createObjectStore(name) { expect(name).toBe("grant"); },
		close() {},
		transaction(name) {
			expect(name).toBe("grant");
			const tx = {
				error: null,
				objectStore() {
					return {
						get(key) {
							const result = { result: structuredClone(values.get(key)) };
							queueMicrotask(() => tx.oncomplete?.());
							return result;
						},
						put(value, key) {
							expect(value.key.extractable).toBe(false);
							values.set(key, structuredClone(value));
							queueMicrotask(() => tx.oncomplete?.());
							return { result: undefined };
						},
						delete(key) {
							values.delete(key);
							queueMicrotask(() => tx.oncomplete?.());
							return { result: undefined };
						},
					};
				},
			};
			return tx;
		},
	};
	vi.stubGlobal("indexedDB", {
		open() {
			const result = { result: db };
			queueMicrotask(() => {
				if (!created) { created = true; result.onupgradeneeded?.(); }
				result.onsuccess?.();
			});
			return result;
		},
	});
	return values;
}

it("reconnects a reloaded phone with its nonextractable device grant, and revocation blocks that same room", async () => {
	const config = { phone: "https://phone.invalid", relay: "https://relay.invalid" };
	const relay = createRelay(config.phone);
	const values = stubIndexedDB();
	const seen = [];
	const adapter = {
		request: vi.fn(async (request, assertCurrent, grantId) => {
			assertCurrent();
			seen.push([request.kind, grantId]);
			if (request.kind === "create") {
				// The command may have been accepted, but its response was lost.
				gateway.room.socket.terminate();
				return { kind: "mutation", projectId: request.projectId, projectToken: request.projectToken,
					operation: { operationId: request.operationId, status: "completed", outcomeCode: "completed" } };
			}
			return { kind: "projects", projects: [] };
		}),
	};
	function loopback(url) {
		const remote = new URL(url);
		expect(remote.origin).toBe("wss://relay.invalid");
		return `ws://127.0.0.1:${relay.server.address().port}${remote.pathname}`;
	}
	const gateway = new RelayGateway(adapter, config, (url, options) => new WebSocket(loopback(url), options));
	class BrowserSocket extends WebSocket {
		constructor(url) { super(loopback(url), { origin: config.phone }); }
	}
	let first;
	let reloaded;
	let revoked;
	try {
		relay.server.listen(0, "127.0.0.1");
		await once(relay.server, "listening");
		vi.stubGlobal("WebSocket", BrowserSocket);
		gateway.enable({ generation: gateway.status().generation });
		await vi.waitFor(() => expect(gateway.status().relayAvailable).toBe(true));
		expect(gateway.status()).toMatchObject({ enabled: true, origin: config.phone });
		expect(gateway.status()).not.toHaveProperty("projectId");
		expect(gateway.status()).not.toHaveProperty("port");
		const invite = await gateway.pair(gateway.status());
		first = createPhoneTransport(config.relay, () => {});
		await first.request("/pair", { token: new URL(invite.url).hash.slice(1) });
		expect((await (await first.request("/mobile", { kind: "projects" })).json()).projects).toEqual([]);
		expect(gateway.status().paired).toBe(true);
		const pairedGeneration = gateway.status().generation;
		const persisted = values.get("device");
		expect(persisted.key.extractable).toBe(false);
		expect(persisted.key.usages).toEqual(["deriveBits"]);
		await expect(first.request("/mobile", {
			kind: "create", projectId: "synthetic-project", projectToken: "synthetic-token",
			operationId: crypto.randomUUID(), taskId: crypto.randomUUID(), taskCreatedAt: Date.now(),
			expectedRevision: 0, prompt: "Synthetic task", title: null,
		})).rejects.toThrow();
		expect(seen.filter(([kind]) => kind === "create")).toHaveLength(1);
		first.close();
		reloaded = createPhoneTransport(config.relay, () => {});
		expect((await (await reloaded.request("/mobile", { kind: "projects" })).json()).projects).toEqual([]);
		expect(gateway.status()).toMatchObject({ paired: true, generation: pairedGeneration });
		expect(seen).toHaveLength(3);
		expect(seen[2][1]).toBe(seen[0][1]);
		expect(seen.filter(([kind]) => kind === "create")).toHaveLength(1);
		reloaded.close();
		gateway.revoke(gateway.status());
		revoked = createPhoneTransport(config.relay, () => {});
		await expect(revoked.request("/mobile", { kind: "projects" }, AbortSignal.timeout(750))).rejects.toThrow();
		expect(seen).toHaveLength(3);
		expect(gateway.status()).toMatchObject({ paired: false, enabled: true });
	} finally {
		first?.close();
		reloaded?.close();
		revoked?.close();
		gateway.shutdown();
		await relay.close();
		vi.unstubAllGlobals();
	}
});

it("accepts the largest multibyte mobile request through the phone and gateway, but rejects oversize frames", async () => {
	const config = { phone: "https://phone.invalid", relay: "https://relay.invalid" };
	const relay = createRelay(config.phone);
	const received = [];
	const adapter = {
		request: vi.fn(async (request, assertCurrent) => {
			assertCurrent();
			received.push(request);
			if (request.kind === "projects") return { kind: "projects", projects: [] };
			if (request.kind === "snapshot")
				return { kind: "error", code: received.length === 3 ? "revision_conflict" : "unavailable" };
			return {
				kind: "mutation", projectId: request.projectId, projectToken: request.projectToken,
				operation: { operationId: request.operationId, status: "completed", outcomeCode: "completed" },
			};
		}),
	};
	function loopback(url) {
		const remote = new URL(url);
		expect(remote.origin).toBe("wss://relay.invalid");
		return `ws://127.0.0.1:${relay.server.address().port}${remote.pathname}`;
	}
	const gateway = new RelayGateway(adapter, config, (url, options) => new WebSocket(loopback(url), options));
	const sent = [];
	class BrowserSocket extends WebSocket {
		constructor(url) { super(loopback(url), { origin: config.phone }); }
		send(data, ...args) {
			sent.push(data.byteLength);
			return super.send(data, ...args);
		}
	}
	let phone;
	try {
		relay.server.listen(0, "127.0.0.1");
		await once(relay.server, "listening");
		vi.stubGlobal("WebSocket", BrowserSocket);
		gateway.enable(gateway.status());
		await vi.waitFor(() => expect(gateway.status().relayAvailable).toBe(true));
		const invite = await gateway.pair(gateway.status());
		phone = createPhoneTransport(config.relay, () => {});
		await phone.request("/pair", { token: new URL(invite.url).hash.slice(1) });
		expect((await (await phone.request("/mobile", { kind: "projects" })).json()).projects).toEqual([]);

		const input = {
			kind: "input", projectId: "p", projectToken: "t", operationId: crypto.randomUUID(),
			taskId: "task", taskCreatedAt: 1, sessionInstanceId: "session", launchId: "launch",
			text: "", intent: "write",
		};
		const remaining = 6 * 1024 - Buffer.byteLength(JSON.stringify(input));
		input.text = "界".repeat(Math.floor(remaining / 3)) + "x".repeat(remaining % 3);
		expect(Buffer.byteLength(JSON.stringify(input))).toBe(6 * 1024);
		expect(input.text.length).toBeLessThanOrEqual(4096);
		const before = sent.length;
		const reply = await phone.request("/mobile", input);
		expect(reply.status).toBe(200);
		expect((await reply.json()).kind).toBe("mutation");
		expect(received.at(-1)).toEqual(input);
		expect(sent[before]).toBeGreaterThan(8192);
		expect(sent[before]).toBeLessThanOrEqual(12 * 1024);

		// The exact schema boundary rejects one extra byte without dispatch or losing the pairing.
		const invalid = await phone.request("/mobile", { ...input, text: `${input.text}x` });
		expect(invalid.status).toBe(400);
		expect(received).toHaveLength(2);
		for (const code of ["revision_conflict", "unavailable"]) {
			const domain = await phone.request("/mobile", { kind: "snapshot", projectId: "p", projectToken: "t" });
			expect(domain.status).toBe(200);
			expect(await domain.json()).toEqual({ kind: "error", code });
		}
		// An oversized encrypted envelope is refused before the phone sends it to the relay.
		const sentBeforeOversize = sent.length;
		await expect(phone.request("/mobile", { ...input, text: "界".repeat(4096) })).rejects.toThrow("Pairing ended");
		expect(sent).toHaveLength(sentBeforeOversize);
		expect(received).toHaveLength(4);
	} finally {
		phone?.close();
		gateway.shutdown();
		await relay.close();
		vi.unstubAllGlobals();
	}
});
