import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { posix, win32 } from "node:path";
import {
	type RuntimeIntegrationCredentialState,
	type RuntimeIntegrationTarget,
	type RuntimeProjectIntegrationSettings,
	runtimeIntegrationCredentialSetRequestSchema,
} from "../core/api/integrations.js";
import { getWindowsPathEntries } from "../core/windows-system-paths.js";
import type {
	IntegrationAuth,
	IntegrationCredentialKey,
	IntegrationCredentialOperationOptions,
	IntegrationCredentialReadResult,
	IntegrationCredentialWriteResult,
	ProjectIntegrationSettingsService,
} from "./contracts.js";
import {
	type AbortableIntegrationCredentialStore,
	CREDENTIAL_OPERATION_ABORTED,
	createIntegrationCommandRunner,
	createIntegrationCredentialStore,
	type IntegrationCommandRunner,
	integrationCommandEnvironment,
	isIntegrationToken,
	isIsolatedIntegrationRuntime,
	waitForCredentialOperation,
} from "./credential-store.js";
import { isIntegrationAuthUrlAllowed, normalizeIntegrationBaseUrl } from "./host-normalization.js";
import {
	createProjectIntegrationSettingsStore,
	normalizeProjectIntegrationSettings,
	type ProjectIntegrationCleanupSnapshot,
	type ScopedProjectIntegrationSettingsStore,
} from "./settings-store.js";

const GITHUB_CLI_CACHE_MS = 5 * 60_000;
const NATIVE_SECRET_CACHE_MS = 10 * 60_000;
const GITHUB_CLI_DEADLINE_MS = 5_000;
const PATH_ENTRY_DEADLINE_MS = 250;
const INTEGRATION_TARGETS = ["repo_host", "jira"] as const;
type GitHubCliTokenReader = (host: string, signal?: AbortSignal) => Promise<string | null>;
const unavailableCredential = { status: "unavailable", reason: "Credential store unavailable." } as const;
const settingsChanged = { status: "unavailable", reason: "settings_changed" } as const;
const missingCredential = { status: "missing" } as const;
const missingAuth = { kind: "none", state: "missing" } as const;
const unavailableAuth = { kind: "none", state: "unavailable" } as const;

/** PATH stat/access is async and bounded; a dead mount cannot strand discovery or delay other runtime work. */
async function resolveGitHubCli(
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
	canLaunch: typeof canLaunchGitHubCli,
): Promise<string | null> {
	const windows = platform === "win32";
	const path = windows ? win32 : posix;
	const entries = windows ? getWindowsPathEntries(env) : (env.PATH ?? "").split(posix.delimiter);
	for (const entry of entries) {
		if (signal.aborted) return null;
		// Permit drive-qualified paths, not UNC, device, or current-drive-relative paths.
		if (!path.isAbsolute(entry) || (windows && !/^[a-z]:[\\/]/i.test(entry))) continue;
		const candidate = path.join(entry, windows ? "gh.exe" : "gh");
		const probeDeadline = AbortSignal.any([signal, AbortSignal.timeout(PATH_ENTRY_DEADLINE_MS)]);
		const launchable = await waitForCredentialOperation(
			canLaunch(candidate, windows, probeDeadline).catch(() => false),
			probeDeadline,
			false,
		);
		if (launchable && !signal.aborted) return candidate;
	}
	return null;
}

async function canLaunchGitHubCli(candidate: string, windows: boolean, signal: AbortSignal): Promise<boolean> {
	await access(candidate, windows ? constants.F_OK : constants.X_OK);
	return !signal.aborted && (await stat(candidate)).isFile();
}

export function createGitHubCliTokenReader(
	options: {
		env?: NodeJS.ProcessEnv;
		platform?: NodeJS.Platform;
		run?: IntegrationCommandRunner;
		canLaunch?: typeof canLaunchGitHubCli;
	} = {},
): GitHubCliTokenReader {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const run = options.run ?? createIntegrationCommandRunner(undefined, { platform });
	return async (host, signal) => {
		if (isIsolatedIntegrationRuntime(env) || signal?.aborted) return null;
		const deadline = AbortSignal.timeout(GITHUB_CLI_DEADLINE_MS);
		const operation = signal ? AbortSignal.any([deadline, signal]) : deadline;
		const now = performance.now();
		const executable = await resolveGitHubCli(platform, env, operation, options.canLaunch ?? canLaunchGitHubCli);
		const remainingMs = GITHUB_CLI_DEADLINE_MS - (performance.now() - now);
		if (!executable || operation.aborted || remainingMs <= 0) return null;
		const result = await waitForCredentialOperation(
			run({
				executable,
				args: ["auth", "token", "--hostname", host],
				env: {
					...integrationCommandEnvironment(env, platform, ["GH_CONFIG_DIR", "XDG_CONFIG_HOME"]),
					GH_PROMPT_DISABLED: "1",
				},
				readStdout: true,
				timeoutMs: remainingMs,
				signal: operation,
			}),
			operation,
			null,
		);
		const token = result?.exitCode === 0 ? result.stdout.trim() : "";
		return isIntegrationToken(token) ? token : null;
	};
}

