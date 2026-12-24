import type { WorkActionPayload, WorkItem } from "@runtime-contract";
import { useCallback, useRef, useState } from "react";
import { topBarControlFillClass } from "@/components/app/top-bar-control-styles";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { getWorkApi } from "@/hooks/work/work-queries";
import { useTrpcQuery } from "@/runtime/use-trpc-query";
import { isClosedPullRequest } from "./work-pull-request";

export function hasProviderActions(item: WorkItem): boolean {
	const facet = item.facet;
	if (item.sourceClosed) return false;
	return (
		(facet.source === "jenkins" && (facet.result === "FAILURE" || facet.result === "UNSTABLE")) ||
		(facet.source === "pagerduty" && facet.entity === "incident" && facet.status !== "resolved")
	);
}

export function WorkSourceActions({
	item,
	onEdit,
	onPropose,
}: {
	item: WorkItem;
	onEdit: (payload: WorkActionPayload) => void;
	onPropose: (payload: WorkActionPayload) => Promise<unknown>;
}) {
	const facet = item.facet;
	const [transitionsOpen, setTransitionsOpen] = useState(false);
	const [assigning, setAssigning] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const pending = useRef(false);
	const propose = (payload: WorkActionPayload) => {
		if (pending.current) return;
		pending.current = true;
		setAssigning(true);
		setError(null);
		void onPropose(payload)
			.catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "Could not save the proposal."))
			.finally(() => {
				pending.current = false;
				setAssigning(false);
			});
	};
	const errorMessage = error && (
		<p role="alert" className="text-readable-status-orange">
			{error}
		</p>
	);
	if (hasProviderActions(item) && facet.source === "jenkins")
		return (
			<>
				<Button
					size="sm"
					className={topBarControlFillClass}
					disabled={assigning}
					onClick={() =>
						propose({
							kind: "jenkins_rebuild",
							hostId: facet.hostId,
							jobPath: facet.jobPath,
							buildNumber: facet.buildNumber,
						})
					}
				>
					Rebuild
				</Button>
				{errorMessage}
			</>
		);
	if (hasProviderActions(item) && facet.source === "pagerduty")
		return (
			<>
				{facet.assignedToMe && facet.status === "triggered" && (
					<Button
						size="sm"
						className={topBarControlFillClass}
						disabled={assigning}
						onClick={() => propose({ kind: "pagerduty_acknowledge", incidentId: facet.id })}
					>
						Acknowledge
					</Button>
				)}
				{facet.assignedToMe && (
					<Button
						size="sm"
						className={topBarControlFillClass}
						disabled={assigning}
						onClick={() => propose({ kind: "pagerduty_resolve", incidentId: facet.id })}
					>
						Resolve
					</Button>
				)}
				<Button
					size="sm"
					className={topBarControlFillClass}
					disabled={assigning}
					onClick={() => onEdit({ kind: "pagerduty_note", incidentId: facet.id, text: "" })}
				>
					Add note
				</Button>
				{errorMessage}
			</>
		);
	if (facet.source === "jira")
		return (
			<>
				<Button size="sm" variant="ghost" onClick={() => setTransitionsOpen(true)}>
					Propose status change
				</Button>
				<Button
					size="sm"
					variant="ghost"
					disabled={assigning}
					onClick={() => propose({ kind: "jira_assign_self", key: facet.key })}
				>
					Propose assignment to me
				</Button>
				{errorMessage}
				{transitionsOpen && (
					<WorkJiraTransitionDialog
						profileId={item.profileId}
						issueKey={facet.key}
						onClose={() => setTransitionsOpen(false)}
						onPropose={onPropose}
					/>
				)}
			</>
		);
	if (facet.source === "pull_request" && !isClosedPullRequest(item) && facet.headCommit)
		return (
			<Button
				size="sm"
				variant="ghost"
				onClick={() =>
					onEdit({
						kind: "pr_review_status",
						hostId: facet.hostId,
						namespace: facet.namespace,
						repo: facet.repo,
						number: facet.number,
						commit: facet.headCommit,
						status: "approved",
					})
				}
			>
				Propose review decision
			</Button>
		);
	if (facet.source === "slack" && facet.latestTs)
		return (
			<Button
				size="sm"
				variant="ghost"
				onClick={() =>
					onEdit({
						kind: "slack_react",
						channelId: facet.channelId,
						messageTs: facet.latestTs,
						emoji: "",
					})
				}
			>
				Propose reaction
			</Button>
		);
	return null;
}

function WorkJiraTransitionDialog({
	profileId,
	issueKey,
	onClose,
	onPropose,
}: {
	profileId: string;
	issueKey: string;
	onClose: () => void;
	onPropose: (payload: WorkActionPayload) => Promise<unknown>;
}) {
	const query = useTrpcQuery({
		enabled: true,
		queryFn: useCallback(
			() => getWorkApi().listJiraTransitions.query({ profileId, key: issueKey }),
			[profileId, issueKey],
		),
	});
	const [selected, setSelected] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const transition = query.data?.transitions.find(({ id }) => id === selected);
	return (
		<Dialog
			open
			onOpenChange={(open) => {
				if (!open && !busy) onClose();
			}}
		>
			<DialogHeader title={`Propose status change for ${issueKey}`} />
			<DialogBody className="space-y-3 text-sm">
				<label className="block space-y-1">
					Change status to
					<select
						disabled={!query.data?.transitions.length || busy}
						className="block w-full rounded-md border border-border bg-field p-2"
						value={selected}
						onChange={(event) => setSelected(event.target.value)}
					>
						<option value="">
							{!query.data
								? "Choose a status"
								: query.data.transitions.length
									? "Choose a status"
									: "No available transitions"}
						</option>
						{query.data?.transitions.map(({ id, name, toStatus }) => (
							<option key={id} value={id}>
								{toStatus === name ? name : `${name} → ${toStatus}`}
							</option>
						))}
					</select>
				</label>
				{query.isLoading && (
					<p role="status" className="text-text-secondary">
						Loading Jira transitions…
					</p>
				)}
				{(query.isError || error) && (
					<p role="alert" className="text-readable-status-orange">
						{error ?? "Could not load Jira transitions."}
					</p>
				)}
			</DialogBody>
			<DialogFooter>
				<Button size="dialog" disabled={busy} onClick={onClose}>
					Cancel
				</Button>
				{query.isError && (
					<Button
						size="dialog"
						disabled={query.isLoading}
						onClick={() => {
							void query.refetch();
						}}
					>
						Retry
					</Button>
				)}
				<Button
					size="dialog"
					variant="primary"
					disabled={!transition || busy}
					onClick={() => {
						if (!transition) return;
						setBusy(true);
						void onPropose({
							kind: "jira_transition",
							key: issueKey,
							transitionId: transition.id,
							transitionName: transition.name,
						})
							.then(onClose)
							.catch((cause: unknown) => {
								setError(cause instanceof Error ? cause.message : "Could not save the proposal.");
							})
							.finally(() => setBusy(false));
					}}
				>
					Save proposal
				</Button>
			</DialogFooter>
		</Dialog>
	);
}
