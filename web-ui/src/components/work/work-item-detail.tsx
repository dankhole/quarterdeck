import type {
	RuntimeProjectSummary,
	WorkAction,
	WorkActionPayload,
	WorkItem,
	WorkItemDetailResponse,
	WorkItemState,
	WorkProfileResponse,
	WorkSuggestionFeature,
	WorkTaskDraft,
} from "@runtime-contract";
import { useEffect, useRef, useState } from "react";
import { topBarControlFillClass } from "@/components/app/top-bar-control-styles";
import { TaskStatusIcon } from "@/components/shared/task-status-icon";
import { Button } from "@/components/ui/button";
import { addWorkNoiseRule, getWorkApi, isWorkConflict } from "@/hooks/work/work-queries";
import type { WorkTaskTarget } from "@/hooks/work/work-task-handoff";
import type { LinkedWorkTaskLabel } from "@/hooks/work/work-task-label";
import { canEditWorkAction, WorkActionApproval, WorkActionEditor, WorkActionSummary } from "./work-actions";
import { WorkFeedbackMenu } from "./work-feedback-menu";
import { WorkItemControlDialog, type WorkItemPanel, type WorkMuteOption } from "./work-item-control-dialog";
import { WorkItemSource } from "./work-item-source";
import { isClosedPullRequest } from "./work-pull-request";
import { hasProviderActions, WorkSourceActions } from "./work-source-actions";
import { SUGGESTION_LABEL, WorkSuggestionCard } from "./work-suggestions";
import { WorkLinkTaskDialog, WorkStartTaskDialog } from "./work-task-dialogs";

function defaultComment(item: WorkItem, text = ""): WorkActionPayload | null {
	const facet = item.facet;
	switch (facet.source) {
		case "slack":
			return { kind: "slack_reply", channelId: facet.channelId, threadTs: facet.threadTs, text };
		case "jira":
			return { kind: "jira_comment", key: facet.key, text };
		case "pull_request":
			return {
				kind: "pr_comment",
				hostId: facet.hostId,
				number: facet.number,
				namespace: facet.namespace,
				repo: facet.repo,
				text,
				path: null,
				line: null,
				commit: null,
			};
		default:
			return null;
	}
}

function muteOptions(item: WorkItem): WorkMuteOption[] {
	const facet = item.facet;
	if (facet.source === "slack") {
		const author = [...item.messages].reverse().find((message) => !message.fromMe && message.authorId);
		return [
			...(author?.authorId
				? [
						{
							kind: "mute_person" as const,
							value: author.authorId,
							label: `Mute ${author.author ?? author.authorId}`,
						},
					]
				: []),
			{ kind: "mute_channel", value: facet.channelId, label: `Mute ${facet.channelName ?? "this conversation"}` },
		];
	}
	if (facet.source === "pull_request")
		return [
			{
				kind: "repository",
				value: `${facet.namespace}/${facet.repo}`,
				label: `Mute ${facet.namespace}/${facet.repo}`,
			},
			...(facet.author ? [{ kind: "author" as const, value: facet.author, label: `Mute ${facet.author}` }] : []),
		];
	return [];
}

type Panel = WorkItemPanel | "link";

