import type {
	RuntimeIntegrationCredentialClearRequest,
	RuntimeIntegrationCredentialSetRequest,
	RuntimeIntegrationTestConnectionRequest,
	RuntimeIntegrationTestConnectionResponse,
	RuntimeJiraLinkPreviewRequest,
	RuntimeJiraLinkPreviewResponse,
	RuntimeProjectIntegrationSettingsResponse,
	RuntimeProjectIntegrationSettingsSaveRequest,
	RuntimePullRequestLinkPreviewRequest,
	RuntimePullRequestLinkPreviewResponse,
	RuntimeTaskIntegrationRefreshRequest,
	RuntimeTaskIntegrationStatusRequest,
	RuntimeTaskIntegrationStatusResponse,
} from "../core/api/integrations.js";
import type { RuntimeTrpcProjectScope } from "./app-router-context";

/**
 * Browser-facing integration operations. Every method is project-scoped and
 * must resolve (never reject) for network, credential, or host failures:
 * those are reported as typed outcomes. Only input-validation or project-scope
 * errors may reject.
 */
export interface IntegrationsApi {
	getSettings(scope: RuntimeTrpcProjectScope): Promise<RuntimeProjectIntegrationSettingsResponse>;
	saveSettings(
		scope: RuntimeTrpcProjectScope,
		input: RuntimeProjectIntegrationSettingsSaveRequest,
	): Promise<RuntimeProjectIntegrationSettingsResponse>;
	setCredential(
		scope: RuntimeTrpcProjectScope,
		input: RuntimeIntegrationCredentialSetRequest,
	): Promise<RuntimeProjectIntegrationSettingsResponse>;
	clearCredential(
		scope: RuntimeTrpcProjectScope,
		input: RuntimeIntegrationCredentialClearRequest,
	): Promise<RuntimeProjectIntegrationSettingsResponse>;
	testConnection(
		scope: RuntimeTrpcProjectScope,
		input: RuntimeIntegrationTestConnectionRequest,
	): Promise<RuntimeIntegrationTestConnectionResponse>;
	previewPullRequestLink(
		scope: RuntimeTrpcProjectScope,
		input: RuntimePullRequestLinkPreviewRequest,
	): Promise<RuntimePullRequestLinkPreviewResponse>;
	previewJiraLink(
		scope: RuntimeTrpcProjectScope,
		input: RuntimeJiraLinkPreviewRequest,
	): Promise<RuntimeJiraLinkPreviewResponse>;
	/** Returns cached entries immediately and schedules bounded background refresh for due entries. */
	getTaskStatuses(
		scope: RuntimeTrpcProjectScope,
		input: RuntimeTaskIntegrationStatusRequest,
	): Promise<RuntimeTaskIntegrationStatusResponse>;
	/** Forces a refresh of the task's current links, awaiting it within a bounded deadline. */
	refreshTask(
		scope: RuntimeTrpcProjectScope,
		input: RuntimeTaskIntegrationRefreshRequest,
	): Promise<RuntimeTaskIntegrationStatusResponse>;
}
