import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createRelay } from "../../relay/relay.js";
import { createPhoneTransport } from "../../src/companion/phone-transport.ts";
import { RelayGateway } from "../../src/companion/relay-gateway.ts";

it("pairs a phone through the relay, confirms the rotated key, and closes access on desktop revocation", async () => {
	const config = { phone: "https://phone.invalid", relay: "https://relay.invalid" };
	const relay = createRelay(config.phone);
	const projectId = "synthetic-project";
	const task = {
		id: "synthetic-task",
		title: "Relay check",
		columnId: "in_progress",
		indicator: "idle",
		state: "idle",
		preview: null,
		sessionInstanceId: null,
		canStart: true,
		canStop: false,
	};
	const snapshot = { projectName: "Relay fixture", tasks: [task] };
	const adapter = {
		snapshot: vi.fn(async () => snapshot),
		action: vi.fn(async (_project, _command, checkAdmission) => {
			checkAdmission();
			return { ok: true };
		}),
	};
	// Only the test socket dials plaintext. Both production callers must still request WSS.
	function loopback(url) {
		const remote = new URL(url);
		expect(remote.origin).toBe("wss://relay.invalid");
		return `ws://127.0.0.1:${relay.server.address().port}${remote.pathname}${remote.search}`;
	}
	const gateway = new RelayGateway(adapter, config, (url) => new WebSocket(loopback(url)));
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
		gateway.enable({ projectId, generation: gateway.status().generation });
		const invite = await gateway.pair({ generation: gateway.status().generation });
		const url = new URL(invite.url);
		expect(url.origin).toBe(config.phone);
		const token = url.hash.slice(1);
		const pair = await phone.request("/pair", { token });
		expect(await pair.json()).toEqual({ ok: true });
		expect(gateway.status()).toMatchObject({ generation: invite.generation, paired: false });

		// /tasks only confirms once the phone has consumed the rotated key from /pair.
		const tasks = await phone.request("/tasks");
		expect(tasks.status).toBe(200);
		expect(await tasks.json()).toEqual(snapshot);
		expect(adapter.snapshot).toHaveBeenCalledExactlyOnceWith(projectId);
		const confirmed = gateway.status();
		expect(confirmed.paired).toBe(true);
		expect(confirmed.generation).not.toBe(invite.generation);
		const command = { taskId: task.id, kind: "start", sessionInstanceId: null, operationId: crypto.randomUUID() };
		const action = await phone.request("/action", command);
		expect(action.status).toBe(200);
		expect(await action.json()).toEqual({ ok: true });
		expect(adapter.action).toHaveBeenCalledExactlyOnceWith(projectId, command, expect.any(Function));

		gateway.revoke({ generation: confirmed.generation });
		await closed.promise;
		expect(gateway.status()).toMatchObject({ paired: false, enabled: true });
		await expect(phone.request("/action", command)).rejects.toThrow("Pairing ended");
		await expect(phone.request("/pair", { token })).rejects.toThrow("Pairing ended");
		expect(adapter.action).toHaveBeenCalledTimes(1);
	} finally {
		phone.close();
		gateway.shutdown();
		await relay.close();
		vi.unstubAllGlobals();
	}
});
