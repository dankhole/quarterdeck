import { useCallback, useRef } from "react";
import { showAppToast } from "@/components/app-toaster";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

interface UseTitleActionsInput {
	currentProjectId: string | null;
}

export interface UseTitleActionsResult {
	handleRegenerateTitleTask: (taskId: string) => void;
	handleUpdateTaskTitle: (taskId: string, title: string) => void;
}

export function useTitleActions({ currentProjectId }: UseTitleActionsInput): UseTitleActionsResult {
	const regenerating = useRef(new Set<string>());
	const handleRegenerateTitleTask = useCallback(
		async (taskId: string) => {
			if (!currentProjectId) {
				showAppToast({ message: "No project is open. Open the task’s project and try again.", intent: "danger" });
				return;
			}
			const toastKey = `regenerate-title:${JSON.stringify([currentProjectId, taskId])}`;
			showAppToast({ message: "Generating title…", timeout: 30_000 }, toastKey);
			if (regenerating.current.has(toastKey)) return;
			regenerating.current.add(toastKey);
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const result = await trpcClient.project.regenerateTaskTitle.mutate({ taskId });
				if (!result.ok) {
					showAppToast({ message: result.error ?? "Could not regenerate title", intent: "danger" }, toastKey);
				} else if (result.unchanged) {
					showAppToast({ message: "Kept the current title" }, toastKey);
				} else {
					showAppToast({ message: "Title generation complete", intent: "success" }, toastKey);
				}
			} catch (err) {
				console.error("[title-actions] regenerate mutation threw", {
					taskId,
					projectId: currentProjectId,
					error: err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : err,
				});
				showAppToast({ message: "Could not regenerate title", intent: "danger" }, toastKey);
			} finally {
				regenerating.current.delete(toastKey);
			}
		},
		[currentProjectId],
	);

	const handleUpdateTaskTitle = useCallback(
		(taskId: string, title: string) => {
			if (!currentProjectId) {
				console.warn("[title-actions] update skipped: no current project", { taskId });
				return;
			}
			const trpcClient = getRuntimeTrpcClient(currentProjectId);
			void trpcClient.project.updateTaskTitle
				.mutate({ taskId, title })
				.then((result) => {
					if (!result.ok) showAppToast({ message: "Could not update title", intent: "danger" });
				})
				.catch((err: unknown) => {
					console.error("[title-actions] update mutation threw", {
						taskId,
						projectId: currentProjectId,
						titleLength: title.length,
						error: err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : err,
					});
					showAppToast({ message: "Could not update title", intent: "danger" });
				});
		},
		[currentProjectId],
	);

	return { handleRegenerateTitleTask, handleUpdateTaskTitle };
}