interface CredentialScope {
	projectId: string;
	credentialNamespace: string;
	target: RuntimeIntegrationTarget;
	host: string;
}

function storeKey(scope: CredentialScope): IntegrationCredentialKey {
	// The backend account's historical `projectId` field is an opaque scope ID, not the reusable project slug.
	return { projectId: scope.credentialNamespace, target: scope.target, host: scope.host };
}

interface CredentialFlight<T> {
	controller: AbortController;
	pending: Promise<T>;
	waiters: number;
	settled: boolean;
}

function startFlight<T>(run: (signal: AbortSignal) => Promise<T>, onResult: (result: T) => void): CredentialFlight<T> {
	const controller = new AbortController();
	const flight: CredentialFlight<T> = {
		controller,
		waiters: 0,
		settled: false,
		pending: Promise.resolve()
			.then(() => run(controller.signal))
			.then((result) => {
				flight.settled = true;
				onResult(result);
				return result;
			}),
	};
	return flight;
}

async function joinFlight<T>(flight: CredentialFlight<T>, signal: AbortSignal | undefined, aborted: T): Promise<T> {
	flight.waiters++;
	try {
		return await waitForCredentialOperation(flight.pending, signal, aborted);
	} finally {
		if (--flight.waiters === 0 && !flight.settled) flight.controller.abort();
	}
}

interface CredentialObservation {
	scope: CredentialScope;
	result?: IntegrationCredentialReadResult;
	resultTimer?: ReturnType<typeof setTimeout>;
	pending?: CredentialFlight<IntegrationCredentialReadResult>;
	mutation?: Promise<IntegrationCredentialReadResult>;
	github?: { token: string | null; timer: ReturnType<typeof setTimeout> };
	pendingGitHub?: CredentialFlight<string | null>;
}

