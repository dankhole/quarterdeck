import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	OwnedCodexAppServerTransport,
	SpawnCodexAppServerTransportOptions,
} from "../../../src/execution/codex-app-server-client";
import { type CodexAccountQuotaInput, CodexAccountQuotaService } from "../../../src/usage/codex-account-quota";
import { captureCodexAccountQuotaLaunchContext } from "../../../src/usage/codex-quota-launch";

const start = 1_800_000_000_000;
const account = (email = "test-identity@example.invalid", workspaceId = "workspace-a") => ({
	requiresOpenaiAuth: true,
	account: { type: "chatgpt", email, planType: "plus", workspaceId },
});
const windows = (usedPercent = 25) => ({
	rateLimitsByLimitId: {
		"narrow-model": { limitId: "narrow-model", primary: { usedPercent: 99 } },
		codex: {
			limitId: "codex",
			primary: { usedPercent, windowDurationMins: 300, resetsAt: start / 1_000 + 120 },
			secondary: { usedPercent: 0 },
		},
	},
});

const unavailable = { state: "unavailable", observedAt: null, windows: [] };

type RpcRequest = { method: string; id?: number; params?: unknown };
interface FakeOptions {
	codexHome?: string;
	account?: () => unknown;
	limitResult?: () => unknown | Promise<unknown>;
	config?: () => Record<string, unknown>;
	hangInitialize?: boolean;
	reap?: Promise<void>;
}
function fakeAppServer(options: FakeOptions = {}) {
	const requests: RpcRequest[] = [];
	const reaps = vi.fn(() => options.reap ?? Promise.resolve());
	const stop = vi.fn();
	const spawnTransport = vi.fn((spawn: SpawnCodexAppServerTransportOptions): OwnedCodexAppServerTransport => {
		const messages = new Set<(message: unknown) => void>();
		const exits = new Set<(event: { exitCode: number | null; signal: NodeJS.Signals | null }) => void>();
		const send = (message: unknown) => {
			for (const listener of messages) listener(message);
		};
		return {
			pid: 123,
			write(message) {
				const request = message as RpcRequest;
				requests.push(request);
				if (request.id === undefined) return;
				queueMicrotask(async () => {
					let result: unknown;
					switch (request.method) {
						case "initialize":
							if (options.hangInitialize) return;
							result = {
								userAgent: "synthetic",
								codexHome: options.codexHome ?? spawn.env.CODEX_HOME,
								platformFamily: "unix",
								platformOs: "test",
							};
							break;
						case "config/read":
							result = {
								config: options.config?.() ?? { cli_auth_credentials_store: "file" },
								origins: {},
								layers: null,
							};
							break;
						case "account/read":
							result = options.account ? options.account() : account();
							break;
						case "account/rateLimits/read":
							try {
								result = options.limitResult ? await options.limitResult() : windows();
							} catch {
								send({ id: request.id, error: { code: 503, message: "DO NOT REPORT: private provider data" } });
								return;
							}
							break;
						default:
							send({ id: request.id, error: { code: -32601, message: "Unknown synthetic method" } });
							return;
					}
					send({ id: request.id, result });
				});
			},
			onMessage(listener) {
				messages.add(listener);
				return () => messages.delete(listener);
			},
			onExit(listener) {
				exits.add(listener);
				return () => exits.delete(listener);
			},
			requestStop() {
				stop();
				for (const listener of exits) listener({ exitCode: null, signal: "SIGTERM" });
			},
			waitForExit: async () => true,
			stopAndReap: reaps,
		};
	});
	return { spawnTransport, requests, reaps, stop };
}

