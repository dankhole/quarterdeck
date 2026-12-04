import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { type IncomingHttpHeaders, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CompanionGateway } from "../../../src/companion/gateway.js";

const origin = "https://phone.example.test";
const host = new URL(origin).host;
const config = {
	origin,
	port: 0,
	projectId: "saved",
	get generation() {
		return gateway.status().generation;
	},
};
const command = {
	kind: "stop",
	taskId: "task",
	operationId: "134d47f1-1281-4386-97d7-bcee4e64ab74",
	sessionInstanceId: "session",
};
const task = {
	id: "task",
	title: "Task",
	columnId: "in_progress",
	indicator: "running",
	state: "running",
	preview: null,
	sessionInstanceId: "session",
	canStart: false,
	canStop: true,
};
const snapshot = vi.fn(
	async (projectId: string): Promise<unknown> => ({
		projectName: projectId,
		repoPath: "private",
		tasks: [{ ...task, prompt: "private" }],
	}),
);
const action = vi.fn<ConstructorParameters<typeof CompanionGateway>[0]["action"]>(async () => ({
	ok: true,
	receipt: "private",
}));
let assetDirectory: string;
let gateway: CompanionGateway;
beforeAll(async () => {
	assetDirectory = await mkdtemp(join(tmpdir(), "companion-assets-"));
	gateway = new CompanionGateway({ snapshot, action }, assetDirectory);
	for (const name of ["index.html", "mobile.js", "mobile.css"])
		await writeFile(join(assetDirectory, name), `Synthetic companion asset: ${name}`);
});
afterAll(() => rm(assetDirectory, { recursive: true, force: true }));
afterEach(async () => {
	await gateway.shutdown();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

function send(path: string, body?: unknown, headers: Record<string, string> = {}) {
	const data = body === undefined ? undefined : JSON.stringify(body);
	return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
		const req = request(
			{
				hostname: "127.0.0.1",
				port: gateway.status().port ?? 0,
				path,
				method: data ? "POST" : "GET",
				agent: false,
				headers: { host, ...(data ? { origin, "Content-Type": "application/json" } : {}), ...headers },
			},
			(res) => {
				let text = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					text += chunk;
				});
				res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
			},
		);
		req.on("error", reject);
		req.end(data);
	});
}
function newInvite() {
	const invite = gateway.pair(gateway.status());
	expect(invite.generation).toBe(gateway.status().generation);
	return new URLSearchParams(new URL(invite.url).hash.slice(1)).get("pair");
}
async function pair() {
	const token = newInvite();
	const res = await send("/pair", { token });
	expect(res.status).toBe(200);
	const setCookie = res.headers["set-cookie"]?.[0] ?? "";
	for (const flag of ["__Host-", "Path=/", "Secure", "HttpOnly", "SameSite=Strict", "Max-Age=86400"])
		expect(setCookie).toContain(flag);
	expect(setCookie).not.toContain("Domain=");
	return { token, cookie: setCookie.split(";")[0] ?? "" };
}

