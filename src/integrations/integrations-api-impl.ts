import { createHash } from "node:crypto";
import {
	EMPTY_RUNTIME_PROJECT_INTEGRATION_SETTINGS,
	type RuntimeIntegrationTarget,
	type RuntimeJiraSettings,
	type RuntimeProjectIntegrationSettingsResponse,
	type RuntimeRepoHostSettings,
} from "../core/api/integrations.js";
import { createTaggedLogger } from "../core/runtime-logger.js";
import type { RuntimeTrpcContext } from "../trpc/app-router-context.js";
import type { IntegrationsApi } from "../trpc/integrations-api.js";
import type { IntegrationCredentialWriteResult, ProjectIntegrationSettingsService } from "./contracts.js";
import { type IntegrationFetchResult, IntegrationHttpClient, integrationOutcomeMessage } from "./http-client.js";
import { configuredIntegrationOrigin, integrationWebUrl, parseJiraLink, parsePullRequestLink } from "./link-parsing.js";
import {
	BitbucketBuildEndpointCache,
	fetchBitbucketServerPullRequest,
	testBitbucketServerConnection,
} from "./providers/bitbucket-server.js";
import { fetchGitHubPullRequest, githubApiOrigin, testGitHubConnection } from "./providers/github.js";
import { fetchJiraIssue, testJiraConnection } from "./providers/jira.js";
import { createIntegrationStatusCacheStore, type IntegrationStatusCacheStore } from "./status-cache-store.js";
import { type IntegrationLookup, IntegrationStatusService } from "./status-service.js";

const log = createTaggedLogger("integrations-api");

// Release our caller even if a credential backend cannot cancel an already
// running OS operation. Its eventual result must not be reported as confirmed.
async function readUntilAbort<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
	let cancel: (() => void) | undefined;
	try {
		signal.throwIfAborted();
		const aborted = new Promise<never>((_, reject) => {
			cancel = () => reject(signal.reason);
			signal.addEventListener("abort", cancel, { once: true });
		});
		return await Promise.race([aborted, read()]);
	} finally {
		if (cancel) signal.removeEventListener("abort", cancel);
	}
}

