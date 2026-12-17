import type {
	WorkAction,
	WorkActionPayload,
	WorkItem,
	WorkItemDetailResponse,
	workApproveActionRequestSchema,
} from "@runtime-contract";
import { useId, useLayoutEffect, useRef, useState } from "react";
import type { z } from "zod";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { isWorkConflict } from "@/hooks/work/work-queries";
import { WorkHttpsLink } from "./work-https-link";
import { WorkItemSourceLink, WorkSourceText } from "./work-item-source";

const ACTION_STATUS: Record<WorkAction["status"], string> = {
	proposed: "Awaiting approval",
	executing: "Sending…",
	succeeded: "Completed",
	failed: "Failed",
	unknown_outcome: "Outcome unknown",
	discarded: "Discarded",
	blocked: "Blocked",
};
const ACTION_KIND: Record<WorkActionPayload["kind"], string> = {
	pr_comment: "Pull request comment",
	pr_reply: "Pull request reply",
	pr_task: "Pull request task",
	pr_review_status: "Pull request review status",
	pr_resolve_thread: "Resolve pull request thread",
	jira_comment: "Jira comment",
	jira_transition: "Jira status change",
	jira_assign_self: "Assign Jira issue to me",
	slack_reply: "Slack reply",
	slack_react: "Slack reaction",
	jenkins_rebuild: "Rebuild in Jenkins",
	pagerduty_acknowledge: "Acknowledge incident",
	pagerduty_resolve: "Resolve incident",
	pagerduty_note: "Add PagerDuty note",
};

export function WorkActionSummary({ action }: { action: WorkAction }) {
	return (
		<>
			<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
				<strong className="font-semibold">{ACTION_KIND[action.payload.kind]}</strong>
				<span
					className={
						action.status === "unknown_outcome" || action.status === "blocked"
							? "text-readable-status-orange"
							: "text-text-secondary"
					}
				>
					{ACTION_STATUS[action.status]}
					{action.practice ? " · Practice mode" : ""}
				</span>
			</div>
			<p className="whitespace-pre-wrap wrap-anywhere text-text-secondary">{action.preview}</p>
			{action.message && <p className="wrap-anywhere text-text-secondary">{action.message}</p>}
			{action.resultUrl && <WorkHttpsLink url={action.resultUrl}>Open result</WorkHttpsLink>}
		</>
	);
}

function formatPayloadField(field: string): string {
	return `${field.charAt(0).toUpperCase()}${field.slice(1).replace(/[A-Z]/g, (letter) => ` ${letter.toLowerCase()}`)}`;
}

function sameProposal(reviewed: WorkAction, current: WorkAction | undefined): boolean {
	return (
		current?.status === "proposed" &&
		current.id === reviewed.id &&
		current.payloadHash === reviewed.payloadHash &&
		current.preview === reviewed.preview &&
		current.practice === reviewed.practice &&
		current.basedOnVersion === reviewed.basedOnVersion
	);
}

function hasSourceChange(reviewed: WorkAction, item: WorkItem): boolean {
	return reviewed.payload.kind !== "pr_review_status" && item.sourceVersion !== reviewed.basedOnVersion;
}

type ApprovalConflict = "refreshing" | "source_changed" | "proposal_changed" | "refresh_failed";

