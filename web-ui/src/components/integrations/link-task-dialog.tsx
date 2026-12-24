import { RUNTIME_INTEGRATION_URL_MAX_LENGTH } from "@runtime-contract";
import { Link } from "lucide-react";
import { useId, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogDescription, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { DIALOG_FIELD_LABEL_CLASS, DIALOG_INPUT_CLASS } from "@/components/ui/dialog-form-styles";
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
	const inputRef = useRef<HTMLInputElement>(null);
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
			contentClassName="overflow-hidden rounded-xl"
			contentStyle={{ width: "calc(100vw - 48px)", maxWidth: 680 }}
			onOpenAutoFocus={(event) => {
				opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
				if (inputRef.current) {
					event.preventDefault();
					inputRef.current.focus({ preventScroll: true });
				}
			}}
			onCloseAutoFocus={(event) => {
				const target = returnFocusTo?.() ?? opener.current;
				if (target?.isConnected && document.activeElement === document.body) {
					event.preventDefault();
					target.focus({ preventScroll: true });
				}
			}}
		>
			<DialogHeader title={title} icon={<Link size={16} />} variant="plain" />
			<form
				className="flex min-h-0 flex-col"
				onSubmit={(event) => {
					event.preventDefault();
					if (preview) confirm();
					else void requestPreview();
				}}
			>
				<DialogBody className="flex flex-col gap-3 px-[18px] pt-1.5 pb-4 text-[13.5px] leading-5 text-text-secondary">
					<DialogDescription id={`${id}-description`} className="m-0">
						Preview the link before saving it to this task.
					</DialogDescription>
					<div className="space-y-[5px]">
						<label htmlFor={id} className={DIALOG_FIELD_LABEL_CLASS}>
							{pr ? "Pull request URL" : "Jira issue URL or key"}
						</label>
						<input
							id={id}
							ref={inputRef}
							type="text"
							maxLength={RUNTIME_INTEGRATION_URL_MAX_LENGTH}
							value={input}
							onChange={(event) => setInput(event.target.value)}
							aria-invalid={!!error}
							autoComplete="off"
							spellCheck={false}
							className={DIALOG_INPUT_CLASS}
						/>
					</div>
					{error ? (
						<p role="alert" className="m-0 text-sm text-readable-status-red">
							{error}
						</p>
					) : null}
					{preview && result ? (
						<div
							role="status"
							className="flex min-w-0 flex-col gap-0.5 border-t border-border pt-2.5 text-[13px]"
						>
							<p className="m-0 font-semibold text-text-primary">
								{preview.kind === "pull_request"
									? `${preview.result.link.namespace}/${preview.result.link.repo} · PR #${preview.result.link.number}`
									: preview.result.link.key}
								{result.outcome === "ok" && verifiedTitle ? ` · ${verifiedTitle}` : ""}
							</p>
							<p className="m-0 truncate font-mono text-xs" title={result.link.url}>
								{result.link.url}
							</p>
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
				<DialogFooter className="px-[18px]">
					<Button size="dialog" onClick={onClose}>
						Cancel
					</Button>
					<Button type="submit" size="dialog" variant="primary" disabled={loading || !input.trim()}>
						{loading ? "Checking link…" : preview ? title : "Preview link"}
					</Button>
				</DialogFooter>
			</form>
		</Dialog>
	);
}
