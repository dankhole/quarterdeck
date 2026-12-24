import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	EMPTY_RUNTIME_PROJECT_INTEGRATION_SETTINGS,
	type RuntimeProjectIntegrationSettings,
} from "../../../src/core/api/integrations.js";
import type {
	IntegrationCredentialReadResult,
	IntegrationCredentialWriteResult,
} from "../../../src/integrations/contracts.js";
import {
	createInMemoryIntegrationCredentialStore,
	createUnavailableIntegrationCredentialStore,
} from "../../../src/integrations/credential-store.js";
import { normalizeIntegrationBaseUrl } from "../../../src/integrations/host-normalization.js";
import {
	createGitHubCliTokenReader,
	createProjectIntegrationSettingsService,
} from "../../../src/integrations/settings-service.js";
import {
	createProjectIntegrationSettingsStore,
	getProjectIntegrationSettingsPath,
} from "../../../src/integrations/settings-store.js";
import { createTempDir } from "../../utilities/temp-dir.js";

const projectId = "project-a";
const repoHost = { kind: "github", baseUrl: "https://Code.EXAMPLE.test:443///" } as const;
const jira = {
	baseUrl: "https://JIRA.example.test:8080/Context/",
	authMode: "basic",
	username: " user@example.test ",
} as const;
const settings = { repoHost, jira };
const normalizedSettings = {
	repoHost: { kind: "github", baseUrl: "https://code.example.test" },
	jira: { baseUrl: "https://jira.example.test:8080/Context", authMode: "basic", username: "user@example.test" },
};
const token = "test-token-only";
const missingAuth = { kind: "none", state: "missing" };
const unavailableAuth = { kind: "none", state: "unavailable" };
const auth = { kind: "bearer", token, source: "saved" };
let home: ReturnType<typeof createTempDir>;

beforeEach(() => {
	home = createTempDir("quarterdeck-integration-settings-");
	vi.stubEnv("QUARTERDECK_STATE_HOME", home.path);
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	home.cleanup();
});

function deferred<T>() {
	let resolve: (value: T) => void = () => {};
	const promise = new Promise<T>((accept) => {
		resolve = accept;
	});
	return { promise, resolve };
}

function fixture() {
	const credentialStore = createInMemoryIntegrationCredentialStore();
	const readGitHubCliToken = vi
		.fn<(_host: string, signal?: AbortSignal) => Promise<string | null>>()
		.mockResolvedValue(null);
	const service = createProjectIntegrationSettingsService({ credentialStore, readGitHubCliToken });
	return { credentialStore, readGitHubCliToken, service };
}

async function configured() {
	const result = fixture();
	await result.service.saveSettings(projectId, settings);
	const { credentialNamespace } = await result.service.captureCredentialCleanupSnapshot(projectId);
	if (!credentialNamespace) throw new Error("Expected a credential namespace");
	return {
		...result,
		repoKey: { projectId: credentialNamespace, target: "repo_host", host: "code.example.test" } as const,
		jiraKey: { projectId: credentialNamespace, target: "jira", host: "jira.example.test:8080" } as const,
	};
}