export function WorkActionApproval({
	reviewed,
	current,
	item,
	blockedReason,
	onClose,
	onApprove,
	onRefreshItem,
}: {
	reviewed: WorkAction;
	current: WorkAction | undefined;
	item: WorkItem;
	blockedReason?: string;
	onClose: () => void;
	onApprove: (input: z.input<typeof workApproveActionRequestSchema>) => Promise<unknown>;
	onRefreshItem: () => Promise<WorkItemDetailResponse | null>;
}) {
	const submitting = useRef(false);
	const latestSource = useRef<HTMLElement>(null);
	const latestSourceId = useId();
	const [pending, setPending] = useState(false);
	const [showLatest, setShowLatest] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [conflict, setConflict] = useState<ApprovalConflict | null>(null);
	const changed = !sameProposal(reviewed, current);
	const sourceChanged = hasSourceChange(reviewed, item);
	const canConfirm =
		!blockedReason &&
		!pending &&
		!changed &&
		!error &&
		(conflict === null || (conflict === "source_changed" && sourceChanged));

	useLayoutEffect(() => {
		if (showLatest && sourceChanged) {
			latestSource.current?.focus({ preventScroll: true });
			latestSource.current?.scrollIntoView?.({ block: "start" });
		}
	}, [showLatest, sourceChanged]);

	const confirm = async () => {
		if (!canConfirm || submitting.current) return;
		submitting.current = true;
		setPending(true);
		try {
			await onApprove({
				actionId: reviewed.id,
				payloadHash: reviewed.payloadHash,
				...(sourceChanged ? { acknowledgeSourceChange: true } : {}),
			});
			onClose();
		} catch (cause) {
			if (isWorkConflict(cause)) {
				setConflict("refreshing");
				const fresh = await onRefreshItem().catch(() => null);
				const refreshed = fresh?.actions.find(({ id }) => id === reviewed.id);
				if (!fresh) setConflict("refresh_failed");
				else if (!sourceChanged && sameProposal(reviewed, refreshed) && hasSourceChange(reviewed, fresh.item)) {
					// The server saw a source change before this renderer. Never retry on its own.
					setConflict("source_changed");
				} else setConflict("proposal_changed");
			} else setError(cause instanceof Error ? cause.message : "Could not approve this action.");
		} finally {
			submitting.current = false;
			setPending(false);
		}
	};
	const { kind, ...fields } = reviewed.payload;
	const parameters = reviewed.payload.kind === "jenkins_rebuild" ? reviewed.payload.parameters : undefined;
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !pending) onClose();
			}}
		>
			<DialogHeader title="Review and approve" />
			<DialogBody className="space-y-4 text-sm">
				{blockedReason && (
					<p role="status" className="text-text-secondary">
						{blockedReason}
					</p>
				)}
				{sourceChanged && (
					<div className="space-y-2 rounded-md border border-status-orange/50 bg-status-orange/10 p-3">
						<p role="alert" className="font-semibold text-readable-status-orange">
							The conversation or source changed after this was drafted.
						</p>
						<p>Review the latest content before approving this exact proposal.</p>
						<Button
							size="sm"
							disabled={pending}
							aria-expanded={showLatest}
							aria-controls={showLatest ? latestSourceId : undefined}
							onClick={() => setShowLatest(!showLatest)}
						>
							{showLatest ? "Hide latest source content" : "View latest source content"}
						</Button>
						{showLatest && (
							<section
								ref={latestSource}
								id={latestSourceId}
								aria-label="Latest source content"
								tabIndex={-1}
								className="max-h-64 space-y-2 overflow-auto rounded-md bg-editor p-3 focus-visible:outline-2 focus-visible:outline-border-focus"
							>
								<h3 className="font-semibold">{item.title}</h3>
								{item.changeNote && <p className="text-text-secondary">{item.changeNote}</p>}
								<WorkItemSourceLink item={item} />
								{!item.body && item.messages.length === 0 && (
									<p className="text-text-secondary">No message or description is available in Work.</p>
								)}
								<WorkSourceText item={item} />
							</section>
						)}
					</div>
				)}
				{conflict === "refreshing" && (
					<p role="status" className="text-text-secondary">
						Checking the latest source and proposal…
					</p>
				)}
				<p className="text-text-secondary">Check the exact destination and content before approving.</p>
				<p className="font-semibold">
					{ACTION_KIND[kind]}
					{reviewed.practice ? " · Practice mode" : ""}
				</p>
				<p className="whitespace-pre-wrap wrap-anywhere">{reviewed.preview}</p>
				<dl className="space-y-2 rounded-md border border-border p-3">
					{Object.entries(fields)
						.filter(([key]) => key !== "parameters")
						.map(([key, value]) => (
							<div key={key}>
								<dt className="text-xs font-semibold text-text-secondary">{formatPayloadField(key)}</dt>
								<dd className="whitespace-pre-wrap wrap-anywhere">
									{value === null ? "Not set" : String(value)}
								</dd>
							</div>
						))}
					{parameters && Object.keys(parameters).length > 0 && (
						<div>
							<dt className="text-xs font-semibold text-text-secondary">Build parameters</dt>
							<dd>
								<dl className="space-y-1 pl-3">
									{Object.entries(parameters).map(([name, value]) => (
										<div key={name} className="wrap-anywhere">
											<dt className="inline font-medium">{name}: </dt>
											<dd className="inline whitespace-pre-wrap">{value === "" ? "(empty)" : value}</dd>
										</div>
									))}
								</dl>
							</dd>
						</div>
					)}
				</dl>
				{(changed || conflict === "proposal_changed") && (
					<p role="alert" className="text-readable-status-orange">
						This proposal changed or is no longer available. Close this preview and review the current proposal.
					</p>
				)}
				{(error || conflict === "refresh_failed") && (
					<p role="alert" className="text-readable-status-orange">
						{error ?? "Could not load the latest item. Close this preview and refresh the item before approving."}
					</p>
				)}
			</DialogBody>
			<DialogFooter>
				<Button size="dialog" disabled={pending} onClick={onClose}>
					Cancel
				</Button>
				<Button
					size="dialog"
					variant="primary"
					disabled={!canConfirm}
					onClick={() => {
						void confirm();
					}}
				>
					{pending ? "Approving…" : sourceChanged ? "Send anyway" : "Approve this action"}
				</Button>
			</DialogFooter>
		</Dialog>
	);
}

