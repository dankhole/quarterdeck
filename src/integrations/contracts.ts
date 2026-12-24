// Internal (runtime-only) seams between the integration workstreams. Browser
// contracts live in src/core/api/integrations.ts.
import type {
	RuntimeIntegrationCredentialState,
	RuntimeIntegrationTarget,
	RuntimeJiraSettings,
	RuntimeProjectIntegrationSettings,
	RuntimeRepoHostSettings,
} from "../core/api/integrations.js";
import type { ProjectIntegrationCleanupSnapshot } from "./settings-store.js";

export interface IntegrationCredentialOperationOptions {
	signal?: AbortSignal;
}

/**
 * Identifies one secret. `host` is the normalized `hostname[:port]` of the
 * configured base URL, so changing the configured host never reuses a token
 * for a different server.
 */
export interface IntegrationCredentialKey {
	projectId: string;
	target: RuntimeIntegrationTarget;
	host: string;
}

export type IntegrationCredentialReadResult =
	| { status: "found"; secret: string }
	| { status: "missing" }
	| { status: "unavailable"; reason: string };

export type IntegrationCredentialWriteResult = { status: "ok" } | { status: "unavailable"; reason: string };

/**
 * OS credential store (macOS Keychain, Windows Credential Manager). Every
 * method is bounded by a timeout, never throws, and never logs secrets.
 */
export interface IntegrationCredentialStore {
	readonly available: boolean;
	read(key: IntegrationCredentialKey): Promise<IntegrationCredentialReadResult>;
	write(key: IntegrationCredentialKey, secret: string): Promise<IntegrationCredentialWriteResult>;
	/** Missing entries are success. */
	delete(key: IntegrationCredentialKey): Promise<IntegrationCredentialWriteResult>;
}

/** Durable non-secret per-project settings. Reads never throw: corrupt or missing files read as empty. */
export interface ProjectIntegrationSettingsStore {
	load(projectId: string): Promise<RuntimeProjectIntegrationSettings>;
	save(projectId: string, settings: RuntimeProjectIntegrationSettings): Promise<void>;
	/** Removes the settings file. Used when a project is removed. */
	remove(projectId: string): Promise<void>;
}

/** Resolved auth for one outbound request. Secret-bearing; never serialize or log. */
export type IntegrationAuth =
	| { kind: "bearer"; token: string; source: "saved" | "cli_fallback" }
	| { kind: "basic"; username: string; token: string; source: "saved" }
	| { kind: "none"; state: Exclude<RuntimeIntegrationCredentialState, "saved" | "cli_fallback"> };

/**
 * Owns settings + credentials for a project. Provider code asks this service
 * for auth instead of touching the credential store directly.
 */
export interface ProjectIntegrationSettingsService {
	getSettings(projectId: string): Promise<RuntimeProjectIntegrationSettings>;
	/**
	 * `runDurableWrite` wraps only the local settings-file write (for example in
	 * project admission), so a caller never holds admission while this save waits
	 * behind a slow credential operation in the per-project queue.
	 */
	saveSettings(
		projectId: string,
		settings: RuntimeProjectIntegrationSettings,
		options?: { runDurableWrite?: <T>(write: () => Promise<T>) => Promise<T> },
	): Promise<void>;
	getCredentialState(
		projectId: string,
		target: RuntimeIntegrationTarget,
		options?: IntegrationCredentialOperationOptions,
	): Promise<RuntimeIntegrationCredentialState>;
	/**
	 * Writes only when the saved settings' base URL for `target` normalizes to
	 * the same value as `expectedBaseUrl`; otherwise returns
	 * { status: "unavailable", reason: "settings_changed" } without touching the store.
	 */
	setCredential(
		projectId: string,
		target: RuntimeIntegrationTarget,
		token: string,
		expectedBaseUrl: string,
		options?: IntegrationCredentialOperationOptions,
	): Promise<IntegrationCredentialWriteResult>;
	clearCredential(
		projectId: string,
		target: RuntimeIntegrationTarget,
		expectedBaseUrl: string,
		options?: IntegrationCredentialOperationOptions,
	): Promise<IntegrationCredentialWriteResult>;
	resolveRepoHostAuth(
		projectId: string,
		repoHost: RuntimeRepoHostSettings,
		options?: IntegrationCredentialOperationOptions,
	): Promise<IntegrationAuth>;
	resolveJiraAuth(
		projectId: string,
		jira: RuntimeJiraSettings,
		options?: IntegrationCredentialOperationOptions,
	): Promise<IntegrationAuth>;
	/** Allow a new credential probe after an explicit action. */
	resetCredentialBackoff(
		projectId: string,
		target?: RuntimeIntegrationTarget,
		options?: { dropCachedSecret?: boolean },
	): void;
	/**
	 * Best-effort removal of settings and saved credentials for a removed project.
	 * `removedSettings` is a snapshot taken before the project directory was deleted.
	 */
	forgetProject(projectId: string, removedSettings?: ProjectIntegrationCleanupSnapshot): Promise<void>;
	readonly credentialStoreAvailable: boolean;
}