function createCredentialObservations(
	store: AbortableIntegrationCredentialStore,
	readGitHubCliToken: GitHubCliTokenReader,
	githubCacheMs: number,
) {
	const entries = new Map<string, CredentialObservation>();
	const id = (scope: CredentialScope) =>
		JSON.stringify([scope.projectId, scope.credentialNamespace, scope.target, scope.host]);
	function discardNative(entry: CredentialObservation) {
		clearTimeout(entry.resultTimer);
		delete entry.result;
		entry.pending?.controller.abort();
		delete entry.pending;
	}
	function discardGitHub(entry: CredentialObservation) {
		clearTimeout(entry.github?.timer);
		delete entry.github;
		entry.pendingGitHub?.controller.abort();
		delete entry.pendingGitHub;
	}
	function discardEntry(key: string, entry: CredentialObservation) {
		discardNative(entry);
		discardGitHub(entry);
		entries.delete(key);
	}
	function rememberNative(entry: CredentialObservation, result: IntegrationCredentialReadResult) {
		entry.result = result;
		if (result.status === "found") {
			entry.resultTimer = setTimeout(() => {
				delete entry.result;
				delete entry.resultTimer;
			}, NATIVE_SECRET_CACHE_MS);
			entry.resultTimer.unref();
		}
	}
	return {
		entryFor(scope: CredentialScope): CredentialObservation {
			const key = id(scope);
			const existing = entries.get(key);
			if (existing) return existing;
			const entry = { scope };
			entries.set(key, entry);
			return entry;
		},
		isCurrent: (entry: CredentialObservation) => entries.get(id(entry.scope)) === entry,
		read(entry: CredentialObservation, signal?: AbortSignal): Promise<IntegrationCredentialReadResult> {
			if (entry.mutation) return waitForCredentialOperation(entry.mutation, signal, CREDENTIAL_OPERATION_ABORTED);
			if (entry.result) return Promise.resolve(entry.result);
			if (!entry.pending || entry.pending.controller.signal.aborted) {
				const flight = startFlight(
					(signal) => store.read(storeKey(entry.scope), { signal }).catch(() => unavailableCredential),
					(result) => {
						if (entry.pending !== flight) return;
						delete entry.pending;
						if (!flight.controller.signal.aborted && entries.get(id(entry.scope)) === entry)
							rememberNative(entry, result);
					},
				);
				entry.pending = flight;
			}
			return joinFlight(entry.pending, signal, CREDENTIAL_OPERATION_ABORTED);
		},
		readGitHub(entry: CredentialObservation, signal?: AbortSignal): Promise<string | null> {
			if (entry.github) return Promise.resolve(entry.github.token);
			if (!entry.pendingGitHub || entry.pendingGitHub.controller.signal.aborted) {
				const flight = startFlight(
					(signal) => readGitHubCliToken(entry.scope.host, signal).catch(() => null),
					(token) => {
						if (entry.pendingGitHub !== flight) return;
						delete entry.pendingGitHub;
						if (githubCacheMs <= 0 || flight.controller.signal.aborted || entries.get(id(entry.scope)) !== entry)
							return;
						const timer = setTimeout(() => {
							delete entry.github;
						}, githubCacheMs);
						timer.unref();
						entry.github = { token, timer };
					},
				);
				entry.pendingGitHub = flight;
			}
			return joinFlight(entry.pendingGitHub, signal, null);
		},
		async change(
			scope: CredentialScope,
			action: () => Promise<IntegrationCredentialWriteResult>,
			confirmed: IntegrationCredentialReadResult,
		) {
			const key = id(scope);
			const previous = entries.get(key);
			if (previous) discardEntry(key, previous);
			const entry: CredentialObservation = { scope };
			entries.set(key, entry);
			const mutation = Promise.resolve()
				.then(action)
				.catch(() => unavailableCredential);
			entry.mutation = mutation.then((result) => {
				delete entry.mutation;
				const observation = result.status === "ok" ? confirmed : result;
				if (entries.get(key) === entry && (result.status === "ok" || result.reason !== "aborted"))
					rememberNative(entry, observation);
				return observation;
			});
			return await mutation;
		},
		reset(projectId: string, target?: RuntimeIntegrationTarget, options?: { dropCachedSecret?: boolean }) {
			for (const [key, entry] of entries) {
				if (entry.scope.projectId !== projectId || (target && entry.scope.target !== target)) continue;
				if (options?.dropCachedSecret && !entry.mutation) {
					discardEntry(key, entry);
					continue;
				}
				if (entry.result?.status !== "found") discardNative(entry);
				discardGitHub(entry);
			}
		},
		forget(projectId: string, target?: RuntimeIntegrationTarget, namespace?: string) {
			for (const [key, entry] of entries) {
				const scope = entry.scope;
				if (
					scope.projectId === projectId &&
					(!target || scope.target === target) &&
					(!namespace || scope.credentialNamespace === namespace)
				)
					discardEntry(key, entry);
			}
		},
	};
}

/** One queue covers both credential keys and settings for their project. URL checks and mutations share its turn. */
function createIntegrationMutationQueue() {
	const tails = new Map<string, Promise<unknown>>();
	return async <T>(projectId: string, operation: () => Promise<T>): Promise<T> => {
		const previous = tails.get(projectId) ?? Promise.resolve();
		const pending = previous.catch(() => {}).then(operation);
		tails.set(projectId, pending);
		try {
			return await pending;
		} finally {
			if (tails.get(projectId) === pending) tails.delete(projectId);
		}
	};
}

function targetConfig(settings: RuntimeProjectIntegrationSettings, target: RuntimeIntegrationTarget) {
	return target === "repo_host" ? settings.repoHost : settings.jira;
}

function credentialScope(
	projectId: string,
	target: RuntimeIntegrationTarget,
	snapshot: ProjectIntegrationCleanupSnapshot,
): CredentialScope | null {
	const config = targetConfig(snapshot.settings, target);
	const url = config && normalizeIntegrationBaseUrl(config.baseUrl);
	return url && snapshot.credentialNamespace
		? { projectId, target, host: url.host, credentialNamespace: snapshot.credentialNamespace }
		: null;
}

