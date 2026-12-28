import type { RuntimeAppRouter } from "@runtime-trpc";
import { createTRPCProxyClient, httpBatchLink, httpLink, splitLink, TRPCClientError } from "@trpc/client";
import { observeRuntimeAdmissionResponse } from "@/runtime/runtime-client-admission";
import { getRuntimeBrowserClientId } from "@/runtime/runtime-client-id";

interface TrpcErrorDataWithConflictRevision {
	code?: string;
	conflictRevision?: number | null;
}

type RuntimeTrpcClient = ReturnType<typeof createTRPCProxyClient<RuntimeAppRouter>>;

const clientByProjectId = new Map<string, RuntimeTrpcClient>();

export function getRuntimeTrpcClient(projectId: string | null): RuntimeTrpcClient {
	const key = projectId ?? "__unscoped__";
	const existing = clientByProjectId.get(key);
	if (existing) {
		return existing;
	}
	const linkOptions = {
		url: "/api/trpc",
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			const response = await fetch(input, init);
			await observeRuntimeAdmissionResponse(response, init?.signal ?? undefined);
			return response;
		},
		headers: () => ({
			...(projectId ? { "x-quarterdeck-project-id": projectId } : {}),
			"x-quarterdeck-client-id": getRuntimeBrowserClientId(),
		}),
	};
	const created = createTRPCProxyClient<RuntimeAppRouter>({
		links: [
			// Integration and Work calls can wait on remote hosts; keep them out of shared
			// batches so board, Git, and session requests never wait behind a slow host.
			// Retiring a destination or preview must abort its fetch independently of other calls.
			// Slow model discovery must not hold up Pi's cache lookup or the destination project's config.
			splitLink({
				condition: ({ path }) =>
					path === "project.getState" ||
					path === "project.getPreview" ||
					path === "runtime.piModels" ||
					path === "runtime.codexModels" ||
					path.startsWith("integrations.") ||
					path.startsWith("work."),
				true: httpLink(linkOptions),
				false: httpBatchLink(linkOptions),
			}),
		],
	});
	clientByProjectId.set(key, created);
	return created;
}

export function createProjectTrpcClient(projectId: string): RuntimeTrpcClient {
	return getRuntimeTrpcClient(projectId);
}

function readTrpcErrorData(error: TRPCClientError<RuntimeAppRouter>): TrpcErrorDataWithConflictRevision | null {
	const data = error.data as TrpcErrorDataWithConflictRevision | undefined;
	if (!data || typeof data !== "object") {
		return null;
	}
	return data;
}

export function readTrpcConflictRevision(error: unknown): number | null {
	if (!(error instanceof TRPCClientError)) {
		return null;
	}
	const data = readTrpcErrorData(error);
	if (data?.code !== "CONFLICT") {
		return null;
	}
	return typeof data.conflictRevision === "number" ? data.conflictRevision : null;
}
