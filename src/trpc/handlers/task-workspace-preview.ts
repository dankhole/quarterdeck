import type {
	TaskWorkspacePreviewOpenResponse,
	TaskWorkspacePreviewStatus,
} from "../../core/api/task-workspace-preview";
import type { IRuntimeHostIntegrations, RuntimeHostActionContext } from "../../core/service-interfaces";
import {
	getTaskWorkspacePreviewStatus,
	proveTaskWorkspacePreview,
	type TaskWorkspacePreviewLaunch,
} from "../../server/task-workspace-preview";

export type PreviewSessionLookup = () =>
	| { state: "not_running" }
	| { state: "unconfigured" }
	| { state: "running"; preview: TaskWorkspacePreviewLaunch };

function stalePreview(): TaskWorkspacePreviewStatus & { status: "unavailable" } {
	return {
		status: "unavailable",
		error: "This terminal run is no longer active. Start it again to open its preview.",
	};
}

export async function handleGetTaskWorkspacePreview(lookup: PreviewSessionLookup): Promise<TaskWorkspacePreviewStatus> {
	const initial = lookup();
	if (initial.state === "not_running") return stalePreview();
	if (initial.state === "unconfigured") return { status: "unconfigured" };
	const status = await getTaskWorkspacePreviewStatus(initial.preview);
	const latest = lookup();
	return latest.state === "running" && latest.preview.token === initial.preview.token ? status : stalePreview();
}

export async function handleOpenTaskWorkspacePreview(
	lookup: PreviewSessionLookup,
	host: Pick<IRuntimeHostIntegrations, "openExternalUrl">,
	context: RuntimeHostActionContext,
): Promise<TaskWorkspacePreviewOpenResponse> {
	const initial = lookup();
	if (initial.state === "not_running") return { ok: false, error: stalePreview().error };
	if (initial.state === "unconfigured")
		return { ok: false, error: "This command does not have a configured preview." };
	if (!(await proveTaskWorkspacePreview(initial.preview))) {
		return { ok: false, error: "The preview no longer answers for this run. Check the terminal before opening it." };
	}
	const latest = lookup();
	if (latest.state !== "running" || latest.preview.token !== initial.preview.token) {
		return { ok: false, error: stalePreview().error };
	}
	const result = await host.openExternalUrl(latest.preview.url, context);
	return result.ok ? { ok: true } : { ok: false, error: result.error ?? "Could not open the preview in the browser." };
}