let root: string;
let now: number;
function deferred() {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function launch(name = "primary", withAuthFile = true): Promise<CodexAccountQuotaInput> {
	const launchContext = captureCodexAccountQuotaLaunchContext([], { PATH: dirname(process.execPath) });
	if (!launchContext) throw new Error("Synthetic launch context unavailable.");
	const cwd = join(root, `workspace-${name}`);
	const profile = join(root, `profile-${name}`);
	await mkdir(cwd);
	await mkdir(profile);
	if (withAuthFile) await writeFile(join(profile, "auth.json"), "synthetic file identity only");
	return {
		binary: process.execPath,
		cwd,
		profileEnvironment: { CODEX_HOME: join("..", `profile-${name}`), HOME: ".." },
		launchContext,
	};
}

beforeEach(async () => {
	root = await realpath(await mkdtemp(join(tmpdir(), "quarterdeck-codex-quota-")));
	now = start;
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("Codex CLI account quota", () => {
	it("uses the exact relative profile from a neutral cwd, verifies login without refresh, and only projects aggregate quota", async () => {
		const f = fakeAppServer();
		const service = new CodexAccountQuotaService({ ...f, now: () => now });
		const input = await launch();
		const result = {
			state: "available",
			observedAt: start,
			windows: [{ usedPercent: 25, durationMinutes: 300, resetsAt: start + 120_000 }, { usedPercent: 0 }],
		};
		await expect(service.read(input)).resolves.toEqual(result);
		await expect(service.read(input)).resolves.toEqual(result);
		expect(f.spawnTransport).toHaveBeenCalledOnce();
		expect(f.spawnTransport).toHaveBeenCalledWith(
			expect.objectContaining({
				binary: process.execPath,
				cwd: parse(tmpdir()).root,
				env: expect.objectContaining({ HOME: root, CODEX_HOME: join(root, "profile-primary") }),
				args: expect.arrayContaining(["analytics.enabled=false", "otel.exporter='none'"]),
			}),
		);
		expect(f.requests.map(({ method }) => method)).toEqual([
			"initialize",
			"initialized",
			"config/read",
			"account/read",
			"account/rateLimits/read",
			"account/read",
		]);
		expect(f.requests.filter(({ method }) => method === "account/read").map(({ params }) => params)).toEqual([
			{ refreshToken: false },
			{ refreshToken: false },
		]);
		expect(f.reaps).toHaveBeenCalledOnce();
	});

	it.each([
		["API key", () => ({ requiresOpenaiAuth: true, account: { type: "apiKey" } })],
		["signed out", () => ({ requiresOpenaiAuth: true, account: null })],
		["unsupported account read", () => undefined],
	])("does not read quota for %s", async (_label, readAccount) => {
		const f = fakeAppServer({ account: readAccount });
		await expect(new CodexAccountQuotaService(f).read(await launch())).resolves.toEqual(unavailable);
		expect(f.requests.some(({ method }) => method === "account/rateLimits/read")).toBe(false);
		expect(f.reaps).toHaveBeenCalledOnce();
	});

	it("rejects an alternate profile, custom provider, auth environment or project configuration", async () => {
		const input = await launch();
		const alternate = await launch("other");
		const wrongProfile = fakeAppServer({ codexHome: join(alternate.cwd, "..", "profile-other") });
		await expect(new CodexAccountQuotaService(wrongProfile).read(input)).resolves.toEqual(unavailable);
		expect(wrongProfile.requests.map(({ method }) => method)).toEqual(["initialize", "initialized"]);
		const custom = fakeAppServer({ config: () => ({ model_provider: "custom" }) });
		await expect(new CodexAccountQuotaService(custom).read(input)).resolves.toEqual(unavailable);
		expect(custom.requests.some(({ method }) => method === "account/read")).toBe(false);
		expect(captureCodexAccountQuotaLaunchContext(["--profile=other"], {})).toBeUndefined();
		expect(captureCodexAccountQuotaLaunchContext([], { OPENAI_API_KEY: "synthetic" })).toBeUndefined();
		expect(captureCodexAccountQuotaLaunchContext([], { CODEX_API_KEY: "synthetic" })).toBeUndefined();
		await mkdir(join(input.cwd, ".codex"));
		await writeFile(join(input.cwd, ".codex", "config.toml"), 'model_provider = "other"');
		const blockedProject = fakeAppServer();
		await expect(new CodexAccountQuotaService(blockedProject).read(input)).resolves.toEqual(unavailable);
		expect(blockedProject.spawnTransport).not.toHaveBeenCalled();
	});

	it("does not display a reading if the account changes while rate limits are being read", async () => {
		let current = "workspace-a";
		const f = fakeAppServer({
			account: () => account("same-email@example.invalid", current),
			limitResult: () => {
				current = "workspace-b";
				return windows();
			},
		});
		await expect(new CodexAccountQuotaService(f).read(await launch())).resolves.toEqual(unavailable);
	});

	it("shares one in-flight refresh across task paths for a profile without borrowing another profile", async () => {
		const first = await launch();
		const second = await launch("other");
		const sameProfile = { ...second, profileEnvironment: first.profileEnvironment };
		const gate = deferred();
		const f = fakeAppServer({
			limitResult: async () => {
				await gate.promise;
				return windows();
			},
		});
		const service = new CodexAccountQuotaService(f);
		const results = Promise.all([service.read(first), service.read(sameProfile), service.read(second)]);
		await vi.waitFor(() => expect(f.spawnTransport).toHaveBeenCalledTimes(2));
		gate.resolve();
		await expect(results).resolves.toEqual([
			expect.objectContaining({ state: "available" }),
			expect.objectContaining({ state: "available" }),
			expect.objectContaining({ state: "available" }),
		]);
		expect(f.spawnTransport.mock.calls.map(([{ env }]) => env.CODEX_HOME).sort()).toEqual([
			join(root, "profile-other"),
			join(root, "profile-primary"),
		]);
	});

	it("shows stale only after the same file-backed account is verified and drops expired windows", async () => {
		let fail = false;
		let workspace = "workspace-a";
		const f = fakeAppServer({
			account: () => account("same-email@example.invalid", workspace),
			limitResult: () => {
				if (fail) throw new Error("synthetic provider failure");
				return { rateLimits: { primary: { usedPercent: 25, resetsAt: start / 1_000 + 120 } } };
			},
		});
		const service = new CodexAccountQuotaService({ ...f, now: () => now });
		const input = await launch();
		await expect(service.read(input)).resolves.toMatchObject({ state: "available" });
		now += 61_000;
		fail = true;
		await expect(service.read(input)).resolves.toEqual({
			state: "stale",
			observedAt: start,
			windows: [{ usedPercent: 25, resetsAt: start + 120_000 }],
		});
		now += 16_000;
		workspace = "workspace-b";
		await expect(service.read(input)).resolves.toEqual(unavailable);
		fail = false;
		now += 16_000;
		await expect(service.read(input)).resolves.toMatchObject({ state: "available" });
		now = start + 120_000;
		await expect(service.read(input)).resolves.toEqual(unavailable);
	});

	it("invalidates fresh file-backed quota when the profile credential file changes", async () => {
		let value = 20;
		const f = fakeAppServer({ limitResult: () => windows(value) });
		const service = new CodexAccountQuotaService({ ...f, now: () => now });
		const input = await launch();
		await expect(service.read(input)).resolves.toMatchObject({ windows: [{ usedPercent: 20 }, { usedPercent: 0 }] });
		await writeFile(join(root, "profile-primary", "auth.json"), "changed file identity");
		value = 55;
		await expect(service.read(input)).resolves.toMatchObject({ windows: [{ usedPercent: 55 }, { usedPercent: 0 }] });
		expect(f.spawnTransport).toHaveBeenCalledTimes(2);
	});

	it.each(["keyring", "auto", undefined])(
		"never reuses or falls back to cached quota under %s storage",
		async (store) => {
			let fail = false;
			let workspace = "workspace-a";
			const f = fakeAppServer({
				config: () => ({ cli_auth_credentials_store: store }),
				account: () => account("same-email@example.invalid", workspace),
				limitResult: () => {
					if (fail) throw new Error("synthetic provider failure");
					return windows();
				},
			});
			const service = new CodexAccountQuotaService({ ...f, now: () => now });
			const input = await launch();
			await expect(service.read(input)).resolves.toMatchObject({ state: "available" });
			workspace = "workspace-b";
			await expect(service.read(input)).resolves.toEqual(unavailable);
			fail = true;
			now += 16_000;
			await expect(service.read(input)).resolves.toEqual(unavailable);
			expect(f.spawnTransport).toHaveBeenCalledTimes(2);
		},
	);

	it("times out callers without releasing live helper slots, and fences reads at close", async () => {
		const gate = deferred();
		const f = fakeAppServer({ hangInitialize: true, reap: gate.promise });
		const service = new CodexAccountQuotaService({ ...f, deadlineMs: 750 });
		const first = await launch();
		const second = await launch("other");
		const third = await launch("third");
		try {
			await expect(Promise.all([service.read(first), service.read(second)])).resolves.toEqual([
				unavailable,
				unavailable,
			]);
			expect(f.spawnTransport).toHaveBeenCalledTimes(2);
			expect(f.stop).toHaveBeenCalledTimes(2);
			await expect(service.read(third)).resolves.toEqual(unavailable);
			expect(f.spawnTransport).toHaveBeenCalledTimes(2);
			gate.resolve();
			const pending = service.read(third);
			await vi.waitFor(() => expect(f.spawnTransport).toHaveBeenCalledTimes(3), { interval: 5 });
			service.close();
			await expect(pending).resolves.toEqual(unavailable);
			expect(f.stop).toHaveBeenCalledTimes(3);
			await expect(service.read(first)).resolves.toEqual(unavailable);
			expect(f.spawnTransport).toHaveBeenCalledTimes(3);
		} finally {
			gate.resolve();
			service.close();
		}
	});
});