export function WorkActionEditor({
	payload,
	blockedReason,
	onClose,
	onSave,
}: {
	payload: WorkActionPayload;
	blockedReason?: string;
	onClose: () => void;
	onSave: (payload: WorkActionPayload) => Promise<unknown>;
}) {
	const [draft, setDraft] = useState(payload);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const valid =
		"text" in draft
			? draft.text.trim().length > 0
			: draft.kind === "slack_react"
				? /^[a-z0-9_+-]{1,64}$/.test(draft.emoji)
				: true;
	const fieldClass =
		"w-full rounded-md border border-border bg-field p-2 text-sm focus-visible:outline-2 focus-visible:outline-border-focus";
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
		>
			<DialogHeader title={ACTION_KIND[payload.kind]} />
			<DialogBody className="space-y-3">
				{blockedReason ? (
					<p role="status" className="text-sm text-text-secondary">
						{blockedReason}
					</p>
				) : (
					<p className="text-sm text-text-secondary">Saving the proposal does not send it.</p>
				)}
				{"text" in draft && (
					<label className="block space-y-1 text-sm">
						{draft.kind === "pagerduty_note" ? "Incident note" : "Message"}
						<textarea
							autoFocus
							value={draft.text}
							maxLength={draft.kind === "pagerduty_note" ? 25000 : 30000}
							rows={7}
							className={fieldClass}
							onChange={(event) => setDraft({ ...draft, text: event.target.value })}
						/>
					</label>
				)}
				{draft.kind === "slack_react" && (
					<label className="block space-y-1 text-sm">
						Emoji name
						<input
							value={draft.emoji}
							maxLength={64}
							className={fieldClass}
							onChange={(event) => setDraft({ ...draft, emoji: event.target.value })}
						/>
					</label>
				)}
				{draft.kind === "pr_review_status" && (
					<label className="block space-y-1 text-sm">
						Review decision
						<select
							value={draft.status}
							className={fieldClass}
							onChange={(event) => {
								const status = event.target.value;
								if (status === "approved" || status === "needs_work" || status === "unapproved")
									setDraft({ ...draft, status });
							}}
						>
							<option value="approved">Approve pull request</option>
							<option value="needs_work">Request changes</option>
							<option value="unapproved">Remove approval</option>
						</select>
					</label>
				)}
				{error && (
					<p role="alert" className="text-readable-status-orange">
						{error}
					</p>
				)}
			</DialogBody>
			<DialogFooter>
				<Button size="dialog" disabled={busy} onClick={onClose}>
					Cancel
				</Button>
				<Button
					size="dialog"
					variant="primary"
					disabled={busy || !valid || !!blockedReason}
					onClick={() => {
						if (blockedReason) return;
						setBusy(true);
						setError(null);
						void onSave(draft)
							.then(onClose)
							.catch((cause: unknown) =>
								setError(cause instanceof Error ? cause.message : "Could not save the proposal."),
							)
							.finally(() => setBusy(false));
					}}
				>
					Save proposal
				</Button>
			</DialogFooter>
		</Dialog>
	);
}

export function canEditWorkAction(payload: WorkActionPayload): boolean {
	return "text" in payload || payload.kind === "pr_review_status" || payload.kind === "slack_react";
}
