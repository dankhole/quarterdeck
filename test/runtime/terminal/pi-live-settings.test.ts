import { once } from "node:events";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PI_LIVE_SETTINGS_ENV, PiLiveSettingsRegistry } from "../../../src/terminal/pi-live-settings";
// @ts-expect-error The native extension is a bundled JavaScript entry point.
import { activatePiLiveSettings } from "../../../src/terminal/pi-live-settings.runtime.js";

const target = {
	projectId: "project",
	projectPath: "/fixture",
	taskId: "task",
	sessionInstanceId: "launch",
	resumeSessionId: "session",
	agentId: "pi",
};
const expected = { agentId: "pi", provider: "fixture", model: "first", thinking: "low" } as const;
const choice = { ...expected, model: "second", thinking: "high" };
const registry = new PiLiveSettingsRegistry();
afterEach(() => {
	registry.close();
	vi.unstubAllEnvs();
});

async function prepare() {
	const launch = await registry.prepare(target);
	if (!launch) throw new Error("Missing launch");
	const { port, token, serverToken } = JSON.parse(launch.env) as { port: number; token: string; serverToken: string };
	const connect = () => createConnection({ host: "127.0.0.1", port });
	async function register() {
		const socket = connect();
		const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
		const read = async (): Promise<Record<string, unknown>> => {
			const frame = await lines.next();
			if (frame.done) throw new Error("Unexpected disconnect");
			return JSON.parse(frame.value);
		};
		socket.write(`${JSON.stringify({ token })}\n`);
		const hello = await read();
		expect(hello.serverToken === serverToken).toBe(true);
		return { read, socket };
	}
	return { register, connect, close: launch.close };
}

describe("private Pi launch settings channel", () => {
	it("round trips the managed extension without replacing the native conversation", async () => {
		const launch = await registry.prepare(target);
		if (!launch) throw new Error("Missing launch");
		vi.stubEnv(PI_LIVE_SETTINGS_ENV, launch.env);
		const hooks = new Map<string, (event: object, context: object) => void>();
		let thinking: string = expected.thinking;
		const ctx = {
			model: { provider: "fixture", id: "first" },
			modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
			isIdle: () => true,
			hasPendingMessages: () => false,
			scopedModels: [],
			sessionManager: { getSessionId: () => target.resumeSessionId },
		};
		const setModel = vi.fn(async (model: typeof ctx.model) => {
			ctx.model = model;
			return true;
		});
		activatePiLiveSettings({
			on: hooks.set.bind(hooks),
			setModel,
			getThinkingLevel: () => thinking,
			setThinkingLevel: (next: string) => {
				thinking = next;
			},
		});
		expect(process.env[PI_LIVE_SETTINGS_ENV]).toBeUndefined();
		hooks.get("session_start")?.({}, ctx);
		const guard = vi.fn();
		await vi.waitFor(async () =>
			expect(await registry.control(target, undefined, guard)).toEqual({ status: "ready", current: expected }),
		);
		expect(await registry.control(target, { expected, choice }, guard)).toEqual({ status: "ready", current: choice });
		expect(await registry.control(target, undefined, guard)).toEqual({ status: "ready", current: choice });
		expect(await registry.control(target, { expected, choice }, guard)).toEqual({ status: "rejected" });
		expect(setModel).toHaveBeenCalledOnce();
		hooks.get("session_shutdown")?.({}, ctx);
		await vi.waitFor(async () =>
			expect(await registry.control(target, undefined, guard)).toEqual({ status: "unsupported" }),
		);
	});
	it("requires both launch identity and native acknowledgements, without following a replacement", async () => {
		const { register, connect, close } = await prepare();
		const wrong = connect();
		wrong.write('{"token":"other"}\n');
		await once(wrong, "close");
		const { read, socket } = await register();
		const guard = vi.fn();
		for (const field of ["projectId", "taskId", "sessionInstanceId", "agentId"]) {
			expect(await registry.control({ ...target, [field]: "other" }, undefined, guard)).toEqual({
				status: "unsupported",
			});
		}
		expect(guard).not.toHaveBeenCalled();
		await expect(
			registry.control(target, { expected, choice }, () => {
				throw new Error("revoked");
			}),
		).rejects.toThrow("revoked");
		const readResult = registry.control(target, undefined, guard);
		const query = await read();
		expect(query).toEqual({ id: expect.any(String), resumeSessionId: "session" });
		expect(await registry.control(target, { expected, choice }, guard)).toEqual({ status: "busy" });
		expect(guard).toHaveBeenCalledTimes(1);
		const frame = JSON.stringify({ id: query.id, status: "ready", current: expected });
		socket.write(frame.slice(0, 8));
		socket.write(`${frame.slice(8)}\n`);
		expect(await readResult).toEqual({ status: "ready", current: expected });
		const change = registry.control(target, { expected, choice }, guard);
		const command = await read();
		expect(command).toEqual({ id: expect.any(String), resumeSessionId: "session", change: { expected, choice } });
		expect(command.id).not.toBe(query.id);
		socket.write(`${JSON.stringify({ id: command.id, status: "ready", current: choice })}\n`);
		expect(await change).toEqual({ status: "ready", current: choice });
		close();
		expect(await registry.control(target, undefined, guard)).toEqual({ status: "unsupported" });
	});

	it.each(["wrong id", "bad frame", "oversized", "disconnect", "shutdown"])(
		"returns unknown on %s and retires the channel",
		async (reason) => {
			const { register } = await prepare();
			const { socket, read } = await register();
			const result = registry.control(target, { expected, choice }, vi.fn());
			await read();
			if (reason === "shutdown") registry.close();
			else if (reason === "disconnect") socket.destroy();
			else if (reason === "oversized") socket.write("x".repeat(8193));
			else if (reason === "bad frame") socket.write("not-json\n");
			else
				socket.write(
					`${JSON.stringify({ id: "d59fc7aa-1abe-40cb-8b47-ed61250c97d5", status: "ready", current: choice })}\n`,
				);
			expect(await result).toEqual({ status: "unknown" });
			expect(await registry.control(target, undefined, vi.fn())).toEqual({ status: "unsupported" });
		},
	);
});
