import { useEffect, useMemo, useReducer, useState } from "react";
import { fetchProjectState } from "@/runtime/project-state-query";
import { fetchRuntimeConfig } from "@/runtime/runtime-config-query";
import type { RuntimeConfigResponse, RuntimeGitRepositoryInfo, RuntimeProjectSummary } from "@/runtime/types";

const MAX_RECENT_DESTINATIONS = 10;
const LOADING_DELAY_MS = 300;

type DestinationRequest = Pick<RuntimeProjectSummary, "id" | "path" | "folderOnly"> & { version: number };
interface DestinationSettings {
	request: DestinationRequest;
	git: RuntimeGitRepositoryInfo;
	config: Pick<
		RuntimeConfigResponse,
		| "agents"
		| "selectedAgentId"
		| "defaultBaseRef"
		| "defaultUseWorktree"
		| "groupBranchesByFolder"
		| "textGenerationAvailable"
	>;
}

/** Keep only picker metadata, never a board, command revision, or another project's draft. */
export function useTaskDestinationSettings(project: RuntimeProjectSummary | undefined) {
	const [recent, setRecent] = useState<DestinationSettings[]>([]);
	const [notice, setNotice] = useState<{ request: DestinationRequest; status: "slow" | "error" }>();
	const [version, refresh] = useReducer((n: number) => n + 1, 0);
	const { id, path, folderOnly } = project ?? {};
	// Object identity distinguishes visits even on A → B → A. Only this visit can enable Start.
	const request = useMemo(
		() => (id && path ? { id, path, folderOnly, version } : null),
		[id, path, folderOnly, version],
	);
	const settings = recent.find(
		(entry) => entry.request.id === id && entry.request.path === path && entry.request.folderOnly === folderOnly,
	);

	useEffect(() => {
		if (!request) return;
		const controller = new AbortController();
		const timer = setTimeout(() => setNotice({ request, status: "slow" }), LOADING_DELAY_MS);
		const load = async () => {
			try {
				const [state, config] = await Promise.all([
					fetchProjectState(request.id, controller.signal),
					fetchRuntimeConfig(request.id),
				]);
				if (controller.signal.aborted) return;
				if (state.availability?.status === "unavailable" || state.repoPath !== request.path) {
					setNotice({ request, status: "error" });
					return;
				}
				const {
					agents,
					selectedAgentId,
					defaultBaseRef,
					defaultUseWorktree,
					groupBranchesByFolder,
					textGenerationAvailable,
				} = config;
				const next = {
					request,
					git: state.git,
					config: {
						agents,
						selectedAgentId,
						defaultBaseRef,
						defaultUseWorktree,
						groupBranchesByFolder,
						textGenerationAvailable,
					},
				};
				setRecent((previous) =>
					[next, ...previous.filter((entry) => entry.request.id !== request.id)].slice(0, MAX_RECENT_DESTINATIONS),
				);
			} catch {
				if (!controller.signal.aborted) setNotice({ request, status: "error" });
			} finally {
				clearTimeout(timer);
			}
		};
		void load();
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	}, [request]);

	const status = settings?.request === request ? "ready" : notice?.request === request ? notice.status : "pending";
	return { settings, status, refresh };
}
