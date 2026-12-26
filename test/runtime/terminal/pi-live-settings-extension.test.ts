import { readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openLiveSettingsPeer } from "../../../src/terminal/live-settings-wire.js";
// @ts-expect-error: the launch-scoped JavaScript asset has no standalone declaration file.
import { activatePiLiveSettings } from "../../../src/terminal/pi-live-settings.runtime.js";

const ENV_NAME = "QUARTERDECK_PI_LIVE_SETTINGS";
const token = "client-token-012345678901234567890123";
const serverToken = "server-token-012345678901234567890123";
const original = process.env[ENV_NAME];

type Value = { agentId: "pi"; provider: string; model: string; thinking: string };
const initial = (): Value => ({ agentId: "pi", provider: "synthetic", model: "first", thinking: "low" });
const second = (): Value => ({ agentId: "pi", provider: "synthetic", model: "second", thinking: "high" });

interface Fixture {
	close(): Promise<void>;
	peer(): ReturnType<typeof openLiveSettingsPeer>;
	messages: unknown[];
	isDisconnected(): boolean;
	connectionCount(): number;
	ctx: {
		model: { provider: string; id: string };
		scopedModels: Array<{ model: { provider: string; id: string }; thinkingLevel?: string }>;
		modelRegistry: { find: (provider: string, id: string) => { provider: string; id: string } | undefined };
		sessionManager: { getSessionId: () => string };
		isIdle: () => boolean;
		hasPendingMessages: () => boolean;
	};
	pi: {
		setModel: ReturnType<typeof vi.fn>;
		setThinkingLevel: ReturnType<typeof vi.fn>;
	};
	setIdle(idle: boolean): void;
	setSessionId(id: string): void;
	setPending(pending: boolean): void;
	shutdown(): void;
	startAgain(): void;
	waitForMessages(count: number): Promise<void>;
}

const fixtures: Fixture[] = [];
afterEach(async () => {
	for (const fixture of fixtures.splice(0)) await fixture.close();
	if (original === undefined) delete process.env[ENV_NAME];
	else process.env[ENV_NAME] = original;
});

