import { useCallback, useReducer } from "react";
import { fetchRuntimeConfig } from "@/runtime/runtime-config-query";
import type { RuntimeConfigResponse } from "@/runtime/types";
import { useRuntimeConfigSync } from "@/runtime/use-runtime-config-sync";
import { useTrpcQuery } from "@/runtime/use-trpc-query";
import {
	getProjectPath,
	isProjectMetadataScopeCurrent,
	useProjectMetadataScopeVersion,
} from "@/stores/project-metadata-store";

export interface UseRuntimeProjectConfigResult {
	config: RuntimeConfigResponse | null;
	isLoading: boolean;
	refresh: () => void;
}

export function useRuntimeProjectConfig(
	projectId: string | null,
	{ enabled = true }: { enabled?: boolean } = {},
): UseRuntimeProjectConfigResult {
	const scopeVersion = useProjectMetadataScopeVersion(projectId);
	// Navigation assigns the metadata owner before hydration installs its path.
	// Neither the previous owner's scope nor the pathless generation is usable.
	const ready = enabled && scopeVersion >= 0 && (projectId === null || getProjectPath() !== null);
	// Settings saves refresh both consumers together. React batches those signals
	// into one new query, even if the previous read is still in flight.
	const [refreshVersion, refresh] = useReducer((version: number) => version + 1, 0);
	const queryFn = useCallback(async () => {
		// A child layout effect can retarget metadata before this passive query runs.
		if (!isProjectMetadataScopeCurrent(projectId, scopeVersion)) return null;
		return { projectId, scopeVersion, refreshVersion, config: await fetchRuntimeConfig(projectId) };
	}, [projectId, scopeVersion, refreshVersion]);
	const configQuery = useTrpcQuery({ enabled: ready, queryFn });
	const config =
		ready && configQuery.data?.projectId === projectId && configQuery.data.scopeVersion === scopeVersion
			? configQuery.data.config
			: null;

	useRuntimeConfigSync(ready, refresh);

	return {
		config,
		// Don't open onboarding in the render before the new scope's query effect.
		isLoading: enabled && config === null && (!ready || !configQuery.isError),
		refresh,
	};
}
