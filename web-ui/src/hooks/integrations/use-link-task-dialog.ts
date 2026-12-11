import type {
	RuntimeJiraLinkPreviewResponse,
	RuntimePullRequestLinkPreviewResponse,
	RuntimeTaskJiraLink,
	RuntimeTaskPullRequestLink,
} from "@runtime-contract";
import { useEffect, useRef, useState } from "react";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

export type IntegrationLinkKind = "pull_request" | "jira";
export type TaskLinkChange =
	| { kind: "pull_request"; value: RuntimeTaskPullRequestLink | null }
	| { kind: "jira"; value: RuntimeTaskJiraLink | null };

type ValidPreview =
	| { kind: "pull_request"; result: Extract<RuntimePullRequestLinkPreviewResponse, { valid: true }> }
	| { kind: "jira"; result: Extract<RuntimeJiraLinkPreviewResponse, { valid: true }> };

export interface UseLinkTaskDialogResult {
	input: string;
	setInput: (value: string) => void;
	preview: ValidPreview | null;
	loading: boolean;
	error: string | null;
	requestPreview: () => Promise<void>;
	confirm: () => void;
}

export function useLinkTaskDialog(
	projectId: string,
	kind: IntegrationLinkKind,
	onConfirm: (link: TaskLinkChange) => void,
): UseLinkTaskDialogResult {
	const [input, setInput] = useState("");
	const [preview, setPreview] = useState<ValidPreview | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const pending = useRef<AbortController | null>(null);
	useEffect(() => () => pending.current?.abort(), []);

	const changeInput = (value: string) => {
		pending.current?.abort();
		pending.current = null;
		setInput(value);
		setPreview(null);
		setLoading(false);
		setError(null);
	};

	const requestPreview = async () => {
		const text = input.trim();
		if (!text || pending.current || preview) return;
		const controller = new AbortController();
		pending.current = controller;
		setLoading(true);
		setError(null);
		try {
			const api = getRuntimeTrpcClient(projectId).integrations;
			const options = { signal: controller.signal };
			const result =
				kind === "pull_request"
					? ({ kind, result: await api.previewPullRequestLink.mutate({ url: text }, options) } as const)
					: ({ kind, result: await api.previewJiraLink.mutate({ input: text }, options) } as const);
			if (!controller.signal.aborted) {
				if (!result.result.valid) setError(result.result.message);
				else if (result.kind === "pull_request" && result.result.valid)
					setPreview({ kind: result.kind, result: result.result });
				else if (result.kind === "jira" && result.result.valid)
					setPreview({ kind: result.kind, result: result.result });
			}
		} catch {
			if (!controller.signal.aborted) setError("Could not preview this link. Try again.");
		} finally {
			if (pending.current === controller && !controller.signal.aborted) {
				pending.current = null;
				setLoading(false);
			}
		}
	};

	const confirm = () => {
		if (!preview) return;
		const identity = { linkId: crypto.randomUUID(), linkedAt: Date.now() };
		if (preview.kind === "pull_request")
			onConfirm({ kind: preview.kind, value: { ...preview.result.link, ...identity } });
		else onConfirm({ kind: preview.kind, value: { ...preview.result.link, ...identity } });
	};

	return { input, setInput: changeInput, preview, loading, error, requestPreview, confirm };
}
