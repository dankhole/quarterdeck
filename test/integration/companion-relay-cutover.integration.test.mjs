import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createRelay } from "../../relay/relay.js";
import { createPhoneTransport } from "../../src/companion/phone-transport.ts";
import { RelayGateway } from "../../src/companion/relay-gateway.ts";

it("resumes an unexpired phone grant after a stop-before-start relay replacement", async () => {
	const config = { phone: "https://phone.invalid", relay: "https://relay.invalid" };
	let activeRelay = createRelay(config.phone);
	let port;
	const traffic = [];
	const dial = (url, options) => {
		const remote = new URL(url);
		expect(remote.origin).toBe("wss://relay.invalid");
		return new WebSocket(`ws://127.0.0.1:${port}${remote.pathname}`, options);
	};
	const gateway = new RelayGateway({
		request: async (request, assertCurrent, grant) => {
			assertCurrent();
			traffic.push({ kind: request.kind, grant });
			return { kind: "projects", projects: [] };
		},
	}, config, dial);
	const disconnected = Promise.withResolvers();
	const phone = createPhoneTransport(config.relay, { onClose: disconnected.resolve });
	vi.stubGlobal("WebSocket", class BrowserSocket extends WebSocket {
		constructor(url) {
			const remote = new URL(url);
			if (remote.origin !== "wss://relay.invalid") throw new Error("Unexpected phone relay");
			super(`ws://127.0.0.1:${port}${remote.pathname}`, { origin: config.phone });
		}
	});
	try {
		activeRelay.server.listen(0, "127.0.0.1");
		await once(activeRelay.server, "listening");
		port = activeRelay.server.address().port;
		gateway.enable(gateway.status());
		await vi.waitFor(() => expect(gateway.status().relayAvailable).toBe(true), { timeout: 3000 });
		const invite = await gateway.pair(gateway.status());
		await phone.request("/pair", { token: new URL(invite.url).hash.slice(1) });
		await phone.request("/mobile", { kind: "projects" });
		const { generation } = gateway.status();
		expect(gateway.status().paired).toBe(true);
		expect(traffic).toHaveLength(1);

		// Stop the old relay before bringing up the replacement on the same address.
		await activeRelay.close();
		activeRelay = null;
		await disconnected.promise;
		expect(gateway.status()).toMatchObject({ paired: true, relayAvailable: false });
		await expect(phone.request("/mobile", { kind: "create" })).rejects.toThrow();
		expect(traffic).toHaveLength(1);
		activeRelay = createRelay(config.phone);
		activeRelay.server.listen(port, "127.0.0.1");
		await once(activeRelay.server, "listening");

		const response = await phone.request("/mobile", { kind: "projects" });
		expect(await response.json()).toEqual({ kind: "projects", projects: [] });
		expect(traffic).toEqual([traffic[0], traffic[0]]);
		expect(gateway.status()).toMatchObject({ paired: true, generation });
	} finally {
		phone.close();
		gateway.shutdown();
		await activeRelay?.close();
		vi.unstubAllGlobals();
	}
});
