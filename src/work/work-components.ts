import { isIsolatedIntegrationRuntime } from "../integrations/credential-store.js";
import { createWorkActionExecutors } from "./actions/index.js";
import { createDatadogSourceConnector } from "./sources/datadog/index.js";
import { createJenkinsSourceConnector } from "./sources/jenkins/index.js";
import { createJiraSourceConnector } from "./sources/jira/index.js";
import { createOutlookSourceConnector } from "./sources/outlook/index.js";
import { createPagerDutySourceConnector } from "./sources/pagerduty/index.js";
import { createPullRequestSourceConnector } from "./sources/pull-requests/index.js";
import { createSlackSourceConnector } from "./sources/slack/index.js";
import { createWorkReviewContextProvider, createWorkSuggestionRunner } from "./suggestions/index.js";
import { createWorkCredentialBackend, createWorkHttpClient, WorkCredentials } from "./work-adapters.js";
import { hasWorkCommit, prepareWorkPullRequestBranch } from "./work-prepare-branch.js";
import { createReadOnlyWorkHttpClient } from "./work-read-http.js";
import { WORK_SOURCES } from "./work-scheduler.js";
import { WorkService, type WorkServiceDependencies } from "./work-service.js";
import { createSyntheticSourceConnector } from "./work-synthetic-source.js";

export function createRuntimeWorkService({
	stateHome,
	resolveProjectPath,
	listProjectTasks,
	publishNotification,
}: Pick<WorkServiceDependencies, "stateHome" | "resolveProjectPath" | "listProjectTasks" | "publishNotification">) {
	const isolated = isIsolatedIntegrationRuntime(process.env);
	const http = isolated
		? {
				request: async () =>
					({
						kind: "unreachable",
						message: "Network is disabled for synthetic Work data.",
						notSent: true,
					}) as const,
			}
		: createWorkHttpClient();
	const credentials = new WorkCredentials(createWorkCredentialBackend());
	return new WorkService({
		stateHome,
		resolveProjectPath,
		listProjectTasks,
		publishNotification,
		credentials,
		http,
		preparePullRequestBranch: isolated ? async () => false : prepareWorkPullRequestBranch,
		hasCommit: isolated ? async () => false : hasWorkCommit,
		connectors: isolated
			? WORK_SOURCES.map(createSyntheticSourceConnector)
			: [
					createPullRequestSourceConnector(),
					createJiraSourceConnector(),
					createSlackSourceConnector(),
					createJenkinsSourceConnector(),
					createPagerDutySourceConnector(),
					createDatadogSourceConnector(),
					createOutlookSourceConnector(),
				],
		runner: isolated
			? {
					isAvailable: () => false,
					run: async () => ({ ok: false, error: "AI is disabled for synthetic Work data.", costUsd: null }),
				}
			: createWorkSuggestionRunner(),
		executors: createWorkActionExecutors(),
		review: isolated
			? {
					diffFor: async () => ({ ok: false, error: "Synthetic items do not fetch diffs." }),
					ensureReviewWorktree: async () => ({
						ok: false,
						error: "Synthetic items do not create review worktrees.",
					}),
					cleanup: async () => {},
				}
			: createWorkReviewContextProvider({
					http: createReadOnlyWorkHttpClient(http),
					credentialsFor: (id) => credentials.forProfile(id),
					resolveProjectPath,
					stateHome,
				}),
	});
}