describe("isolated companion HTTP gateway", () => {
	it("reads the current asset on each GET and rejects missing files and traversal", async () => {
		await gateway.enable(config);
		const { cookie } = await pair();
		const pairedStatus = gateway.status();
		const path = join(assetDirectory, "mobile.css");
		try {
			await writeFile(path, "first");
			expect((await send("/mobile.css")).body).toBe("first");
			await writeFile(path, "second");
			expect((await send("/mobile.css")).body).toBe("second");
			expect(gateway.status()).toEqual(pairedStatus);
			expect((await send("/tasks", undefined, { cookie })).status).toBe(200);
			expect((await send("/../companion-assets/mobile.css")).status).toBe(404);
			await rm(path);
			expect(await send("/mobile.css")).toMatchObject({
				status: 500,
				body: JSON.stringify({ error: "Request rejected" }),
			});
		} finally {
			await writeFile(path, "Synthetic companion asset: mobile.css");
		}
	});
	it("starts disabled, serves only the narrow assets and requires the exact configured authority", async () => {
		expect(gateway.status()).toEqual({
			generation: expect.any(String),
			enabled: false,
			origin: null,
			port: null,
			projectId: null,
			paired: false,
		});
		expect(() => gateway.pair(gateway.status())).toThrow();
		for (const bad of ["http://phone.example.test", `${origin}/path`, "https://user@phone.example.test"])
			await expect(gateway.enable({ ...config, origin: bad })).rejects.toThrow();
		for (const port of [-1, 80, 1.5, 65536]) await expect(gateway.enable({ ...config, port })).rejects.toThrow();
		await gateway.enable(config);
		for (const path of ["/", "/mobile.js", "/mobile.css"]) {
			const res = await send(path);
			expect(res.status).toBe(200);
			expect(res.body.length).toBeGreaterThan(20);
			expect(res.headers["content-security-policy"]).toContain("script-src 'self'");
			expect(res.headers["cache-control"]).toBe("no-store");
			expect(res.headers["access-control-allow-origin"]).toBeUndefined();
		}
		expect((await send("/", undefined, { host: "localhost", "X-Forwarded-Host": host })).status).toBe(403);
		expect((await send("/tasks")).status).toBe(401);
		expect((await send("/api/trpc")).status).toBe(404);
	});
	it("requires one-use, expiring invites and a current phone cookie for scoped actions", async () => {
		await gateway.enable(config);
		const expired = newInvite();
		const now = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(now + 120001);
		expect((await send("/pair", { token: expired })).status).toBe(403);
		clock.mockRestore();
		const { cookie, token } = await pair();
		expect((await send("/pair", { token })).status).toBe(403);
		expect(gateway.status().paired).toBe(true);
		expect(JSON.parse((await send("/tasks", undefined, { cookie })).body)).toEqual({
			projectName: "saved",
			tasks: [task],
		});
		for (const invalid of [
			{ ...command, projectId: "other" },
			{ ...command, kind: "trash" },
			{ ...command, operationId: "not-a-uuid" },
			{ ...command, sessionInstanceId: undefined },
		])
			expect((await send("/action", invalid, { cookie })).status).toBe(400);
		expect((await send("/action", command, { cookie, origin: "null", "X-Forwarded-Host": host })).status).toBe(403);
		expect((await send("/action", command, { cookie, "Content-Type": "text/plain" })).status).toBe(415);
		expect((await send("/action", { x: "x".repeat(4096) }, { cookie })).status).toBe(413);
		expect(action).not.toHaveBeenCalled();
		const result = await send("/action", command, { cookie });
		expect(result.status).toBe(200);
		expect(JSON.parse(result.body)).toEqual({ ok: true });
		expect(action).toHaveBeenCalledWith("saved", command, expect.any(Function));
		action.mockRejectedValueOnce(new Error("private stale task details"));
		const stale = await send("/action", command, { cookie });
		expect(stale.status).toBe(409);
		expect(stale.body).not.toContain("private");
		gateway.revoke(gateway.status());
		expect((await send("/action", command, { cookie })).status).toBe(401);
	});
	it("rejects unlisted column or indicator values rather than exposing adapter data", async () => {
		await gateway.enable(config);
		const { cookie } = await pair();
		for (const field of [{ columnId: "trash" }, { indicator: "private detail" }]) {
			snapshot.mockResolvedValueOnce({ projectName: "saved", tasks: [{ ...task, ...field }] });
			const res = await send("/tasks", undefined, { cookie });
			expect(res.status).toBe(500);
			expect(res.body).not.toContain("private detail");
		}
	});
	it("blocks action admission when the phone expires while the adapter is preparing the operation", async () => {
		await gateway.enable(config);
		const { cookie } = await pair();
		let entered!: () => void;
		let resume!: () => void;
		const preparing = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const ready = new Promise<void>((resolve) => {
			resume = resolve;
		});
		const effect = vi.fn();
		action.mockImplementationOnce(async (_id, _command, assertCurrent) => {
			entered();
			await ready;
			assertCurrent();
			effect();
			return { ok: true };
		});
		const pending = send("/action", command, { cookie });
		await preparing;
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_400_000);
		resume();
		expect((await pending).status).toBe(409);
		expect(effect).not.toHaveBeenCalled();
	});
	it.each(["expiry", "revocation"])(
		"does not return an in-flight snapshot after %s or reuse credentials after switching projects",
		async (reason) => {
			await gateway.enable(config);
			const { cookie } = await pair();
			let finish!: () => void;
			let started!: () => void;
			const waiting = new Promise<void>((resolve) => {
				started = resolve;
			});
			snapshot.mockImplementationOnce(async () => {
				started();
				await new Promise<void>((r) => {
					finish = r;
				});
				return { projectId: "private", tasks: [] };
			});
			const pending = send("/tasks", undefined, { cookie });
			await waiting;
			if (reason === "expiry") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_400_000);
			else gateway.revoke(gateway.status());
			finish();
			const res = await pending;
			expect(res.status).toBe(403);
			expect(res.body).not.toContain("private");
			expect(gateway.status().paired).toBe(false);
			expect((await send("/tasks", undefined, { cookie })).status).toBe(401);
			const phone = await pair();
			await gateway.enable({ ...config, projectId: "other" });
			expect((await send("/action", command, { cookie: phone.cookie })).status).toBe(401);
			const oldInvite = newInvite();
			await gateway.enable(config);
			expect((await send("/pair", { token: oldInvite })).status).toBe(403);
			expect(action).not.toHaveBeenCalled();
		},
	);
	it("rejects stale desktop intent without affecting the selected project, outstanding invite or current phone", async () => {
		const initial = gateway.status();
		const enable = gateway.enable({ ...config, generation: initial.generation });
		const staleSwitch = gateway.enable({ ...config, projectId: "other", generation: initial.generation });
		const enabled = await enable;
		await expect(staleSwitch).rejects.toThrow(/refresh/i);
		const token = newInvite();
		const issued = gateway.status();
		expect(issued.generation).not.toBe(enabled.generation);
		expect(() => gateway.pair(enabled)).toThrow(/refresh/i);
		const redeemed = await send("/pair", { token });
		expect(redeemed.status).toBe(200);
		const paired = gateway.status();
		expect(paired.generation).not.toBe(issued.generation);
		expect(() => gateway.revoke(issued)).toThrow(/refresh/i);
		await expect(gateway.disable(issued)).rejects.toThrow(/refresh/i);
		await expect(gateway.enable({ ...config, generation: issued.generation })).rejects.toThrow(/refresh/i);
		expect(gateway.status()).toEqual(paired);
		gateway.revoke(paired);
		const revoked = gateway.status();
		expect(revoked.generation).not.toBe(paired.generation);
		await gateway.disable(revoked);
		expect(gateway.status().generation).not.toBe(revoked.generation);
	});
	it("bounds pairing attempts independently of forwarded identity", async () => {
		await gateway.enable(config);
		for (let n = 0; n < 12; n++)
			expect((await send("/pair", { token: "bad" }, { "X-Forwarded-For": String(n) })).status).toBe(403);
		expect((await send("/pair", { token: newInvite() })).status).toBe(429);
	});
});
