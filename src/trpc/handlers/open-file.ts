import { TRPCError } from "@trpc/server";
import { resolveRuntimeConfigPaths } from "../../config/runtime-config-persistence";
import type { IRuntimeHostIntegrations } from "../../core";
import type { RuntimeTrpcProjectScope } from "../app-router-context";

export async function handleOpenFile(
	projectScope: RuntimeTrpcProjectScope | null,
	input: { filePath: string },
	deps: { hostIntegrations: Pick<IRuntimeHostIntegrations, "openPath"> },
) {
	const { globalConfigPath, projectConfigPath } = resolveRuntimeConfigPaths(projectScope?.projectId ?? null);
	// Settings can ask to open its displayed config, not use Explorer to execute
	// a renderer-selected file. Keep the launch path owned by the runtime.
	const filePath = [globalConfigPath, projectConfigPath].find((path) => path === input.filePath);
	if (!filePath) {
		throw new TRPCError({ code: "BAD_REQUEST", message: "Only the current runtime settings files can be opened." });
	}
	return await deps.hostIntegrations.openPath(filePath, {
		projectId: projectScope?.projectId,
	});
}