describe("project integration settings", () => {
	it("persists a namespace beside normalized settings, never including it in public settings or writing the token", async () => {
		const { service } = fixture();
		const path = getProjectIntegrationSettingsPath(projectId);
		expect(path).toBe(join(home.path, "projects", projectId, "integrations.json"));
		expect(await service.getSettings(projectId)).toEqual(EMPTY_RUNTIME_PROJECT_INTEGRATION_SETTINGS);
		await service.saveSettings(projectId, {
			...settings,
			repoHost: { ...repoHost, token },
		} as RuntimeProjectIntegrationSettings);
		expect(await service.setCredential(projectId, "repo_host", token, repoHost.baseUrl)).toEqual({ status: "ok" });
		const raw = await readFile(path, "utf8");
		expect(raw).not.toContain(token);
		const snapshot = await service.captureCredentialCleanupSnapshot(projectId);
		expect(snapshot.credentialNamespace).toMatch(/^[0-9a-f-]{36}$/);
		expect(JSON.parse(raw)).toEqual({ ...normalizedSettings, credentialNamespace: snapshot.credentialNamespace });
		expect(await createProjectIntegrationSettingsStore().load(projectId)).toEqual(normalizedSettings);
		await service.saveSettings(projectId, EMPTY_RUNTIME_PROJECT_INTEGRATION_SETTINGS);
		expect((await service.captureCredentialCleanupSnapshot(projectId)).credentialNamespace).toBe(
			snapshot.credentialNamespace,
		);
	});

	it("treats missing or corrupt files as off and warns once without file contents", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const store = createProjectIntegrationSettingsStore();
		const path = getProjectIntegrationSettingsPath(projectId);
		expect(await store.load(projectId)).toEqual(EMPTY_RUNTIME_PROJECT_INTEGRATION_SETTINGS);
		expect(warn).not.toHaveBeenCalled();
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, `{ malformed ${token}`, "utf8");
		for (let i = 0; i < 2; i++)
			expect(await store.load(projectId)).toEqual(EMPTY_RUNTIME_PROJECT_INTEGRATION_SETTINGS);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(warn.mock.calls)).not.toContain(token);
	});

	it("normalizes host and path and rejects ambiguous or credential-bearing URLs", async () => {
		expect(normalizeIntegrationBaseUrl(" HTTPS://[2001:DB8::1]:9443/BitBucket// ")).toEqual({
			baseUrl: "https://[2001:db8::1]:9443/BitBucket",
			host: "[2001:db8::1]:9443",
		});
		const { service } = fixture();
		for (const baseUrl of [
			"code.example.test",
			"https:code.example.test",
			"ftp://code.example.test",
			"https:///code.example.test",
			"https://@code.example.test",
			`https://user:${token}@code.example.test`,
			"https://code.example.test/path?token=anything",
			"https://code.example.test/#frag",
		]) {
			await expect(
				service.saveSettings(projectId, { ...settings, repoHost: { ...repoHost, baseUrl } }),
			).rejects.toThrow(/integration (settings|base URL)/);
		}
	});

	it("allows HTTP only on loopback and denies auth for insecure settings already on disk", async () => {
		const { service, credentialStore, readGitHubCliToken } = fixture();
		const read = vi.spyOn(credentialStore, "read");
		for (const baseUrl of ["http://localhost:8123", "http://127.0.1.2:8443", "http://[::1]:9000"]) {
			await expect(
				service.saveSettings(projectId, { ...settings, jira: { ...jira, baseUrl } }),
			).resolves.toBeUndefined();
		}
		for (const baseUrl of ["http://jira.example.test", "http://localhost.evil.test", "http://127.attacker.test"]) {
			const repo = { ...repoHost, baseUrl };
			const issue = { ...jira, baseUrl };
			await expect(service.saveSettings(projectId, { ...settings, repoHost: repo })).rejects.toThrow(
				"must use HTTPS",
			);
			await expect(service.saveSettings(projectId, { ...settings, jira: issue })).rejects.toThrow("must use HTTPS");
			await createProjectIntegrationSettingsStore().save(projectId, { repoHost: repo, jira: issue });
			expect(await service.getCredentialState(projectId, "repo_host")).toBe("unavailable");
			expect(await service.resolveJiraAuth(projectId, issue)).toEqual(unavailableAuth);
		}
		expect(read).not.toHaveBeenCalled();
		expect(readGitHubCliToken).not.toHaveBeenCalled();
	});

	it("rejects obsolete credential edits without store access, even if only the configured path changed", async () => {
		const { service, credentialStore } = await configured();
		const write = vi.spyOn(credentialStore, "write");
		const remove = vi.spyOn(credentialStore, "delete");
		const next = { ...settings, repoHost: { ...repoHost, baseUrl: "https://code.example.test/enterprise" } };
		await service.saveSettings(projectId, next);
		for (const result of [
			await service.setCredential(projectId, "repo_host", token, repoHost.baseUrl),
			await service.clearCredential(projectId, "repo_host", repoHost.baseUrl),
		]) {
			expect(result).toEqual({ status: "unavailable", reason: "settings_changed" });
		}
		expect(write).not.toHaveBeenCalled();
		expect(remove).not.toHaveBeenCalled();
		expect(
			await service.setCredential(projectId, "repo_host", token, "https://CODE.example.test:443/enterprise/"),
		).toEqual({ status: "ok" });
	});

	it("serializes host-change cleanup before a new token is set for the original host", async () => {
		const { service, credentialStore, repoKey } = await configured();
		await service.setCredential(projectId, "repo_host", token, repoHost.baseUrl);
		const removalStarted = deferred<void>();
		const proceed = deferred<void>();
		const remove = credentialStore.delete;
		vi.spyOn(credentialStore, "delete").mockImplementationOnce(async (key) => {
			removalStarted.resolve();
			await proceed.promise;
			return await remove(key);
		});
		const next = { ...settings, repoHost: { ...repoHost, baseUrl: "https://another.example.test" } };
		const saveNext = service.saveSettings(projectId, next);
		await removalStarted.promise;
		const saveOriginal = service.saveSettings(projectId, settings);
		const write = vi.spyOn(credentialStore, "write");
		const setNew = service.setCredential(projectId, "repo_host", "new-token", repoHost.baseUrl);
		expect((await service.getSettings(projectId)).repoHost?.baseUrl).toBe(next.repoHost.baseUrl);
		expect(write).not.toHaveBeenCalled();
		proceed.resolve();
		await Promise.all([saveNext, saveOriginal]);
		expect(await setNew).toEqual({ status: "ok" });
		expect(await credentialStore.read(repoKey)).toEqual({ status: "found", secret: "new-token" });
		expect(await service.resolveRepoHostAuth(projectId, repoHost)).toEqual({ ...auth, token: "new-token" });
	});

	it("admits only the durable settings write, after earlier credential work drains", async () => {
		const { service, credentialStore } = await configured();
		const writeStarted = deferred<void>();
		const proceed = deferred<void>();
		const write = credentialStore.write;
		vi.spyOn(credentialStore, "write").mockImplementationOnce(async (key, secret) => {
			writeStarted.resolve();
			await proceed.promise;
			return await write(key, secret);
		});
		const slowSet = service.setCredential(projectId, "repo_host", token, repoHost.baseUrl);
		await writeStarted.promise;
		let durableWrites = 0;
		const runDurableWrite = <T>(durableWrite: () => Promise<T>): Promise<T> => {
			durableWrites += 1;
			return durableWrite();
		};
		const save = service.saveSettings(projectId, settings, { runDurableWrite });
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(durableWrites).toBe(0);
		proceed.resolve();
		await Promise.all([slowSet, save]);
		expect(durableWrites).toBe(1);
	});

	it("keeps the URL stable for an admitted credential mutation, then deletes the old host's token", async () => {
		const { service, credentialStore, repoKey } = await configured();
		const started = deferred<void>();
		const proceed = deferred<void>();
		const write = credentialStore.write;
		vi.spyOn(credentialStore, "write").mockImplementationOnce(async (key, secret) => {
			started.resolve();
			await proceed.promise;
			return await write(key, secret);
		});
		const set = service.setCredential(projectId, "repo_host", token, repoHost.baseUrl);
		await started.promise;
		const save = service.saveSettings(projectId, {
			...settings,
			repoHost: { ...repoHost, baseUrl: "https://other.example.test" },
		});
		expect((await service.getSettings(projectId)).repoHost).toEqual(normalizedSettings.repoHost);
		proceed.resolve();
		expect(await set).toEqual({ status: "ok" });
		await save;
		expect(await credentialStore.read(repoKey)).toEqual({ status: "missing" });
	});

	it("isolates the same project slug and host across independent state homes", async () => {
		const { service, credentialStore, readGitHubCliToken } = await configured();
		const first = await service.captureCredentialCleanupSnapshot(projectId);
		await service.setCredential(projectId, "repo_host", token, repoHost.baseUrl);
		const otherHome = createTempDir("quarterdeck-other-integration-state-");
		try {
			vi.stubEnv("QUARTERDECK_STATE_HOME", otherHome.path);
			const other = createProjectIntegrationSettingsService({ credentialStore, readGitHubCliToken });
			await other.saveSettings(projectId, settings);
			expect((await other.captureCredentialCleanupSnapshot(projectId)).credentialNamespace).not.toBe(
				first.credentialNamespace,
			);
			expect(await other.resolveRepoHostAuth(projectId, repoHost)).toEqual(missingAuth);
		} finally {
			vi.stubEnv("QUARTERDECK_STATE_HOME", home.path);
			otherHome.cleanup();
		}
		expect(await service.resolveRepoHostAuth(projectId, repoHost)).toEqual(auth);
	});

	it("uses a fresh namespace after recreation and old cleanup cannot touch new credentials", async () => {
		const { service, credentialStore, repoKey, jiraKey } = await configured();
		await service.setCredential(projectId, "repo_host", token, repoHost.baseUrl);
		await service.setCredential(projectId, "jira", token, jira.baseUrl);
		const snapshot = await service.captureCredentialCleanupSnapshot(projectId);
		await rm(dirname(getProjectIntegrationSettingsPath(projectId)), { recursive: true });
		await service.saveSettings(projectId, settings);
		const replacement = await service.captureCredentialCleanupSnapshot(projectId);
		expect(replacement.credentialNamespace).not.toBe(snapshot.credentialNamespace);
		expect(await service.resolveRepoHostAuth(projectId, repoHost)).toEqual(missingAuth);
		const clear = service.forgetProject(projectId, snapshot);
		const write = service.setCredential(projectId, "repo_host", "new-token", repoHost.baseUrl);
		await clear;
		await write;
		expect(await credentialStore.read(repoKey)).toEqual({ status: "missing" });
		expect(await credentialStore.read(jiraKey)).toEqual({ status: "missing" });
		expect(await service.resolveRepoHostAuth(projectId, repoHost)).toEqual({ ...auth, token: "new-token" });
		await service.forgetProject(projectId);
		expect(await service.getSettings(projectId)).toEqual(EMPTY_RUNTIME_PROJECT_INTEGRATION_SETTINGS);
	});
});

