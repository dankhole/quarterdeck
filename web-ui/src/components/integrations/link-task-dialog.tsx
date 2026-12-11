import { RUNTIME_INTEGRATION_URL_MAX_LENGTH } from "@runtime-contract";
import { useId, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import {
	type IntegrationLinkKind,
	type TaskLinkChange,
	useLinkTaskDialog,
} from "@/hooks/integrations/use-link-task-dialog";
import { integrationOutcomeLabels } from "@/utils/integration-status-presentation";

export function LinkTaskDialog({
	projectId,
	kind,
	replacing,
	onConfirm,
	onClose,
	returnFocusTo,
}: {
	projectId: string;
	kind: IntegrationLinkKind;
	replacing: boolean;
	onConfirm: (link: TaskLinkChange) => void;
	onClose: () => void;
	returnFocusTo?: () => HTMLElement | null;
}): React.ReactElement {
	const id = useId();
	const opener = useRef<HTMLElement | null>(null);
	const pr = kind === "pull_request";
	const action = replacing ? "Replace" : "Link";
	const title = `${action} ${pr ? "pull request" : "Jira issue"}`;
	const { input, setInput, requestPreview, confirm, preview, loading, error } = useLinkTaskDialog(
		projectId,
		kind,
		onConfirm,
	);
	const result = preview?.result;
	const verifiedTitle =
		preview?.kind === "pull_request" ? preview.result.preview?.title : preview?.result.preview?.summary;

	return (
		<Dialog
			open
			onOpenChange={(open) => !open && onClose()}
			contentAriaDescribedBy={`${id}-description`}
			onOpenAutoFocus={() => {
				opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
			}}
			onCloseAutoFocus={(event) => {
				const target = returnFocusTo?.() ?? opener.current;
				if (target?.isConnected && document.activeElement === document.body) {
					event.preventDefault();
					target.focus({ preventScroll: true });
				}
			}}
		>
			<DialogHeader title={title} />
			<form
				className="flex min-h-0 flex-col"
				onSubmit={(event) => {
					event.preventDefault();
					if (preview) confirm();
					else void requestPreview();
				}}
			>
				<DialogBody className="space-y-3">
					<DialogDescription id={`${id}-description`} className="m-0 text-sm text-text-secondary">
						Preview the link before saving it to this task.
					</DialogDescription>
					<div className="space-y-1">
						<label htmlFor={id} className="block text-sm font-medium text-text-primary">
							{pr ? "Pull request URL" : "Jira issue URL or key"}
						</label>
						<input
							id={id}
							type="text"
							maxLength={RUNTIME_INTEGRATION_URL_MAX_LENGTH}
							value={input}
							onChange={(event) => setInput(event.target.value)}
							aria-invalid={!!error}
							autoComplete="off"
							spellCheck={false}
							className="w-full min-w-0 rounded-md border border-border-bright bg-surface-2 px-3 py-2 text-sm focus-visible:outline-2 focus-visible:outline-border-focus"
						/>
					</div>
					{error ? (
						<p role="alert" className="m-0 text-sm text-status-red">
							{error}
						</p>
					) : null}
					{preview && result ? (
						<div role="status" className="space-y-1 border-t border-border pt-3 text-sm">
							<p className="m-0 font-semibold text-text-primary">
								{preview.kind === "pull_request"
									? `${preview.result.link.namespace}/${preview.result.link.repo} · PR #${preview.result.link.number}`
									: preview.result.link.key}
								{result.outcome === "ok" && verifiedTitle ? ` · ${verifiedTitle}` : ""}
							</p>
							<p className="m-0 text-text-secondary">{result.link.url}</p>
							{!result.tracked ? (
								<p className="m-0 text-text-secondary">
									The link will open, but Quarterdeck won’t fetch its status.
								</p>
							) : result.outcome !== "ok" ? (
								<p className="m-0 text-status-orange">
									{integrationOutcomeLabels[result.outcome]}. You can still save this link.
								</p>
							) : null}
						</div>
					) : null}
				</DialogBody>
				<DialogFooter>
					<Button onClick={onClose}>Cancel</Button>
					<Button type="submit" variant="primary" disabled={loading || !input.trim()}>
						{loading ? "Checking link…" : preview ? title : "Preview link"}
					</Button>
				</DialogFooter>
			</form>
		</Dialog>
	);
}