export function WorkItemDetail({
	detail,
	profile,
	paused,
	prioritizeOwnBlocker,
	projects,
	currentProjectId,
	changed,
	refreshItem,
	onOpenTask,
	onOpenItem,
	onSelectProject,
	onOpenProfileSettings,
	taskLabel,
	registerKeys,
	onInteract,
	startRequested,
	onStartRequestConsumed,
}: {
	detail: WorkItemDetailResponse;
	profile: WorkProfileResponse | null;
	paused: boolean;
	prioritizeOwnBlocker?: boolean;
	projects: readonly RuntimeProjectSummary[];
	currentProjectId: string | null;
	changed: () => void;
	refreshItem: () => Promise<WorkItemDetailResponse | null>;
	onOpenTask: (target: WorkTaskTarget) => void;
	onOpenItem: (itemId: string) => void;
	onSelectProject: (projectId: string) => void;
	onOpenProfileSettings: () => void;
	startRequested?: boolean;
	onStartRequestConsumed?: () => void;
	taskLabel: (target: WorkTaskTarget) => LinkedWorkTaskLabel | null;
	registerKeys: (controls: ((key: string) => boolean) | null) => void;
	onInteract: () => void;
}) {
	const { item, actions, suggestions, templates } = detail;
	const [panel, setPanel] = useState<Panel | null>(null);
	const [review, setReview] = useState<WorkAction | null>(null);
	const [edit, setEdit] = useState<
		| ({ payload: WorkActionPayload } & (
				| { actionId: string; originalHash: string }
				| { actionId?: never; suggestionId?: string }
		  ))
		| null
	>(null);
	const [draft, setDraft] = useState<WorkTaskDraft | null>(null);
	const [option, setOption] = useState("");
	const [question, setQuestion] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [noteFeedback, setNoteFeedback] = useState<{ suggestionId: string; message: string; failed: boolean } | null>(
		null,
	);
	const [created, setCreated] = useState<WorkTaskTarget | null>(null);
	const sourceAnchor = useRef<HTMLDivElement>(null);
	const busyRef = useRef(false);
	const comment = defaultComment(item);
	const closedPr = isClosedPullRequest(item);
	const options = muteOptions(item);
	const enabled = (feature: WorkSuggestionFeature) =>
		!paused && !closedPr && !!profile && profile.profile.ai.features[feature].mode !== "off";
	const canPropose = !paused && !closedPr && (!!comment || hasProviderActions(item));
	const approveBlockedReason = closedPr
		? "This pull request is closed. Its proposals can’t be approved."
		: paused
			? "Resume this profile in Work settings before approving."
			: undefined;
	const itemFeatures: WorkSuggestionFeature[] = ["summary", "suggested_task"];
	const facet = item.facet;
	if (facet.source === "outlook" && facet.entity === "event" && !item.sourceClosed) itemFeatures.push("meeting_prep");
	if (facet.source === "pull_request" && !closedPr) itemFeatures.push("pr_review", "reply_draft");
	if (facet.source === "slack") {
		itemFeatures.push("reply_draft");
		if (facet.latestFromMe) itemFeatures.push("waiting_detection");
	}
	const availableFeatures = itemFeatures.filter(enabled);
	const canAskFollowUp = enabled("follow_up");
	const panelBlockedReason =
		closedPr && panel === "ask"
			? "This pull request is closed. New AI notes are unavailable."
			: paused && (panel === "ask" || panel === "task")
				? "Resume this profile in Work settings before continuing."
				: undefined;

	async function run(action: () => Promise<unknown>, reportError: (message: string) => void = setError) {
		if (busyRef.current) return;
		busyRef.current = true;
		setBusy(true);
		setError(null);
		setNotice(null);
		try {
			await action();
		} catch (cause) {
			reportError(
				isWorkConflict(cause)
					? "This item or profile changed. Reloading it now; review the latest version and try again."
					: cause instanceof Error
						? cause.message
						: "Could not complete the Work request.",
			);
		} finally {
			busyRef.current = false;
			setBusy(false);
			changed();
		}
	}

	const open = (next: Panel, initial = "") => {
		setError(null);
		setOption(initial);
		setPanel(next);
	};
	const updateState = (state: WorkItemState) =>
		run(() => getWorkApi().updateItemState.mutate({ itemId: item.id, state, expectedUpdatedAt: item.updatedAt }));
	const startTask = () => {
		if (paused) return;
		const routedTemplate =
			item.facet.source === "jira"
				? profile?.profile.watch.jira.routes.find(
						(route) => route.jiraProjectKey === (item.facet.source === "jira" ? item.facet.projectKey : ""),
					)?.templateId
				: null;
		if (templates.length) open("task", templates.find(({ id }) => id === routedTemplate)?.id ?? templates[0]?.id);
		else void buildDraft(null);
	};
	const buildDraft = (templateId: string | null) =>
		run(async () => {
			setDraft(await getWorkApi().buildTaskDraft.mutate({ itemId: item.id, templateId }));
			setPanel(null);
		});
	const snooze = () => open("snooze", "tomorrow");
	useEffect(() => {
		if (startRequested && !panel && !draft && !busyRef.current) {
			onStartRequestConsumed?.();
			startTask();
		}
	});
	useEffect(() => {
		registerKeys((key) => {
			if (panel || edit || review || draft || busyRef.current) return false;
			switch (key) {
				case "e":
					if (item.state === "done") return false;
					void updateState("done");
					return true;
				case "s":
					snooze();
					return true;
				case "t":
					if (paused) return false;
					startTask();
					return true;
				case "o": {
					const link = sourceAnchor.current?.querySelector("a");
					if (!link) return false;
					link.click();
					return true;
				}
				default:
					return false;
			}
		});
		return () => registerKeys(null);
	});

	const requestSuggestion = (feature: WorkSuggestionFeature, questionText?: string) =>
		getWorkApi().requestSuggestion.mutate({
			profileId: item.profileId,
			itemId: item.id,
			feature,
			question: questionText,
		});
	const feedback = (kind: "not_useful" | "should_have_shown", suggestionId: string | null = null) => {
		// Feedback is selected in a portal, outside the detail's click-to-acknowledge boundary.
		onInteract();
		void run(
			async () => {
				setNoteFeedback(null);
				const response = await getWorkApi().feedback.mutate({ itemId: item.id, kind, suggestionId, note: null });
				const rule = response.proposedRule;
				const message = rule
					? `${response.message} Suggested rule: ${rule.note ?? rule.value}. No rule was applied.`
					: response.message;
				if (suggestionId) setNoteFeedback({ suggestionId, message, failed: false });
				else setNotice(message);
			},
			suggestionId ? (message) => setNoteFeedback({ suggestionId, message, failed: true }) : undefined,
		);
	};

	const itemControls = (
		<section aria-label="Item controls" className="space-y-2">
			<div className="flex flex-wrap items-center gap-2">
				<Button variant="primary" size="sm" disabled={paused || busy} onClick={startTask}>
					Start task
				</Button>
				<Button size="sm" className={topBarControlFillClass} onClick={() => open("link")}>
					Link to task
				</Button>
				{canPropose && (
					<>
						{comment && (
							<Button size="sm" className={topBarControlFillClass} onClick={() => setEdit({ payload: comment })}>
								{item.source === "slack" ? "Propose reply" : "Propose comment"}
							</Button>
						)}
						<WorkSourceActions
							item={item}
							onEdit={(payload) => setEdit({ payload })}
							onPropose={async (payload) => {
								await getWorkApi().proposeAction.mutate({ itemId: item.id, payload, suggestionId: null });
								changed();
							}}
						/>
					</>
				)}
				{item.state !== "done" && (
					<Button size="sm" variant="ghost" disabled={busy} onClick={snooze}>
						Snooze
					</Button>
				)}
				<Button
					size="sm"
					variant="ghost"
					disabled={busy}
					onClick={() => {
						void updateState(["done", "hidden", "snoozed"].includes(item.state) ? "needs_you" : "done");
					}}
				>
					{item.state === "hidden"
						? "Show item"
						: item.state === "snoozed"
							? "Unsnooze"
							: item.state === "done"
								? "Reopen"
								: "Done"}
				</Button>
				<Button size="sm" variant="ghost" disabled={busy} onClick={() => open("mute", "item")}>
					Mute…
				</Button>
				<WorkFeedbackMenu
					label="Feedback"
					busy={busy}
					onNotUseful={() => feedback("not_useful")}
					onShouldHaveShown={() => feedback("should_have_shown")}
				/>
			</div>
			{(error || notice || created) && (
				<p
					role={error ? "alert" : "status"}
					className={error ? "text-readable-status-orange" : "text-text-secondary"}
				>
					{error ?? notice ?? "Task created."}
					{created && (
						<>
							{" "}
							<Button size="sm" variant="ghost" onClick={() => onOpenTask(created)}>
								Open created task
							</Button>
						</>
					)}
				</p>
			)}
		</section>
	);

	return (
		<article
			aria-label="Work item detail"
			className="space-y-6 p-4 text-sm text-text-primary sm:p-5"
			onClickCapture={(event) => {
				// Native button and link activation also arrives here as a click. Portals are not part of the visible detail.
				if (event.target instanceof Node && event.currentTarget.contains(event.target)) onInteract();
			}}
		>
			<WorkItemSource
				detail={detail}
				profile={profile}
				prioritizeOwnBlocker={prioritizeOwnBlocker}
				sourceAnchor={sourceAnchor}
				onOpenItem={onOpenItem}
				controls={itemControls}
			/>
			{(availableFeatures.length > 0 || canAskFollowUp || suggestions.length > 0) && (
				<section aria-label="AI notes" className="space-y-2">
					<h3 className="font-semibold">AI notes</h3>
					{(availableFeatures.length > 0 || canAskFollowUp) && (
						<div className="flex flex-wrap gap-2">
							{availableFeatures.map((feature) => (
								<Button
									key={feature}
									size="sm"
									variant="ghost"
									disabled={
										busy ||
										suggestions.some(
											(suggestion) =>
												suggestion.feature === feature &&
												(suggestion.status === "queued" || suggestion.status === "running"),
										)
									}
									onClick={() => {
										void run(() => requestSuggestion(feature));
									}}
								>
									{feature === "summary"
										? "Summarize"
										: feature === "reply_draft"
											? "Draft reply"
											: feature === "meeting_prep"
												? "Prepare for meeting"
												: SUGGESTION_LABEL[feature]}
								</Button>
							))}
							{canAskFollowUp && (
								<Button size="sm" variant="ghost" disabled={busy} onClick={() => open("ask")}>
									Ask a follow-up
								</Button>
							)}
						</div>
					)}
					{suggestions.map((suggestion) => (
						<WorkSuggestionCard
							key={suggestion.id}
							suggestion={suggestion}
							item={item}
							controlResult={
								noteFeedback?.suggestionId === suggestion.id ? (
									<p
										role={noteFeedback.failed ? "alert" : "status"}
										className={noteFeedback.failed ? "text-readable-status-orange" : "text-text-secondary"}
									>
										{noteFeedback.message}
									</p>
								) : undefined
							}
							onDraftReply={
								comment && !paused && !closedPr
									? (text, suggestionId) => {
											const payload = defaultComment(item, text);
											if (payload) setEdit({ payload, suggestionId });
										}
									: undefined
							}
							onProposeFinding={
								comment?.kind === "pr_comment" &&
								item.facet.source === "pull_request" &&
								item.facet.headCommit &&
								!closedPr &&
								!paused
									? (finding, suggestionId) => {
											if (item.facet.source !== "pull_request") return;
											setEdit({
												suggestionId,
												payload: {
													...comment,
													text: `${finding.title}\n\n${finding.body}`,
													path: finding.path && finding.line ? finding.path : null,
													line: finding.path && finding.line ? finding.line : null,
													commit: finding.path && finding.line ? item.facet.headCommit : null,
												},
											});
										}
									: undefined
							}
							controls={
								suggestion.status === "queued" || suggestion.status === "running" ? (
									<Button
										size="sm"
										disabled={busy}
										onClick={() => {
											void run(() => getWorkApi().cancelSuggestion.mutate({ suggestionId: suggestion.id }));
										}}
									>
										Cancel run
									</Button>
								) : suggestion.status === "failed" && enabled(suggestion.feature) ? (
									<Button
										size="sm"
										disabled={busy}
										onClick={() => {
											void run(() =>
												requestSuggestion(suggestion.feature, suggestion.question ?? undefined),
											);
										}}
									>
										Retry
									</Button>
								) : suggestion.status === "succeeded" ? (
									<WorkFeedbackMenu
										label={`Feedback on ${SUGGESTION_LABEL[suggestion.feature]}`}
										busy={busy}
										onNotUseful={() => feedback("not_useful", suggestion.id)}
									/>
								) : undefined
							}
						/>
					))}
				</section>
			)}
			{actions.length > 0 && (
				<section aria-label="Proposed actions" className="space-y-2">
					<h3 className="font-semibold">Actions</h3>
					{actions.map((action) => (
						<div key={action.id} className="space-y-2 border-b border-border py-3 last:border-b-0">
							<WorkActionSummary action={action} />
							{action.status === "proposed" && (
								<div className="flex flex-wrap gap-2">
									{!closedPr && (
										<Button size="sm" disabled={paused || busy} onClick={() => setReview(action)}>
											Review and approve
										</Button>
									)}
									{!closedPr && canEditWorkAction(action.payload) && (
										<Button
											size="sm"
											variant="ghost"
											disabled={busy}
											onClick={() =>
												setEdit({
													actionId: action.id,
													originalHash: action.payloadHash,
													payload: action.payload,
												})
											}
										>
											Edit
										</Button>
									)}
									<Button
										size="sm"
										variant="ghost"
										disabled={busy}
										onClick={() => {
											void run(() => getWorkApi().discardAction.mutate({ actionId: action.id }));
										}}
									>
										Discard
									</Button>
								</div>
							)}
							{action.status === "unknown_outcome" && (
								<div className="space-y-2">
									<p className="text-text-secondary">
										Check the destination before marking this action. Quarterdeck will not resend it
										automatically.
									</p>
									<div className="flex flex-wrap gap-2">
										{(["mark_sent", "mark_failed"] as const).map((resolution) => (
											<Button
												key={resolution}
												size="sm"
												disabled={busy}
												onClick={() => {
													void run(() =>
														getWorkApi().resolveUnknownAction.mutate({ actionId: action.id, resolution }),
													);
												}}
											>
												{resolution === "mark_sent" ? "Mark as sent" : "Mark as failed"}
											</Button>
										))}
									</div>
								</div>
							)}
						</div>
					))}
				</section>
			)}
			{item.taskLinks.length > 0 && (
				<section aria-label="Linked tasks" className="space-y-2">
					<h3 className="font-semibold">Linked tasks</h3>
					{item.taskLinks.map((target) => {
						const task = taskLabel(target);
						return (
							<div
								key={`${target.projectId}:${target.taskId}`}
								className="flex flex-wrap items-center gap-x-3 gap-y-1"
							>
								<span className="wrap-anywhere">{task?.title ?? "Linked task"}</span>
								{/* Task summaries can arrive after a new link; omit status rather than imply a problem. */}
								{task?.status === "In Trash" ? (
									<span className="text-xs text-text-secondary">{task.status}</span>
								) : task ? (
									<TaskStatusIcon {...task.status} />
								) : null}
								<Button size="sm" variant="ghost" onClick={() => onOpenTask(target)}>
									Open task
								</Button>
								<Button
									size="sm"
									variant="ghost"
									disabled={busy}
									onClick={() => {
										void run(() =>
											getWorkApi().unlinkTask.mutate({
												itemId: item.id,
												projectId: target.projectId,
												taskId: target.taskId,
											}),
										);
									}}
								>
									Unlink
								</Button>
							</div>
						);
					})}
				</section>
			)}
			{review && (
				<WorkActionApproval
					reviewed={review}
					current={actions.find(({ id }) => id === review.id)}
					item={item}
					blockedReason={approveBlockedReason}
					onClose={() => setReview(null)}
					onRefreshItem={refreshItem}
					onApprove={async (input) => {
						await getWorkApi().approveAction.mutate(input);
						changed();
					}}
				/>
			)}
			{edit && (
				<WorkActionEditor
					payload={edit.payload}
					blockedReason={
						closedPr
							? "This pull request is closed. Its proposals can’t be saved."
							: paused && edit.actionId === undefined
								? "Resume this profile in Work settings before saving a new proposal."
								: undefined
					}
					onClose={() => setEdit(null)}
					onSave={async (payload) => {
						if (edit.actionId !== undefined) {
							try {
								await getWorkApi().updateAction.mutate({
									actionId: edit.actionId,
									payload,
									expectedPayloadHash: edit.originalHash,
								});
							} catch (cause) {
								if (!isWorkConflict(cause)) throw cause;
								changed();
								throw new Error(
									"This proposal changed elsewhere. Your draft is still here. Copy it before closing, then reopen the latest proposal to review and edit it.",
								);
							}
						} else
							await getWorkApi().proposeAction.mutate({
								itemId: item.id,
								payload,
								suggestionId: edit.suggestionId ?? null,
							});
						changed();
					}}
				/>
			)}
			{draft && (
				<WorkStartTaskDialog
					draft={draft}
					isPullRequest={item.source === "pull_request"}
					paused={paused}
					onOpenProfileSettings={onOpenProfileSettings}
					projects={projects}
					currentProjectId={currentProjectId}
					onSelectProject={onSelectProject}
					onClose={() => setDraft(null)}
					onCreated={(result) => {
						setCreated(result.tasks[0] ?? null);
						setNotice(result.warnings.length ? result.warnings.join(" ") : "Task created and linked.");
						changed();
					}}
				/>
			)}
			{panel === "link" && (
				<WorkLinkTaskDialog
					projects={projects}
					currentProjectId={currentProjectId}
					onClose={() => setPanel(null)}
					onLink={async (target) => {
						await getWorkApi().linkTask.mutate({ itemId: item.id, ...target });
						changed();
					}}
				/>
			)}
			{panel && panel !== "link" && (
				<WorkItemControlDialog
					panel={panel}
					busy={busy}
					templates={templates}
					option={option}
					setOption={setOption}
					question={question}
					setQuestion={setQuestion}
					options={profile ? options : []}
					error={error}
					blockedReason={panelBlockedReason}
					onClose={() => setPanel(null)}
					onConfirm={() => {
						if (panelBlockedReason) return;
						if (panel === "task") {
							void buildDraft(option || null);
							return;
						}
						void run(async () => {
							if (panel === "ask") {
								await requestSuggestion("follow_up", question.trim());
								setQuestion("");
							}
							if (panel === "snooze")
								await getWorkApi().updateItemState.mutate({
									itemId: item.id,
									state: "snoozed",
									expectedUpdatedAt: item.updatedAt,
									snoozedUntil:
										option === "change" ? null : Date.now() + (option === "hour" ? 1 : 24) * 3_600_000,
									snoozeUntilChange: option === "change",
								});
							if (panel === "mute") {
								const rule = options[Number(option)];
								if (rule && profile)
									await addWorkNoiseRule({
										profileId: item.profileId,
										rule: { kind: rule.kind, value: rule.value, note: rule.label },
									});
								else
									await getWorkApi().updateItemState.mutate({
										itemId: item.id,
										state: "hidden",
										expectedUpdatedAt: item.updatedAt,
									});
							}
							setPanel(null);
						});
					}}
				/>
			)}
		</article>
	);
}