async function fixture(authenticate = true): Promise<Fixture> {
	const sockets: Socket[] = [];
	let serverPeer: ReturnType<typeof openLiveSettingsPeer> | undefined;
	const messages: unknown[] = [];
	const server = createServer((socket) => {
		sockets.push(socket);
		serverPeer = openLiveSettingsPeer(socket, (message) => {
			messages.push(message);
		});
	});
	server.listen(0, "127.0.0.1");
	await new Promise<void>((resolve) => server.once("listening", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No loopback port");
	let idle = true;
	let pending = false;
	let sessionId = "pi-session-1";
	let thinking = "low";
	const ctx = {
		model: { provider: "synthetic", id: "first" },
		scopedModels: [] as Array<{ model: { provider: string; id: string }; thinkingLevel?: string }>,
		modelRegistry: {
			find: (provider: string, id: string) =>
				provider === "synthetic" && ["first", "second"].includes(id) ? { provider, id } : undefined,
		},
		sessionManager: { getSessionId: () => sessionId },
		isIdle: () => idle,
		hasPendingMessages: () => pending,
	};
	const handlers = new Map<string, (event: unknown, context: typeof ctx) => unknown>();
	const pi = {
		on: (event: string, handler: (event: unknown, context: typeof ctx) => unknown) => handlers.set(event, handler),
		getThinkingLevel: () => thinking,
		setModel: vi.fn(async (model: { provider: string; id: string }) => {
			ctx.model = model;
			thinking = "low"; // Native model selection can reset the effective thinking level.
			return true;
		}),
		setThinkingLevel: vi.fn((level: string) => {
			thinking = level;
		}),
	};
	process.env[ENV_NAME] = JSON.stringify({ port: address.port, token, serverToken });
	activatePiLiveSettings(pi);
	expect(process.env[ENV_NAME]).toBeUndefined();
	handlers.get("session_start")?.({}, ctx);
	await vi.waitFor(() => expect(messages).toEqual([{ token }]));
	if (authenticate) serverPeer?.send({ serverToken });
	const result: Fixture = {
		messages,
		ctx,
		isDisconnected: () => sockets.at(-1)?.destroyed ?? true,
		connectionCount: () => sockets.length,
		pi,
		peer: () => {
			if (!serverPeer) throw new Error("No peer");
			return serverPeer;
		},
		setIdle: (next) => {
			idle = next;
		},
		setPending: (next) => {
			pending = next;
		},
		setSessionId: (next) => {
			sessionId = next;
		},
		shutdown: () => {
			handlers.get("session_shutdown")?.({}, ctx);
		},
		startAgain: () => {
			handlers.get("session_start")?.({}, ctx);
		},
		waitForMessages: async (count) => {
			await vi.waitFor(() => expect(messages).toHaveLength(count));
		},
		close: async () => {
			handlers.get("session_shutdown")?.({}, ctx);
			serverPeer?.close();
			for (const socket of sockets) socket.destroy();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
	fixtures.push(result);
	return result;
}

function command(id: string, expected = initial(), choice = second()) {
	return { id, resumeSessionId: "pi-session-1", change: { expected, choice } };
}

async function reply(f: Fixture, request: object) {
	const expectedCount = f.messages.length + 1;
	f.peer().send(request);
	await f.waitForMessages(expectedCount);
	return f.messages.at(-1);
}

describe("managed Pi live-settings client (synthetic socket and Pi API)", () => {
	it("is activated by the managed lifecycle asset", () => {
		const source = readFileSync(
			new URL("../../../src/terminal/pi-lifecycle-extension.runtime.js", import.meta.url),
			"utf8",
		);
		expect(source).toContain('import { activatePiLiveSettings } from "./pi-live-settings.runtime.js"');
		expect(source).toContain("activatePiLiveSettings(pi);");
	});

	it("consumes malformed or non-independent launch capabilities without enabling a connection", () => {
		const on = vi.fn();
		process.env[ENV_NAME] = JSON.stringify({ port: 1234, token, serverToken: token });
		activatePiLiveSettings({ on });
		expect(process.env[ENV_NAME]).toBeUndefined();
		expect(on).not.toHaveBeenCalled();
	});

	it("requires independent server proof before any command; never transmits serverToken", async () => {
		const f = await fixture(false);
		f.peer().send({ serverToken: "wrong-server-token-0123456789012" });
		await vi.waitFor(() => expect(f.isDisconnected()).toBe(true));
		f.peer().send({ serverToken });
		expect(f.messages).toEqual([{ token }]);
		expect(f.pi.setModel).not.toHaveBeenCalled();
		expect(JSON.stringify(f.messages)).not.toContain(serverToken);
	});

	it("rejects a command sent in place of the first server proof", async () => {
		const f = await fixture(false);
		f.peer().send(command("before-proof"));
		await vi.waitFor(() => expect(f.isDisconnected()).toBe(true));
		expect(f.messages).toEqual([{ token }]);
		expect(f.pi.setModel).not.toHaveBeenCalled();
	});

	it("rejects a first server message with correct proof plus extra data", async () => {
		const f = await fixture(false);
		f.peer().send({ serverToken, ...command("smuggled") });
		await vi.waitFor(() => expect(f.isDisconnected()).toBe(true));
		expect(f.messages).toEqual([{ token }]);
	});

	it("reports only effective native readback, keeps session and defaults, and rejects duplicate commands", async () => {
		const f = await fixture();
		expect(await reply(f, { id: "read", resumeSessionId: "pi-session-1" })).toEqual({
			id: "read",
			status: "ready",
			current: initial(),
		});
		expect(await reply(f, command("change"))).toEqual({ id: "change", status: "ready", current: second() });
		expect(f.pi.setModel).toHaveBeenCalledOnce();
		expect(f.pi.setThinkingLevel).toHaveBeenCalledWith("high");
		expect(f.ctx.sessionManager.getSessionId()).toBe("pi-session-1");
		f.peer().send(command("change"));
		await vi.waitFor(() => expect(f.pi.setModel).toHaveBeenCalledOnce());
	});

	it("rejects stale identities, mismatched expectations and out-of-scope or unknown models", async () => {
		const f = await fixture();
		expect(await reply(f, { id: "no-session" })).toEqual({ id: "no-session", status: "rejected" });
		expect(
			await reply(f, {
				...command("bad-choice"),
				change: { expected: initial(), choice: { ...second(), agentId: "codex" } },
			}),
		).toEqual({
			id: "bad-choice",
			status: "rejected",
		});
		expect(await reply(f, { ...command("wrong-session"), resumeSessionId: "other" })).toEqual({
			id: "wrong-session",
			status: "rejected",
		});
		expect(await reply(f, command("wrong-expected", second()))).toEqual({
			id: "wrong-expected",
			status: "rejected",
			current: initial(),
		});
		f.ctx.scopedModels = [{ model: { provider: "synthetic", id: "first" } }];
		expect(await reply(f, command("not-scoped"))).toEqual({
			id: "not-scoped",
			status: "rejected",
			current: initial(),
		});
		f.ctx.scopedModels = [{ model: { provider: "synthetic", id: "second" }, thinkingLevel: "low" }];
		expect(await reply(f, command("pinned-level"))).toEqual({
			id: "pinned-level",
			status: "rejected",
			current: initial(),
		});
		f.ctx.scopedModels = [];
		f.setSessionId("pi-session-2");
		expect(await reply(f, command("old-session-after-switch"))).toEqual({
			id: "old-session-after-switch",
			status: "rejected",
		});
		f.setSessionId("pi-session-1");
		expect(await reply(f, command("unknown-model", initial(), { ...second(), model: "missing" }))).toEqual({
			id: "unknown-model",
			status: "rejected",
			current: initial(),
		});
		expect(f.pi.setModel).not.toHaveBeenCalled();
	});

	it("does not change a busy or queued Pi session", async () => {
		const f = await fixture();
		f.setIdle(false);
		expect(await reply(f, command("working"))).toEqual({ id: "working", status: "busy", current: initial() });
		f.setIdle(true);
		f.setPending(true);
		expect(await reply(f, command("queued"))).toEqual({ id: "queued", status: "busy", current: initial() });
		expect(f.pi.setModel).not.toHaveBeenCalled();
	});

	it("does not set thinking on a different model selected during a native switch", async () => {
		const f = await fixture();
		f.pi.setModel.mockImplementationOnce(async () => {
			f.ctx.model = { provider: "synthetic", id: "third" };
			return true;
		});
		expect(await reply(f, command("changed"))).toMatchObject({ status: "unknown" });
		expect(f.pi.setThinkingLevel).not.toHaveBeenCalled();
	});

	it("reports auth errors and partially applied settings as unknown", async () => {
		const f = await fixture();
		f.pi.setModel.mockRejectedValueOnce(new Error("synthetic auth error"));
		expect(await reply(f, command("auth"))).toEqual({ id: "auth", status: "unknown", current: initial() });
		f.pi.setThinkingLevel.mockImplementationOnce(() => {
			/* Native clamp leaves low effective. */
		});
		expect(await reply(f, command("clamped"))).toEqual({
			id: "clamped",
			status: "unknown",
			current: { ...second(), thinking: "low" },
		});
	});

	it("drops control on disconnect instead of reconnecting or applying later commands", async () => {
		const f = await fixture();
		f.peer().close();
		await vi.waitFor(() => expect(f.isDisconnected()).toBe(true));
		f.peer().send(command("after-close"));
		expect(f.messages).toEqual([{ token }]);
		expect(f.pi.setModel).not.toHaveBeenCalled();
		expect(f.connectionCount()).toBe(1);
	});

	it("fails closed on disconnect and replacement, without reconnect or a delayed acknowledgement", async () => {
		const f = await fixture();
		let finish!: (value: boolean) => void;
		f.pi.setModel.mockImplementationOnce(async (model: { provider: string; id: string }) => {
			await new Promise<boolean>((resolve) => {
				finish = resolve;
			});
			f.ctx.model = model;
			return true;
		});
		f.peer().send(command("in-flight"));
		await vi.waitFor(() => expect(f.pi.setModel).toHaveBeenCalledOnce());
		f.shutdown();
		await vi.waitFor(() => expect(f.isDisconnected()).toBe(true));
		f.startAgain();
		finish(true);
		await Promise.resolve();
		expect(f.connectionCount()).toBe(1);
		expect(f.messages).toHaveLength(1);
		expect(f.pi.setThinkingLevel).not.toHaveBeenCalled();
	});
});