describe("integration auth resolution", () => {
	it("single-flights native reads, expires saved tokens, and explicitly drops a positive observation", async () => {
		const { service, credentialStore, repoKey } = await configured();
		await credentialStore.write(repoKey, token);
		const read = vi.spyOn(credentialStore, "read");
		vi.useFakeTimers();
		expect(
			await Promise.all(Array.from({ length: 5 }, () => service.resolveRepoHostAuth(projectId, repoHost))),
		).toEqual(Array(5).fill(auth));
		expect(read).toHaveBeenCalledTimes(1);
		await credentialStore.write(repoKey, "external-token");
		service.resetCredentialBackoff(projectId, "repo_host");
		expect(await service.resolveRepoHostAuth(projectId, repoHost)).toEqual(auth);
		service.resetCredentialBackoff(projectId, "repo_host", { dropCachedSecret: true });
		expect(await service.resolveRepoHostAuth(projectId, repoHost)).toEqual({ ...auth, token: "external-token" });
		await credentialStore.delete(repoKey);
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(await service.resolveRepoHostAuth(projectId, repoHost)).toEqual(missingAuth);
		expect(read).toHaveBeenCalledTimes(3);
	});

	it("remembers unavailable until explicitly reset and does not fall back to gh on store failure", async () => {
		const { service, credentialStore, readGitHubCliToken } = await configured();
		const read = vi.spyOn(credentialStore, "read").mockResolvedValueOnce({ status: "unavailable", reason: "locked" });
		expect(await service.resolveRepoHostAuth(projectId, repoHost)).toEqual(unavailableAuth);
		expect(await service.getCredentialState(projectId, "repo_host")).toBe("unavailable");
		service.resetCredentialBackoff(projectId, "jira");
		expect(await service.resolveRepoHostAuth(projectId, repoHost)).toEqual(unavailableAuth);
		expect(read).toHaveBeenCalledTimes(1);
		expect(readGitHubCliToken).not.toHaveBeenCalled();
		service.resetCredentialBackoff(projectId, "repo_host");
		expect(await service.resolveRepoHostAuth(projectId, repoHost)).toEqual(missingAuth);
	});

	it("awaits the native probe for settings state instead of claiming a slow probe is missing", async () => {
		const { service, credentialStore } = await configured();
		const probe = deferred<IntegrationCredentialReadResult>();
		const started = deferred<void>();
		vi.spyOn(credentialStore, "read").mockImplementation(() => {
			started.resolve();
			return probe.promise;
		});
		vi.useFakeTimers();
		const observe = vi.fn();
		const state = service.getCredentialState(projectId, "repo_host").then(observe);
		await started.promise;
		await vi.advanceTimersByTimeAsync(1_000);
		expect(observe).not.toHaveBeenCalled();
		probe.resolve({ status: "found", secret: token });
		await state;
		expect(observe).toHaveBeenCalledExactlyOnceWith("saved");
	});

	it("aborts an unused native probe; a canceled caller does not cancel a second observer", async () => {
		const { service: setup, credentialStore } = await configured();
		const snapshot = await setup.captureCredentialCleanupSnapshot(projectId);
		const service = createProjectIntegrationSettingsService({
			credentialStore,
			settingsStore: {
				loadSnapshot: async () => snapshot,
				load: async () => snapshot.settings,
				save: async () => {},
				remove: async () => {},
			},
		});
		const started = deferred<AbortSignal | undefined>();
		const probe = deferred<IntegrationCredentialReadResult>();
		const read = vi.spyOn(credentialStore, "read").mockImplementation((_key, options) => {
			started.resolve(options?.signal);
			return probe.promise;
		});
		const first = new AbortController();
		const second = new AbortController();
		const a = service.resolveRepoHostAuth(projectId, repoHost, { signal: first.signal });
		const signal = await started.promise;
		const b = service.getCredentialState(projectId, "repo_host", { signal: second.signal });
		await new Promise<void>((resolve) => setImmediate(resolve));
		first.abort();
		expect(await a).toEqual(unavailableAuth);
		expect(signal?.aborted).toBe(false);
		second.abort();
		expect(await b).toBe("unavailable");
		expect(signal?.aborted).toBe(true);
		probe.resolve({ status: "unavailable", reason: "aborted" });
		read.mockResolvedValue({ status: "found", secret: token });
		expect(await service.resolveRepoHostAuth(projectId, repoHost)).toEqual(auth);
	});

	it("aborts an in-flight mutation and does not touch the store on an already aborted clear", async () => {
		const { service, credentialStore } = await configured();
		const started = deferred<AbortSignal | undefined>();
		const done = deferred<IntegrationCredentialWriteResult>();
		vi.spyOn(credentialStore, "write").mockImplementation((_key, _secret, options) => {
			started.resolve(options?.signal);
			return done.promise;
		});
		const remove = vi.spyOn(credentialStore, "delete");
		const controller = new AbortController();
		const pending = service.setCredential(projectId, "repo_host", token, repoHost.baseUrl, {
			signal: controller.signal,
		});
		expect(await started.promise).toBe(controller.signal);
		controller.abort();
		const aborted = { status: "unavailable", reason: "aborted" } as const;
		expect(await pending).toEqual(aborted);
		expect(
			await service.clearCredential(projectId, "repo_host", repoHost.baseUrl, { signal: controller.signal }),
		).toEqual(aborted);
		expect(remove).not.toHaveBeenCalled();
		done.resolve(aborted);
	});

	it("requires a username for Jira basic auth and invalidates the observation after an auth configuration change", async () => {
		const { service, credentialStore } = await configured();
		const read = vi.spyOn(credentialStore, "read");
		const withoutUser = { ...jira, username: null };
		await service.saveSettings(projectId, { ...settings, jira: withoutUser });
		await service.setCredential(projectId, "jira", token, jira.baseUrl);
		expect(await service.getCredentialState(projectId, "jira")).toBe("missing");
		expect(read).not.toHaveBeenCalled();
		await service.saveSettings(projectId, settings);
		expect(await service.resolveJiraAuth(projectId, jira)).toEqual({
			kind: "basic",
			token,
			username: "user@example.test",
			source: "saved",
		});
		expect(read).toHaveBeenCalledTimes(1);
	});

	it("coalesces gh fallback, resets missing and positive gh state, and expires both", async () => {
		const { service, readGitHubCliToken } = await configured();
		readGitHubCliToken.mockResolvedValueOnce(null).mockResolvedValue(token);
		vi.useFakeTimers();
		expect(
			await Promise.all([
				service.resolveRepoHostAuth(projectId, repoHost),
				service.resolveRepoHostAuth(projectId, repoHost),
			]),
		).toEqual([missingAuth, missingAuth]);
		expect(readGitHubCliToken).toHaveBeenCalledTimes(1);
		service.resetCredentialBackoff(projectId);
		expect(await service.getCredentialState(projectId, "repo_host")).toBe("cli_fallback");
		service.resetCredentialBackoff(projectId);
		expect(await service.getCredentialState(projectId, "repo_host")).toBe("cli_fallback");
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(await service.getCredentialState(projectId, "repo_host")).toBe("cli_fallback");
		expect(readGitHubCliToken).toHaveBeenCalledTimes(4);
	});

	it("does not invoke gh for Bitbucket or an unavailable credential store", async () => {
		const { service, readGitHubCliToken } = await configured();
		const bitbucket = { ...repoHost, kind: "bitbucket_server" } as const;
		await service.saveSettings(projectId, { ...settings, repoHost: bitbucket });
		expect(await service.resolveRepoHostAuth(projectId, bitbucket)).toEqual(missingAuth);
		const unavailable = createProjectIntegrationSettingsService({
			credentialStore: createUnavailableIntegrationCredentialStore(),
			readGitHubCliToken,
		});
		expect(await unavailable.resolveRepoHostAuth(projectId, bitbucket)).toEqual(unavailableAuth);
		expect(readGitHubCliToken).not.toHaveBeenCalled();
	});
});