export function createProjectIntegrationSettingsService(
	options: {
		settingsStore?: ScopedProjectIntegrationSettingsStore;
		credentialStore?: AbortableIntegrationCredentialStore;
		readGitHubCliToken?: GitHubCliTokenReader;
		githubCliCacheMs?: number;
	} = {},
) {
	const settingsStore = options.settingsStore ?? createProjectIntegrationSettingsStore();
	const credentialStore = options.credentialStore ?? createIntegrationCredentialStore();
	const observations = createCredentialObservations(
		credentialStore,
		options.readGitHubCliToken ?? createGitHubCliTokenReader(),
		options.githubCliCacheMs ?? GITHUB_CLI_CACHE_MS,
	);
	const mutate = createIntegrationMutationQueue();

	async function changeCredential(
		projectId: string,
		target: RuntimeIntegrationTarget,
		expectedBaseUrl: string,
		signal: AbortSignal | undefined,
		action: (key: IntegrationCredentialKey) => Promise<IntegrationCredentialWriteResult>,
		confirmed: IntegrationCredentialReadResult,
	): Promise<IntegrationCredentialWriteResult> {
		if (signal?.aborted) return CREDENTIAL_OPERATION_ABORTED;
		const expected = normalizeIntegrationBaseUrl(expectedBaseUrl)?.baseUrl;
		const pending = mutate(projectId, async () => {
			if (signal?.aborted) return CREDENTIAL_OPERATION_ABORTED;
			let snapshot = await settingsStore.loadSnapshot(projectId);
			const configured = targetConfig(snapshot.settings, target)?.baseUrl;
			if (!expected || !configured || normalizeIntegrationBaseUrl(configured)?.baseUrl !== expected)
				return settingsChanged;
			if (signal?.aborted) return CREDENTIAL_OPERATION_ABORTED;
			if (!snapshot.credentialNamespace) {
				await settingsStore.save(projectId, snapshot.settings);
				snapshot = await settingsStore.loadSnapshot(projectId);
			}
			const scope = credentialScope(projectId, target, snapshot);
			if (
				!scope ||
				normalizeIntegrationBaseUrl(targetConfig(snapshot.settings, target)?.baseUrl ?? "")?.baseUrl !== expected
			)
				return settingsChanged;
			if (signal?.aborted) return CREDENTIAL_OPERATION_ABORTED;
			return await observations.change(
				scope,
				async () => (signal?.aborted ? CREDENTIAL_OPERATION_ABORTED : await action(storeKey(scope))),
				confirmed,
			);
		});
		return await waitForCredentialOperation(pending, signal, CREDENTIAL_OPERATION_ABORTED);
	}

	async function authContext(
		projectId: string,
		target: RuntimeIntegrationTarget,
		baseUrl: string,
		signal?: AbortSignal,
	) {
		if (!isIntegrationAuthUrlAllowed(baseUrl) || signal?.aborted) return null;
		const snapshot = await waitForCredentialOperation(settingsStore.loadSnapshot(projectId), signal, null);
		const expected = normalizeIntegrationBaseUrl(baseUrl)?.baseUrl;
		const configured = snapshot && targetConfig(snapshot.settings, target)?.baseUrl;
		if (!snapshot || !expected || normalizeIntegrationBaseUrl(configured ?? "")?.baseUrl !== expected) return null;
		return { scope: credentialScope(projectId, target, snapshot) };
	}

	const service = {
		credentialStoreAvailable: credentialStore.available,
		getSettings: (projectId) => settingsStore.load(projectId),
		captureCredentialCleanupSnapshot: (projectId: string) => settingsStore.loadSnapshot(projectId),
		async saveSettings(
			projectId: string,
			settings: RuntimeProjectIntegrationSettings,
			options?: { runDurableWrite?: <T>(write: () => Promise<T>) => Promise<T> },
		) {
			const normalized = normalizeProjectIntegrationSettings(settings);
			for (const config of [normalized.repoHost, normalized.jira]) {
				if (config && !isIntegrationAuthUrlAllowed(config.baseUrl))
					throw new Error(
						"Integration hosts must use HTTPS. HTTP is allowed only for localhost or a loopback IP address.",
					);
			}
			// Return after the durable settings save. The credential queue, not the caller,
			// still owns and drains old-key deletion before admitting another mutation.
			await new Promise<void>((resolve, reject) => {
				void mutate(projectId, async () => {
					const previous = await settingsStore.loadSnapshot(projectId);
					const runDurableWrite = options?.runDurableWrite ?? (<T>(write: () => Promise<T>) => write());
					await runDurableWrite(() => settingsStore.save(projectId, normalized));
					const current = { settings: normalized, credentialNamespace: previous.credentialNamespace };
					const cleanup: Promise<unknown>[] = [];
					for (const target of INTEGRATION_TARGETS) {
						if (
							JSON.stringify(targetConfig(previous.settings, target)) ===
							JSON.stringify(targetConfig(normalized, target))
						) {
							observations.reset(projectId, target);
							continue;
						}
						observations.forget(projectId, target);
						const oldScope = credentialScope(projectId, target, previous);
						if (oldScope && oldScope.host !== credentialScope(projectId, target, current)?.host) {
							cleanup.push(Promise.resolve().then(() => credentialStore.delete(storeKey(oldScope))));
						}
					}
					resolve();
					await Promise.allSettled(cleanup);
				}).catch(reject);
			});
		},
		async getCredentialState(
			projectId,
			target,
			options?: IntegrationCredentialOperationOptions,
		): Promise<RuntimeIntegrationCredentialState> {
			const signal = options?.signal;
			if (signal?.aborted) return "unavailable";
			const settings = await waitForCredentialOperation(settingsStore.load(projectId), signal, null);
			if (!settings) return "unavailable";
			const auth =
				target === "repo_host" && settings.repoHost
					? await service.resolveRepoHostAuth(projectId, settings.repoHost, options)
					: target === "jira" && settings.jira
						? await service.resolveJiraAuth(projectId, settings.jira, options)
						: missingAuth;
			return signal?.aborted ? "unavailable" : auth.kind === "none" ? auth.state : auth.source;
		},
		resetCredentialBackoff: observations.reset,
		async setCredential(projectId, target, token, expectedBaseUrl, options?: IntegrationCredentialOperationOptions) {
			if (options?.signal?.aborted) return CREDENTIAL_OPERATION_ABORTED;
			if (!runtimeIntegrationCredentialSetRequestSchema.safeParse({ target, token, expectedBaseUrl }).success) {
				return normalizeIntegrationBaseUrl(expectedBaseUrl)
					? { status: "unavailable", reason: "Token must be 1–4096 printable ASCII characters without spaces." }
					: settingsChanged;
			}
			return await changeCredential(
				projectId,
				target,
				expectedBaseUrl,
				options?.signal,
				(key) => credentialStore.write(key, token, options),
				{ status: "found", secret: token },
			);
		},
		async clearCredential(projectId, target, expectedBaseUrl, options?: IntegrationCredentialOperationOptions) {
			return await changeCredential(
				projectId,
				target,
				expectedBaseUrl,
				options?.signal,
				(key) => credentialStore.delete(key, options),
				missingCredential,
			);
		},
		async resolveRepoHostAuth(
			projectId,
			repoHost,
			options?: IntegrationCredentialOperationOptions,
		): Promise<IntegrationAuth> {
			const signal = options?.signal;
			const context = await authContext(projectId, "repo_host", repoHost.baseUrl, signal);
			if (!context || signal?.aborted) return unavailableAuth;
			if (!context.scope) return missingAuth;
			const entry = observations.entryFor(context.scope);
			const result = await observations.read(entry, signal);
			if (signal?.aborted || !observations.isCurrent(entry) || result.status === "unavailable")
				return unavailableAuth;
			if (result.status === "found") return { kind: "bearer", token: result.secret, source: "saved" };
			if (repoHost.kind === "github") {
				const token = await observations.readGitHub(entry, signal);
				if (signal?.aborted || !observations.isCurrent(entry)) return unavailableAuth;
				if (token) return { kind: "bearer", token, source: "cli_fallback" };
			}
			return missingAuth;
		},
		async resolveJiraAuth(
			projectId,
			jira,
			options?: IntegrationCredentialOperationOptions,
		): Promise<IntegrationAuth> {
			const signal = options?.signal;
			const context = await authContext(projectId, "jira", jira.baseUrl, signal);
			if (!context || signal?.aborted) return unavailableAuth;
			const username = jira.username?.trim();
			if (!context.scope || (jira.authMode === "basic" && !username)) return missingAuth;
			const entry = observations.entryFor(context.scope);
			const result = await observations.read(entry, signal);
			if (signal?.aborted || !observations.isCurrent(entry) || result.status === "unavailable")
				return unavailableAuth;
			if (result.status === "missing") return missingAuth;
			if (jira.authMode === "basic" && username)
				return { kind: "basic", token: result.secret, username, source: "saved" };
			return { kind: "bearer", token: result.secret, source: "saved" };
		},
		async forgetProject(projectId, removedSettings?: ProjectIntegrationCleanupSnapshot) {
			await mutate(projectId, async () => {
				const snapshot = removedSettings ?? (await settingsStore.loadSnapshot(projectId));
				if (snapshot.credentialNamespace) observations.forget(projectId, undefined, snapshot.credentialNamespace);
				else if (!removedSettings) observations.forget(projectId);
				const deletions: Promise<unknown>[] = removedSettings ? [] : [settingsStore.remove(projectId)];
				for (const target of INTEGRATION_TARGETS) {
					const key = credentialScope(projectId, target, snapshot);
					if (key) deletions.push(credentialStore.delete(storeKey(key)));
				}
				await Promise.allSettled(deletions);
			});
		},
	} satisfies ProjectIntegrationSettingsService & {
		captureCredentialCleanupSnapshot(projectId: string): Promise<ProjectIntegrationCleanupSnapshot>;
	};
	return service;
}
