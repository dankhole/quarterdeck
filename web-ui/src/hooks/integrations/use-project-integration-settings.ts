import type {
	RuntimeIntegrationTarget,
	RuntimeIntegrationTestConnectionResponse,
	RuntimeProjectIntegrationSettings,
	RuntimeProjectIntegrationSettingsResponse,
} from "@runtime-contract";
import { useCallback, useRef, useState } from "react";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import { useTrpcQuery } from "@/runtime/use-trpc-query";

export interface UseProjectIntegrationSettingsResult {
	data: RuntimeProjectIntegrationSettingsResponse | null;
	isLoading: boolean;
	loadFailed: boolean;
	reload: () => void;
	busy: boolean;
	mutationError: { message: string; target?: RuntimeIntegrationTarget } | null;
	saveSettings: (settings: RuntimeProjectIntegrationSettings) => Promise<boolean>;
	setCredential: (target: RuntimeIntegrationTarget, token: string, expectedBaseUrl: string) => Promise<boolean>;
	clearCredential: (target: RuntimeIntegrationTarget, expectedBaseUrl: string) => Promise<boolean>;
	testConnection: (target: RuntimeIntegrationTarget) => Promise<RuntimeIntegrationTestConnectionResponse | null>;
}

/** The settings dialog keeps its opening project pinned for the life of this hook. */
export function useProjectIntegrationSettings(
	projectId: string,
	enabled: boolean,
): UseProjectIntegrationSettingsResult {
	const api = useCallback(() => getRuntimeTrpcClient(projectId).integrations, [projectId]);
	const queryFn = useCallback(async () => await api().getSettings.query(), [api]);
	const query = useTrpcQuery<RuntimeProjectIntegrationSettingsResponse>({ enabled, queryFn });
	const [busy, setBusy] = useState(false);
	const [mutationError, setMutationError] = useState<UseProjectIntegrationSettingsResult["mutationError"]>(null);
	const inFlight = useRef(false);

	const run = async <T>(
		action: () => Promise<T>,
		message: string,
		target?: RuntimeIntegrationTarget,
	): Promise<T | null> => {
		if (inFlight.current) return null;
		inFlight.current = true;
		setBusy(true);
		setMutationError(null);
		try {
			return await action();
		} catch {
			// Never display a transport/validation exception from a write-only-token operation.
			setMutationError({ message, target });
			return null;
		} finally {
			inFlight.current = false;
			setBusy(false);
		}
	};

	const update = async (
		action: () => Promise<RuntimeProjectIntegrationSettingsResponse>,
		message: string,
		credentialChange?: { target: RuntimeIntegrationTarget; setting: boolean },
	) => {
		const response = await run(action, message, credentialChange?.target);
		if (!response) return false;
		query.setData(response);
		if (!credentialChange) return true;

		const { target, setting } = credentialChange;
		const receipt = response.credentialWrite?.target === target ? response.credentialWrite : null;
		const state = response.credentials[target === "repo_host" ? "repoHost" : "jira"];
		const stateMatches = setting ? state === "saved" : state === "missing" || state === "cli_fallback";
		if (receipt?.status === "ok" && stateMatches) return true;
		setMutationError({ target, message: (receipt?.status === "failed" && receipt.message) || message });
		return false;
	};

	return {
		data: query.data,
		isLoading: query.isLoading,
		loadFailed: query.isError,
		reload: () => void query.refetch(),
		busy,
		mutationError,
		saveSettings: (settings) =>
			update(
				() => api().saveSettings.mutate({ settings }),
				"Could not save integration settings. Check the host URLs and try again.",
			),
		setCredential: (target, token, expectedBaseUrl) =>
			update(
				() => api().setCredential.mutate({ target, token, expectedBaseUrl }),
				"Could not confirm the token was saved. Check the token or unlock the credential store and try again.",
				{ target, setting: true },
			),
		clearCredential: (target, expectedBaseUrl) =>
			update(
				() => api().clearCredential.mutate({ target, expectedBaseUrl }),
				"Could not confirm the token was removed. Check the credential store and try again.",
				{ target, setting: false },
			),
		testConnection: (target) =>
			run(() => api().testConnection.mutate({ target }), "Could not test the connection. Try again."),
	};
}