describe("GitHub CLI discovery", () => {
	it("launches an absolute gh executable with no inherited tokens", async () => {
		const name = process.platform === "win32" ? "gh.exe" : "gh";
		const executable = join(home.path, name);
		await writeFile(executable, "fake executable; only the injected runner can be called", { mode: 0o700 });
		const run = vi.fn().mockResolvedValue({ exitCode: 0, stdout: `${token}\n` });
		const reader = createGitHubCliTokenReader({
			env: { PATH: home.path, GH_TOKEN: "inherited-token", GH_CONFIG_DIR: home.path },
			run,
		});
		expect(await reader("code.example.test")).toBe(token);
		expect(run).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				executable,
				args: ["auth", "token", "--hostname", "code.example.test"],
				env: { GH_CONFIG_DIR: home.path, GH_PROMPT_DISABLED: "1" },
				readStdout: true,
			}),
		);
	});

	it("skips UNC paths and a stalled local path, limiting execution to the remaining budget", async () => {
		const canLaunch = vi
			.fn<(_candidate: string) => Promise<boolean>>()
			.mockImplementationOnce(() => new Promise(() => {}))
			.mockResolvedValueOnce(true);
		const run = vi.fn().mockResolvedValue({ exitCode: 0, stdout: token });
		const reader = createGitHubCliTokenReader({
			platform: "win32",
			env: { PATH: "\\\\server\\share;D:\\stalled;C:\\bin" },
			canLaunch,
			run,
		});
		const keepProcessAlive = setTimeout(() => {}, 1_000);
		try {
			expect(await reader("code.example.test")).toBe(token);
		} finally {
			clearTimeout(keepProcessAlive);
		}
		expect(canLaunch.mock.calls.map(([candidate]) => candidate)).toEqual(["D:\\stalled\\gh.exe", "C:\\bin\\gh.exe"]);
		expect(run.mock.calls[0]?.[0].timeoutMs).toBeLessThan(4_900);
	});
});
