import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { KillProcessTree } from "../../../src/core/process-termination.js";
import type { IntegrationCredentialKey } from "../../../src/integrations/contracts.js";
import {
	createInMemoryIntegrationCredentialStore,
	createIntegrationCredentialStore,
	type IntegrationCommandSpawner,
} from "../../../src/integrations/credential-store.js";

const key: IntegrationCredentialKey = { projectId: "project-a", target: "repo_host", host: "dev.example.test:8443" };
const token = "synthetic-credential-X";

function fakeSpawner(result?: { exitCode: number; stdout?: string }) {
	let input = "";
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		kill: vi.fn(() => true),
	});
	child.stdin.setEncoding("utf8").on("data", (chunk: string) => {
		input += chunk;
	});
	child.stdin.on("end", () => {
		if (!result) return;
		child.stdout.end(result.stdout);
		child.emit("close", result.exitCode);
	});
	const spawn = vi.fn<IntegrationCommandSpawner>(() => child);
	return { spawn, child, input: () => input };
}

afterEach(() => vi.useRealTimers());

describe("integration credential stores", () => {
	it("keys credentials by project, target, and normalized host including port", async () => {
		const store = createInMemoryIntegrationCredentialStore();
		expect(await store.write(key, token)).toEqual({ status: "ok" });
		expect(await store.read({ ...key, host: "DEV.example.test:8443" })).toEqual({ status: "found", secret: token });
		for (const otherKey of [
			{ ...key, projectId: "project-b" },
			{ ...key, target: "jira" } as const,
			{ ...key, host: "dev.example.test" },
			{ ...key, host: "another.example.test:8443" },
		]) {
			expect(await store.read(otherKey)).toEqual({ status: "missing" });
		}
		expect(await store.delete(key)).toEqual({ status: "ok" });
		expect(await store.delete(key)).toEqual({ status: "ok" });
		expect(await store.read(key)).toEqual({ status: "missing" });
	});

	it("does not touch native storage on unsupported platforms, tests or Agent Lab unless injected", async () => {
		const { spawn } = fakeSpawner();
		for (const [platform, env] of [
			["linux", {}],
			["darwin", { NODE_ENV: "test" }],
			["win32", { QUARTERDECK_AGENT_LAB: "1" }],
		] as const) {
			const store = createIntegrationCredentialStore({ platform, env, spawn });
			expect(store.available).toBe(false);
			expect(await store.read(key)).toMatchObject({ status: "unavailable" });
		}
		expect(spawn).not.toHaveBeenCalled();
		const override = createInMemoryIntegrationCredentialStore();
		expect(createIntegrationCredentialStore({ override })).toBe(override);
	});

	it("writes with security -i using only stdin for the token", async () => {
		const fake = fakeSpawner({ exitCode: 0 });
		const store = createIntegrationCredentialStore({
			platform: "darwin",
			env: { HOME: "/isolated", TEST_TOKEN: token },
			spawn: fake.spawn,
		});
		expect(await store.write(key, token)).toEqual({ status: "ok" });
		expect(fake.spawn).toHaveBeenCalledExactlyOnceWith("/usr/bin/security", ["-i"], {
			env: { HOME: "/isolated" },
			detached: true,
			shell: false,
			stdio: ["pipe", "pipe", "ignore"],
			windowsHide: true,
		});
		expect(fake.input()).toBe(
			`add-generic-password -U -s "Quarterdeck Integrations" -a "project-a:repo_host:dev.example.test:8443" -w "${token}"\n`,
		);
	});

	it("rejects interactive quoting characters and oversized commands without spawning", async () => {
		const { spawn } = fakeSpawner();
		const store = createIntegrationCredentialStore({ platform: "darwin", env: {}, spawn });
		for (const invalid of ['a"b', "a'b", "a\\b", "a\nb", "x".repeat(4_096)]) {
			expect(await store.write(key, invalid)).toMatchObject({ status: "unavailable" });
		}
		expect(spawn).not.toHaveBeenCalled();
	});

	it("distinguishes missing Keychain items from process or access failures", async () => {
		for (const [exitCode, readStatus, deleteStatus] of [
			[0, "found", "ok"],
			[44, "missing", "ok"],
			[1, "unavailable", "unavailable"],
		] as const) {
			const read = fakeSpawner({ exitCode, stdout: `${token}\n` });
			const remove = fakeSpawner({ exitCode });
			const spawn = vi
				.fn<IntegrationCommandSpawner>()
				.mockImplementationOnce(read.spawn)
				.mockImplementationOnce(remove.spawn);
			const store = createIntegrationCredentialStore({ platform: "darwin", env: {}, spawn });
			expect(await store.read(key)).toEqual(
				readStatus === "found"
					? { status: "found", secret: token }
					: expect.objectContaining({ status: readStatus }),
			);
			expect(await store.delete(key)).toMatchObject({ status: deleteStatus });
			expect(spawn.mock.calls[0]?.[1]).toEqual([
				"find-generic-password",
				"-s",
				"Quarterdeck Integrations",
				"-a",
				"project-a:repo_host:dev.example.test:8443",
				"-w",
			]);
			expect(spawn.mock.calls[1]?.[1]?.[0]).toBe("delete-generic-password");
		}
	});

	it.each([
		["darwin", 5_000],
		["win32", 15_000],
	] as const)("kills a hung %s credential command after %s ms", async (platform, timeout) => {
		vi.useFakeTimers();
		const { spawn, child } = fakeSpawner();
		const store = createIntegrationCredentialStore({ platform, env: {}, spawn });
		const result = store.read(key);
		await vi.advanceTimersByTimeAsync(timeout - 1);
		expect(child.kill).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
		expect(await result).toMatchObject({ status: "unavailable" });
		child.emit("close", 0);
	});

	it("uses tree termination for a timed-out process group", async () => {
		vi.useFakeTimers();
		const fake = fakeSpawner();
		const spawn = vi.fn<IntegrationCommandSpawner>(() => Object.assign(fake.child, { pid: 4242 }));
		const killProcessTree = vi.fn<KillProcessTree>((_pid, _signal, callback) => callback?.());
		const store = createIntegrationCredentialStore({ platform: "darwin", env: {}, spawn, killProcessTree });
		const outcome = store.read(key);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(await outcome).toMatchObject({ status: "unavailable" });
		expect(killProcessTree).toHaveBeenCalledExactlyOnceWith(4242, "SIGKILL", expect.any(Function));
		expect(fake.child.kill).not.toHaveBeenCalled();
		expect(spawn.mock.calls[0]?.[2]).toMatchObject({ detached: true });
	});

	it("keeps a canceled credential mutation pending until tree termination completes", async () => {
		const fake = fakeSpawner();
		const spawn = vi.fn<IntegrationCommandSpawner>(() => Object.assign(fake.child, { pid: 4242 }));
		const killProcessTree = vi.fn<KillProcessTree>();
		const store = createIntegrationCredentialStore({ platform: "win32", env: {}, spawn, killProcessTree });
		const controller = new AbortController();
		const finish = vi.fn();
		const remove = store.delete(key, { signal: controller.signal }).then(finish);
		controller.abort();
		expect(killProcessTree).toHaveBeenCalledExactlyOnceWith(4242, "SIGKILL", expect.any(Function));
		fake.child.emit("close", 0);
		await Promise.resolve();
		expect(finish).not.toHaveBeenCalled();
		killProcessTree.mock.calls[0]?.[2]?.();
		await remove;
		expect(finish).toHaveBeenCalledExactlyOnceWith({ status: "unavailable", reason: "aborted" });
		expect(spawn.mock.calls[0]?.[2]).toMatchObject({ detached: false });
	});

	it("handles a spawn failure without leaking the command error", async () => {
		const store = createIntegrationCredentialStore({
			platform: "darwin",
			env: {},
			spawn: () => {
				throw new Error(token);
			},
		});
		const result = await store.write(key, token);
		expect(result.status).toBe("unavailable");
		expect(JSON.stringify(result)).not.toContain(token);
	});

	it("uses native Windows PasswordVault with the token only on stdin", async () => {
		const fake = fakeSpawner({ exitCode: 0 });
		const store = createIntegrationCredentialStore({
			platform: "win32",
			env: { systemroot: "D:\\Windows", TEST_TOKEN: token },
			spawn: fake.spawn,
		});
		expect(await store.write(key, token)).toEqual({ status: "ok" });
		const call = fake.spawn.mock.calls[0];
		if (!call) throw new Error("Expected PowerShell invocation");
		const [executable, args, options] = call;
		expect(executable).toBe("D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
		expect(args.slice(0, 6)).toEqual([
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-ExecutionPolicy",
			"RemoteSigned",
			"-File",
		]);
		expect(args).not.toContain("-EncodedCommand");
		expect(args.at(-1)).toBe("write");
		const scriptPath = args[6];
		if (!scriptPath) throw new Error("Expected script path");
		expect(isAbsolute(scriptPath)).toBe(true);
		const script = await readFile(scriptPath, "utf8");
		expect(script).toContain("Windows.Security.Credentials.PasswordVault");
		expect(script).toContain("[Console]::In.ReadToEnd()");
		expect(script).not.toContain(token);
		expect(options).toMatchObject({
			shell: false,
			env: {
				SystemRoot: "D:\\Windows",
				QUARTERDECK_INTEGRATION_RESOURCE: "Quarterdeck Integrations",
				QUARTERDECK_INTEGRATION_ACCOUNT: "project-a:repo_host:dev.example.test:8443",
			},
		});
		expect(JSON.stringify(call)).not.toContain(token);
		expect(fake.input()).toBe(token);
	});

	it("distinguishes a missing Windows item from PowerShell policy or vault failures", async () => {
		for (const exitCode of [44, 1]) {
			const { spawn } = fakeSpawner({ exitCode, stdout: token });
			const store = createIntegrationCredentialStore({ platform: "win32", env: {}, spawn });
			const result = await store.read(key);
			expect(result.status).toBe(exitCode === 44 ? "missing" : "unavailable");
			expect(JSON.stringify(result)).not.toContain(token);
		}
	});
});