function configurationId(fields: (string | null)[]): string {
	return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function tryFetch<T>(fetchStatus: () => Promise<IntegrationFetchResult<T>>): Promise<IntegrationFetchResult<T>> {
	return Promise.resolve()
		.then(fetchStatus)
		.catch(() => ({ outcome: "error" }));
}

function repoSettingsId(host: RuntimeRepoHostSettings): string {
	return configurationId([host.kind, host.baseUrl]);
}

function jiraSettingsId(host: RuntimeJiraSettings): string {
	return configurationId([host.baseUrl, host.authMode, host.username]);
}

function repoApiOrigin(host: RuntimeRepoHostSettings): string {
	return host.kind === "github" ? githubApiOrigin(host.baseUrl) : (integrationWebUrl(host.baseUrl)?.origin ?? "");
}

async function preview<T>(
	lookup: IntegrationLookup<T>,
	signal: AbortSignal,
): Promise<{
	tracked: boolean;
	outcome: IntegrationFetchResult<T>["outcome"];
	message: string | null;
	preview: T | null;
}> {
	const result = lookup.tracked ? await tryFetch(() => lookup.fetch(signal, false)) : { outcome: lookup.outcome };
	return {
		tracked: lookup.tracked,
		outcome: result.outcome,
		message: integrationOutcomeMessage(result.outcome),
		preview: result.outcome === "ok" ? result.data : null,
	};
}

export function createIntegrationsApi({
	settings,
	withBoard,
	runProjectOperation = async (_scope, operation) => await operation(),
	cache = createIntegrationStatusCacheStore(),
	now = Date.now,
	http = new IntegrationHttpClient(fetch, now),
}: {
	settings: ProjectIntegrationSettingsService;
	runProjectOperation?: RuntimeTrpcContext["runProjectOperation"];
	withBoard: ConstructorParameters<typeof IntegrationStatusService>[0]["withBoard"];
	cache?: IntegrationStatusCacheStore;
	http?: IntegrationHttpClient;
	now?: () => number;
}): { api: IntegrationsApi; status: IntegrationStatusService } {
	// Auth resolution may wait on the credential manager. Check again before
	// sending it, in case the configured host changed or the project was removed.
	async function repoAuth(projectId: string, host: RuntimeRepoHostSettings, signal: AbortSignal) {
		signal.throwIfAborted();
		const auth = await readUntilAbort(signal, () => settings.resolveRepoHostAuth(projectId, host, { signal }));
		const current = (await settings.getSettings(projectId)).repoHost;
		signal.throwIfAborted();
		return current?.kind === host.kind && current.baseUrl === host.baseUrl ? auth : null;
	}

	async function jiraAuth(projectId: string, host: RuntimeJiraSettings, signal: AbortSignal) {
		signal.throwIfAborted();
		const auth = await readUntilAbort(signal, () => settings.resolveJiraAuth(projectId, host, { signal }));
		const current = (await settings.getSettings(projectId)).jira;
		signal.throwIfAborted();
		return current?.baseUrl === host.baseUrl &&
			current.authMode === host.authMode &&
			current.username === host.username
			? auth
			: null;
	}

	const automaticHttp = http.forAutomaticRequests();
	const bitbucketBuildPreferences = new BitbucketBuildEndpointCache(now);
	const pullRequest: ConstructorParameters<typeof IntegrationStatusService>[0]["pullRequest"] = (
		projectId,
		configuration,
		url,
	) => {
		const host = configuration.repoHost;
		const link = parsePullRequestLink(url, host);
		if (!host || !link) return { tracked: false, outcome: "not_configured" };
		if (!configuredIntegrationOrigin(host.baseUrl, link.url, host.kind))
			return { tracked: false, outcome: "not_configured" };
		if (host.kind !== link.provider) return { tracked: false, outcome: "unsupported" };
		const origin = repoApiOrigin(host);
		return {
			tracked: true,
			origin,
			requestCost: host.kind === "bitbucket_server" ? (bitbucketBuildPreferences.get(origin) ? 2 : 3) : 1,
			configurationId: configurationId([host.kind, host.baseUrl, link.url]),
			credentialId: repoSettingsId(host),
			fetch: async (signal, automatic) => {
				const auth = await repoAuth(projectId, host, signal);
				if (!auth) return { outcome: "not_configured" };
				const client = automatic ? automaticHttp : http;
				return host.kind === "github"
					? await fetchGitHubPullRequest(client, host, auth, link, signal)
					: await fetchBitbucketServerPullRequest(client, host, auth, link, signal, bitbucketBuildPreferences);
			},
		};
	};
	const jira: ConstructorParameters<typeof IntegrationStatusService>[0]["jira"] = (projectId, configuration, url) => {
		const host = configuration.jira;
		const link = parseJiraLink(url, host);
		if (!host || !link) return { tracked: false, outcome: "not_configured" };
		const origin = configuredIntegrationOrigin(host.baseUrl, link.url, "jira");
		if (!origin) return { tracked: false, outcome: "not_configured" };
		return {
			tracked: true,
			origin,
			configurationId: configurationId([host.baseUrl, host.authMode, host.username, link.url]),
			credentialId: jiraSettingsId(host),
			fetch: async (signal, automatic) => {
				const auth = await jiraAuth(projectId, host, signal);
				if (!auth) return { outcome: "not_configured" };
				return await fetchJiraIssue(automatic ? automaticHttp : http, host, auth, link, signal);
			},
		};
	};
	const status = new IntegrationStatusService({ settings, http, cache, withBoard, pullRequest, jira, now });

	async function readSettings(projectId: string) {
		try {
			return await settings.getSettings(projectId);
		} catch {
			log.debug("Settings read failed", { outcome: "error" });
			return EMPTY_RUNTIME_PROJECT_INTEGRATION_SETTINGS;
		}
	}

	function resetCredential(projectId: string, target?: RuntimeIntegrationTarget, wasRejected = false) {
		if (wasRejected) settings.resetCredentialBackoff(projectId, target, { dropCachedSecret: true });
		else settings.resetCredentialBackoff(projectId, target);
	}

	async function resetBackoff(projectId: string, target?: RuntimeIntegrationTarget, invalidate = false) {
		resetCredential(projectId, target, !!target && !invalidate && status.hadAuthRejection(projectId, target));
		const configuration = await readSettings(projectId);
		const origins: string[] = [];
		if (target !== "jira" && configuration.repoHost) origins.push(repoApiOrigin(configuration.repoHost));
		const jiraOrigin =
			target !== "repo_host" && configuration.jira && integrationWebUrl(configuration.jira.baseUrl)?.origin;
		if (jiraOrigin) origins.push(jiraOrigin);
		status.resetBackoff(projectId, target, origins, invalidate);
		return configuration;
	}

	async function credentialState(projectId: string, target: RuntimeIntegrationTarget) {
		try {
			return await readUntilAbort(status.signal, () =>
				settings.getCredentialState(projectId, target, { signal: status.signal }),
			);
		} catch {
			return "unavailable" as const;
		}
	}

	async function readSettingsResponse(projectId: string): Promise<RuntimeProjectIntegrationSettingsResponse> {
		const [configuration, repoHost, jira] = await Promise.all([
			readSettings(projectId),
			credentialState(projectId, "repo_host"),
			credentialState(projectId, "jira"),
		]);
		return {
			settings: configuration,
			credentials: { repoHost, jira },
			credentialStoreAvailable: settings.credentialStoreAvailable,
		};
	}

	async function changeCredential(
		projectId: string,
		target: RuntimeIntegrationTarget,
		action: (signal: AbortSignal) => Promise<IntegrationCredentialWriteResult>,
	) {
		const signal = status.signal;
		const result = await readUntilAbort(signal, () => action(signal)).catch(() => null);
		const interrupted = signal.aborted || (result?.status === "unavailable" && result.reason === "aborted");
		if (!interrupted && !(result?.status === "unavailable" && result.reason === "settings_changed")) {
			await resetBackoff(projectId, target, true);
		}
		const response = await readSettingsResponse(projectId);
		if (result?.status !== "ok") {
			log.debug("Credential change failed", { outcome: "error" });
		}
		response.credentialWrite = {
			target,
			status: result?.status === "ok" && !interrupted ? "ok" : "failed",
			message: interrupted
				? "The credential change could not be confirmed. Check the saved token and try again."
				: result?.status === "ok"
					? null
					: result?.reason === "settings_changed"
						? "Settings changed since this form was opened. Reload and try again."
						: result?.status === "unavailable"
							? "The system credential store could not be used."
							: "Could not update the token. Check the saved token and try again.",
		};
		return response;
	}

	const api: IntegrationsApi = {
		getSettings: ({ projectId }) => readSettingsResponse(projectId),
		async saveSettings(scope, input) {
			// Admit the durable write, then release the project gate before observing credentials.
			const { projectId } = scope;
			// Admit only the durable file write, after this save reaches the front of the
			// credential queue; never hold the project gate while waiting behind a prompt.
			await settings.saveSettings(projectId, input.settings, {
				runDurableWrite: (write) => runProjectOperation(scope, write, { allowUnavailable: true }),
			});
			await resetBackoff(projectId, undefined, true);
			return readSettingsResponse(projectId);
		},
		setCredential: ({ projectId }, input) =>
			changeCredential(projectId, input.target, (signal) =>
				settings.setCredential(projectId, input.target, input.token, input.expectedBaseUrl, { signal }),
			),
		clearCredential: ({ projectId }, input) =>
			changeCredential(projectId, input.target, (signal) =>
				settings.clearCredential(projectId, input.target, input.expectedBaseUrl, { signal }),
			),
		async testConnection({ projectId }, { target }) {
			const configuration = await resetBackoff(projectId, target);
			const signal = status.signal;
			const credentialId =
				target === "repo_host" && configuration.repoHost
					? repoSettingsId(configuration.repoHost)
					: target === "jira" && configuration.jira
						? jiraSettingsId(configuration.jira)
						: null;
			const record =
				credentialId && !signal.aborted ? status.beginCredentialTest(projectId, target, credentialId) : null;
			const result = await tryFetch(async () => {
				if (target === "jira") {
					const host = configuration.jira;
					if (!host) return { outcome: "not_configured" };
					const auth = await jiraAuth(projectId, host, signal);
					return auth ? await testJiraConnection(http, host, auth, signal) : { outcome: "not_configured" };
				}
				const host = configuration.repoHost;
				if (!host) return { outcome: "not_configured" };
				const auth = await repoAuth(projectId, host, signal);
				if (!auth) return { outcome: "not_configured" };
				return host.kind === "github"
					? await testGitHubConnection(http, host, auth, signal)
					: await testBitbucketServerConnection(http, host, auth, signal);
			});
			record?.(result.outcome);
			return {
				outcome: result.outcome,
				message: integrationOutcomeMessage(result.outcome),
				checkedAt: now(),
				account: result.outcome === "ok" ? result.data : null,
			};
		},
		async previewPullRequestLink({ projectId }, { url }) {
			const configuration = await readSettings(projectId);
			const link = parsePullRequestLink(url, configuration.repoHost);
			if (!link) return { valid: false, message: "Enter a valid GitHub or Bitbucket Server pull request URL." };
			return {
				valid: true,
				link,
				...(await preview(pullRequest(projectId, configuration, link.url), status.signal)),
			};
		},
		async previewJiraLink({ projectId }, { input }) {
			const configuration = await readSettings(projectId);
			const link = parseJiraLink(input, configuration.jira);
			if (!link) return { valid: false, message: "Enter a Jira issue URL, or an issue key if Jira is configured." };
			return { valid: true, link, ...(await preview(jira(projectId, configuration, link.url), status.signal)) };
		},
		getTaskStatuses: ({ projectId }, input) => status.getStatuses(projectId, input),
		refreshTask: ({ projectId }, { taskId }) =>
			status.refreshTask(projectId, taskId, (target, wasRejected) =>
				resetCredential(projectId, target, wasRejected),
			),
	};
	return { api, status };
}
