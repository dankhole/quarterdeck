import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { fetchRuntimeConfig, saveRuntimeConfig } from "@/runtime/runtime-config-query";
import type { RuntimeConfigResponse, RuntimeConfigSaveRequest } from "@/runtime/types";
import { useRuntimeConfigSync } from "@/runtime/use-runtime-config-sync";
import { useTrpcQuery } from "@/runtime/use-trpc-query";

export interface UseRuntimeConfigResult {
	config: RuntimeConfigResponse | null;
	isLoading: boolean;
	isSaving: boolean;
	refresh: () => void;
	/** Rejects on save failure. A superseded dialog or scope returns null. */
	save: (nextConfig: RuntimeConfigSaveRequest) => Promise<RuntimeConfigResponse | null>;
}

export function useRuntimeConfig(
	open: boolean,
	projectId: string | null,
	initialConfig: RuntimeConfigResponse | null = null,
): UseRuntimeConfigResult {
	const scope = useMemo(() => ({ open, projectId }), [open, projectId]);
	const currentScope = useRef<typeof scope | null>(null);
	const [savingScope, setSavingScope] = useState<typeof scope | null>(null);
	const didRetryAfterInitialErrorRef = useRef(false);
	const lastLoggedErrorKeyRef = useRef<string | null>(null);
	const queryFn = useCallback(async () => ({ scope, config: await fetchRuntimeConfig(scope.projectId) }), [scope]);
	const configQuery = useTrpcQuery({
		enabled: open,
		queryFn,
		retainDataOnError: true,
	});
	const setConfigData = configQuery.setData;
	const config = configQuery.data?.scope === scope ? configQuery.data.config : initialConfig;

	useLayoutEffect(() => {
		currentScope.current = scope;
		didRetryAfterInitialErrorRef.current = false;
		lastLoggedErrorKeyRef.current = null;
		return () => {
			currentScope.current = null;
		};
	}, [scope]);

	useEffect(() => {
		if (!open || config !== null) {
			didRetryAfterInitialErrorRef.current = false;
			lastLoggedErrorKeyRef.current = null;
			return;
		}
		if (!configQuery.isError) {
			return;
		}
		const scopeLabel = projectId ?? "global";
		const message = configQuery.error?.message ?? "Unknown runtime config load error.";
		const errorKey = `${scopeLabel}:${message}`;
		if (lastLoggedErrorKeyRef.current !== errorKey) {
			console.warn(`[quarterdeck][settings] runtime.getConfig failed for scope ${scopeLabel}: ${message}`);
			lastLoggedErrorKeyRef.current = errorKey;
		}
		if (didRetryAfterInitialErrorRef.current) {
			return;
		}
		didRetryAfterInitialErrorRef.current = true;
		console.warn(`[quarterdeck][settings] Retrying runtime.getConfig once for scope ${scopeLabel}.`);
		void configQuery.refetch();
	}, [config, configQuery.error, configQuery.isError, configQuery.refetch, open, projectId]);

	const save = useCallback(
		async (nextConfig: RuntimeConfigSaveRequest): Promise<RuntimeConfigResponse | null> => {
			if (!scope.open || currentScope.current !== scope) return null;
			setSavingScope(scope);
			try {
				const saved = await saveRuntimeConfig(scope.projectId, nextConfig);
				if (currentScope.current !== scope) return null;
				setConfigData({ scope, config: saved });
				return saved;
			} catch (error) {
				if (currentScope.current !== scope) return null;
				throw error;
			} finally {
				if (currentScope.current === scope) setSavingScope(null);
			}
		},
		[setConfigData, scope],
	);

	const refresh = useCallback(() => {
		if (currentScope.current === scope) void configQuery.refetch();
	}, [configQuery.refetch, scope]);

	useRuntimeConfigSync(open, refresh);

	return {
		config,
		isLoading: open && configQuery.isLoading && config === null,
		isSaving: savingScope === scope,
		refresh,
		save,
	};
}
