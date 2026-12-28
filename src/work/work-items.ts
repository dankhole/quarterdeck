import { randomUUID } from "node:crypto";
import {
	type WorkItem,
	type WorkItemDetailResponse,
	type WorkItemState,
	type WorkItemSummary,
	type WorkListTab,
	type WorkNoiseRule,
	type WorkProfileSettings,
	type WorkSourceKind,
	workItemSchema,
	workSuggestionVersion,
} from "../core/api/work.js";
import { canonicalPrGroupKey, isJenkinsItemInWatch } from "./sources/jenkins/index.js";
import { meetingPhaseAt } from "./sources/outlook/calendar.js";
import { preservePagerDutyNotes, shiftStatusAt } from "./sources/pagerduty/index.js";
import type { WorkSourceObservation, WorkSourceSyncResult } from "./types.js";
import { actionReviewVersion, actionTarget } from "./work-action-targets.js";
import type { WorkProfileFiles, WorkStoredItem } from "./work-store.js";

export const DAY_MS = 86_400_000;
export const emptySubjects = { people: [], bots: [], channels: [], repository: null, author: null };
export const nextTimestamp = (now: number, previous: number) => Math.max(now, previous + 1);
export const needsYou = (state: WorkItemState) => state === "needs_you" || state === "for_review";
export const inactive = (state: WorkItemState) => state === "done" || state === "hidden";

export function setItemState(record: WorkStoredItem, state: WorkItemState, by: WorkItem["stateSource"], now: number) {
	const { item } = record;
	if (inactive(state) && !inactive(item.state)) record.inactiveSince = now;
	else if (!inactive(state) && !item.sourceClosed) record.inactiveSince = null;
	item.state = state;
	item.stateSource = by;
	item.updatedAt = nextTimestamp(now, item.updatedAt);
	if (state !== "snoozed") {
		item.snoozedUntil = null;
		record.snoozeUntilChange = false;
		item.snoozeUntilChange = false;
		record.resumeState = null;
		record.resumeStateSource = null;
	}
	item.hiddenByRuleId = null;
}

function matchesRule(rule: WorkNoiseRule, record: WorkStoredItem): boolean {
	const { subjects, item } = record;
	const same = (text: string | null) => text?.toLowerCase() === rule.value.toLowerCase();
	switch (rule.kind) {
		case "mute_person":
			return subjects.people.some(same);
		case "mute_bot":
			return subjects.bots.some(same);
		case "mute_channel":
			return subjects.channels.some(same);
		case "repository":
			return same(subjects.repository);
		case "author":
			return same(subjects.author);
		case "sender": {
			const facet = item.facet;
			if (facet.source !== "outlook" || facet.entity !== "mail") return false;
			const address = (facet.sender ?? facet.from)?.address.trim().toLowerCase();
			if (!address) return false;
			const domain = address.slice(address.lastIndexOf("@") + 1);
			return same(address) || (address.includes("@") && (same(domain) || same(`@${domain}`)));
		}
		case "service":
			return same(workServiceSubject(item.facet));
		// Literal matching deliberately avoids evaluating user-supplied regular expressions on untrusted source text.
		case "keyword": {
			const term = rule.value.toLowerCase();
			return [item.title, item.body, ...item.messages.map((message) => message.text)].some((text) =>
				text?.toLowerCase().includes(term),
			);
		}
	}
}

export function workServiceSubject(facet: WorkItem["facet"]): string | null {
	switch (facet.source) {
		case "jenkins":
			return `jenkins:${facet.jobPath}`;
		case "pagerduty":
			return facet.serviceId ? `pagerduty:${facet.serviceId}` : null;
		case "datadog":
			return `datadog:${facet.monitorId}`;
		default:
			return null;
	}
}

export function applyNoise(record: WorkStoredItem, profile: WorkProfileSettings, now: number) {
	const { item } = record;
	// A human may bring back an item hidden by a rule; a rule should not fight that decision.
	if (item.stateSource === "user" || item.state === "snoozed" || item.state === "done") return;
	const rule = profile.rules.find((candidate) => matchesRule(candidate, record));
	if (rule && item.hiddenByRuleId !== rule.id) {
		setItemState(record, "hidden", "rule", now);
		item.hiddenByRuleId = rule.id;
	} else if (!rule && item.hiddenByRuleId) {
		setItemState(record, record.ruleState, "rule", now);
	}
}

export interface WorkObservationChange {
	item: WorkItem;
	previous: WorkItem | null;
}

export const suggestionVersion = workSuggestionVersion;

export function calendarIsCurrent(data: WorkProfileFiles, profile: WorkProfileSettings, now: number) {
	const at = data.cursors.sources.outlook?.health.lastSuccessAt;
	return at != null && now - at <= 2 * profile.schedule.outlookMinutes * 60_000;
}

function meetingObservation(
	observation: WorkSourceObservation,
	profile: WorkProfileSettings,
	now: number,
	promotable: boolean,
): WorkSourceObservation {
	const { facet } = observation;
	if (facet.source !== "outlook" || facet.entity !== "event") return observation;
	const watch = profile.watch.outlook;
	const phase = meetingPhaseAt(facet, promotable ? watch : { ...watch, calendar: false }, now);
	const sourceClosed = observation.sourceClosed || phase.state === "done";
	return {
		...observation,
		suggestedState: sourceClosed ? "done" : phase.state,
		attentionVersion: phase.attentionVersion,
		sourceClosed,
	};
}

function observationState(observation: WorkSourceObservation) {
	return observation.sourceClosed && needsYou(observation.suggestedState) ? "watching" : observation.suggestedState;
}

function observedKind(observation: WorkSourceObservation, profile: WorkProfileSettings): WorkItem["kind"] {
	const { facet, kind } = observation;
	if (facet.source !== "pull_request" || observation.sourceClosed) return kind;
	// A policy resolves competing signals (e.g. mine + waiting, or verification + reply) at the source.
	if (
		facet.queues.includes("excluded") ||
		profile.watch.pullRequests.reviewPolicies?.some(({ hostId }) => hostId === facet.hostId)
	)
		return kind;
	if (facet.threadsAwaitingYou || kind === "pr_reply_needed") return "pr_reply_needed";
	if (facet.queues.includes("needs_my_review")) return "pr_review_requested";
	if (facet.queues.includes("mine")) return "pr_mine";
	if (facet.queues.includes("needs_verification")) return "pr_needs_verification";
	return facet.queues.includes("waiting_for_replies") ? "pr_waiting_for_replies" : "pr_tracked";
}

function observedRecord(
	profile: WorkProfileSettings,
	observation: WorkSourceObservation,
	old: WorkStoredItem | undefined,
	now: number,
	settingsOnly: boolean,
): WorkStoredItem {
	const previous = old?.item;
	const ruleState = observationState(observation);
	const sourceClosed = observation.sourceClosed;
	const attentionVersion = (observation.attentionVersion ?? observation.sourceVersion).slice(0, 128);
	const versionChanged =
		!settingsOnly && !!previous && (previous.attentionVersion ?? previous.sourceVersion) !== attentionVersion;
	const closedNow = !!previous && !previous.sourceClosed && sourceClosed;
	const current = workItemSchema.parse({
		...previous,
		id: previous?.id ?? randomUUID(),
		profileId: profile.id,
		source: observation.source,
		sourceKey: observation.sourceKey,
		kind: observedKind(observation, profile),
		title: observation.title.slice(0, 1000),
		reason: observation.reason.slice(0, 1000),
		url: observation.url,
		state: previous?.state ?? ruleState,
		stateSource: previous?.stateSource ?? "rule",
		snoozedUntil: previous?.snoozedUntil ?? null,
		snoozeUntilChange: old?.snoozeUntilChange ?? false,
		hiddenByRuleId: previous?.hiddenByRuleId ?? null,
		groupKeys: observation.groupKeys.slice(0, 20).map((key) => key.slice(0, 512)),
		parentItemId: previous?.parentItemId ?? null,
		sourceVersion: observation.sourceVersion.slice(0, 128),
		attentionVersion,
		sourceUpdatedAt: Math.max(observation.sourceUpdatedAt, previous?.sourceUpdatedAt ?? 0),
		firstSeenAt: previous?.firstSeenAt ?? now,
		updatedAt: previous?.updatedAt ?? now,
		changeNote:
			observation.changeNote?.slice(0, 1000) ??
			(versionChanged ? "New activity at the source." : (previous?.changeNote ?? null)),
		sourceClosed,
		messages: observation.messages.slice(-40).map((message) => ({
			...message,
			id: message.id.slice(0, 128),
			author: message.author?.slice(0, 255) ?? null,
			authorId: message.authorId?.slice(0, 128) ?? null,
			text: message.text.slice(0, 2500),
		})),
		body: observation.body?.slice(0, 16_000) ?? null,
		facet: observation.facet,
		taskLinks: previous?.taskLinks ?? [],
		unread: !previous || versionChanged || closedNow || previous.unread,
	});
	const record: WorkStoredItem = {
		item: current,
		ruleState,
		ownGroupKey: observation.ownGroupKey,
		subjects: observation.ruleSubjects,
		resumeState: old?.resumeState ?? null,
		resumeStateSource: old?.resumeStateSource ?? null,
		snoozeUntilChange: old?.snoozeUntilChange ?? false,
		inactiveSince: old?.inactiveSince ?? (inactive(current.state) ? now : null),
		waitingOnMessageId: null,
	};
	const excluded = current.facet.source === "pull_request" && current.facet.queues.includes("excluded");
	if (
		current.source === "pull_request" &&
		(record.resumeStateSource === "rule" || (excluded && record.resumeStateSource === "ai"))
	) {
		record.resumeState = ruleState;
		record.resumeStateSource = "rule";
	}
	const snoozeChanged = current.state === "snoozed" && versionChanged && record.snoozeUntilChange;
	const ruleChanged =
		(current.stateSource === "rule" || (excluded && current.stateSource === "ai")) &&
		!current.hiddenByRuleId &&
		current.state !== "snoozed" &&
		current.state !== record.ruleState;
	const needsYouAgain =
		versionChanged &&
		needsYou(record.ruleState) &&
		!current.sourceClosed &&
		current.state !== "snoozed" &&
		(current.state === "done" ||
			current.stateSource !== "user" ||
			needsYou(current.state) ||
			current.state === "watching" ||
			current.state === "waiting");
	if (
		(ruleState === "done" &&
			current.kind === "meeting" &&
			current.state !== "done" &&
			current.stateSource === "rule") ||
		snoozeChanged ||
		ruleChanged ||
		needsYouAgain
	)
		setItemState(record, ruleState, "rule", now);
	if (current.kind === "meeting" && current.state === "needs_you" && previous?.state !== "needs_you")
		current.unread = true;
	if (current.sourceClosed) record.inactiveSince ??= now;
	applyNoise(record, profile, now);
	if (previous && JSON.stringify(current) !== JSON.stringify(previous))
		current.updatedAt = nextTimestamp(now, previous.updatedAt);
	return record;
}

/** Absence never proves closure. Even complete scans can be scoped to a time window or changed filters. */
export function reconcileWorkItems(
	data: WorkProfileFiles,
	profile: WorkProfileSettings,
	source: WorkSourceKind,
	sync: WorkSourceSyncResult,
	now: number,
): WorkObservationChange[] {
	const byKey = new Map(
		data.items.records
			.filter((record) => record.item.source === source)
			.map((record) => [record.item.sourceKey, record]),
	);
	const changes: WorkObservationChange[] = [];
	const dispositions = new Map(
		data.items.dispositions.filter((entry) => entry.source === source).map((entry) => [entry.sourceKey, entry]),
	);
	const recentCalendar = source === "outlook" && calendarIsCurrent(data, profile, now);
	for (const input of new Map(sync.observations.map((entry) => [entry.sourceKey, entry])).values()) {
		if (input.source !== source || input.facet.source !== source) continue;
		const old = byKey.get(input.sourceKey);
		const stillPreparing =
			old?.ruleState === "needs_you" &&
			old.item.facet.source === "outlook" &&
			input.facet.source === "outlook" &&
			old.item.facet.start === input.facet.start;
		const observation =
			source === "pagerduty"
				? preservePagerDutyNotes(input, old?.item)
				: meetingObservation(input, profile, now, recentCalendar || stillPreparing);
		if (source === "jira" && old && observation.sourceUpdatedAt < old.item.sourceUpdatedAt) continue;
		const oldFacet = old?.item.facet;
		const facet = observation.facet;
		const prChanged =
			oldFacet?.source === "pull_request" &&
			facet.source === "pull_request" &&
			(oldFacet.state !== facet.state ||
				oldFacet.draft !== facet.draft ||
				oldFacet.headCommit !== facet.headCommit ||
				(old?.item.attentionVersion ?? old?.item.sourceVersion) !==
					(observation.attentionVersion ?? observation.sourceVersion) ||
				oldFacet.queues.join() !== facet.queues.join());
		const ruleState = observationState(observation);
		// A newer CI timestamp is not evidence against a changed head, draft conversion, or close event.
		if (
			old &&
			observation.sourceUpdatedAt < old.item.sourceUpdatedAt &&
			old.item.sourceVersion === observation.sourceVersion &&
			old.item.sourceClosed === observation.sourceClosed &&
			old.ruleState === ruleState &&
			!prChanged
		)
			continue;
		const priorDisposition = old ? undefined : dispositions.get(observation.sourceKey);
		if (priorDisposition) {
			const attentionVersion = (observation.attentionVersion ?? observation.sourceVersion).slice(0, 128);
			const reopen =
				attentionVersion !== priorDisposition.attentionVersion &&
				!observation.sourceClosed &&
				needsYou(ruleState) &&
				!(priorDisposition.stateSource === "user" && priorDisposition.state === "hidden");
			if (!reopen) {
				priorDisposition.attentionVersion = attentionVersion;
				priorDisposition.sourceClosed = observation.sourceClosed;
				continue;
			}
			data.items.dispositions = data.items.dispositions.filter((entry) => entry !== priorDisposition);
			dispositions.delete(observation.sourceKey);
		}
		const settingsOnly =
			old?.reviewPending === true &&
			oldFacet?.source === "pull_request" &&
			facet.source === "pull_request" &&
			oldFacet.headCommit === facet.headCommit &&
			observation.sourceUpdatedAt <= Math.max(old.item.sourceUpdatedAt, old.item.updatedAt);
		const record = observedRecord(profile, observation, old, now, settingsOnly);
		if (priorDisposition) {
			record.item.id = priorDisposition.id;
			record.item.taskLinks = priorDisposition.taskLinks;
		}
		if (old) {
			const index = data.items.records.indexOf(old);
			data.items.records[index] = record;
		} else data.items.records.push(record);
		byKey.delete(observation.sourceKey);
		if (settingsOnly) continue;
		if (
			!old ||
			old.item.sourceVersion !== record.item.sourceVersion ||
			prChanged ||
			old.item.sourceClosed !== record.item.sourceClosed ||
			(record.item.kind === "meeting" && old.item.state !== record.item.state)
		) {
			changes.push({ item: record.item, previous: old?.item ?? null });
		}
	}
	for (const key of sync.closedKeys) {
		const record = byKey.get(key);
		const disposition = dispositions.get(key);
		if (disposition) disposition.sourceClosed = true;
		if (!record || record.item.sourceClosed) continue;
		record.item.sourceClosed = true;
		if (record.item.kind === "meeting" && record.item.facet.source === "outlook") {
			const end = record.item.facet.end;
			record.ruleState = "done";
			if (record.resumeStateSource === "rule") record.resumeState = "done";
			if (record.item.stateSource === "rule" && record.item.state !== "done")
				setItemState(record, "done", "rule", now);
			record.item.changeNote = end !== null && end <= now ? "This meeting ended." : "This meeting was cancelled.";
		} else {
			if (record.item.stateSource === "rule" && needsYou(record.item.state))
				setItemState(record, "watching", "rule", now);
			record.ruleState = needsYou(record.ruleState) ? "watching" : record.ruleState;
			record.item.changeNote = "Closed at the source. Mark this item Done when you are ready.";
		}
		record.inactiveSince ??= now;
		record.item.unread = true;
		record.item.updatedAt = nextTimestamp(now, record.item.updatedAt);
		if (record.item.facet.source === "pull_request") {
			delete record.reviewPending;
			record.item.kind = "pr_tracked";
			record.item.reason = "Closed at the source.";
			record.item.facet.queues = ["recently_closed"];
			record.item.facet.threadsAwaitingYou = 0;
			record.item.facet.threadsAwaitingOthers = 0;
			record.item.facet.blockers = [];
			if (record.ruleState === "waiting") record.ruleState = "watching";
			if (record.resumeStateSource === "rule") record.resumeState = "watching";
			if (record.item.stateSource === "rule" && record.item.state === "waiting")
				setItemState(record, "watching", "rule", now);
			delete record.item.facet.exclusionReason;
			record.item.facet.verificationNote = null;
		}
	}
	// Jenkins reports only completed job partitions here, even when other controllers failed.
	if (sync.complete || source === "jenkins")
		for (const key of sync.outOfScopeKeys ?? []) {
			const record = byKey.get(key);
			if (record) {
				record.outOfScope = true;
				markOutOfScope(record, now);
			}
		}
	finishWaitingItems(data, changes, now);
	groupWorkItems(data, now);
	return changes;
}

function markOutOfScope(record: WorkStoredItem, now: number) {
	if (!record.item.sourceClosed) {
		record.ruleState = "watching";
		if (record.resumeStateSource === "rule") record.resumeState = "watching";
	}
	if (
		record.item.stateSource !== "rule" ||
		record.item.sourceClosed ||
		inactive(record.item.state) ||
		record.item.state === "snoozed"
	)
		return;
	const note = "This item is no longer in the watched scope.";
	if (record.item.state === "watching" && record.item.changeNote === note) return;
	setItemState(record, "watching", "rule", now);
	record.item.changeNote = note;
}

export function resetPullRequestCoverage(data: WorkProfileFiles) {
	const pulls = data.cursors.sources.pull_request;
	if (pulls) {
		// Never carry a partial rotation across changed rules, or reset a host's rate limit.
		pulls.cursor = null;
		// Other hosts still need their notification watermark. Pending rows suppress settings-only work.
		pulls.lastReadAt ??= pulls.health.lastSuccessAt ?? undefined;
		delete pulls.health.prCoverage;
		pulls.health.lastSuccessAt = null;
		if (!["auth_required", "rate_limited"].includes(pulls.health.status)) {
			pulls.health.status = "stale";
			pulls.health.message = "Pull request settings changed. Refresh to check the new scope.";
		}
	}
}

/** Keep the snapshot and task links, but never present a superseded review decision as current. */
export function markReviewPending(record: WorkStoredItem, now: number) {
	const { item } = record;
	const { facet } = item;
	if (facet.source !== "pull_request" || item.sourceClosed) return;
	record.reviewPending = true;
	facet.queues = ["needs_verification"];
	delete facet.exclusionReason;
	facet.verificationNote = "Review settings changed. Refresh pull requests to check eligibility.";
	item.reason = facet.verificationNote;
	item.kind = "pr_needs_verification";
	record.ruleState = "watching";
	if (record.resumeStateSource && record.resumeStateSource !== "user") {
		record.resumeState = "watching";
		record.resumeStateSource = "rule";
	}
	if (item.stateSource !== "user" && !inactive(item.state) && item.state !== "snoozed")
		setItemState(record, "watching", "rule", now);
	else item.updatedAt = nextTimestamp(now, item.updatedAt);
}

export function reevaluateWorkScope(record: WorkStoredItem, profile: WorkProfileSettings, now: number) {
	if (!workItemInWatch(record.item, profile, now)) {
		if (record.item.source === "pull_request" && !record.item.sourceClosed) record.outOfScope = true;
		markOutOfScope(record, now);
	}
}

function mailMatchesWatch(item: WorkItem, profile: WorkProfileSettings) {
	const { facet, title } = item;
	if (facet.source !== "outlook") return false;
	const watch = profile.watch.outlook;
	if (!watch.mail) return false;
	if (watch.flagged && facet.flagged) return true;
	if (facet.isRead) return false;
	const address = (facet.sender ?? facet.from)?.address.trim().toLowerCase() ?? "";
	const domain = address.split("@")[1];
	const subject = title.toLowerCase();
	return watch.mailRules.some(
		(rule) =>
			rule.subjectContains.some((text) => !!text.trim() && subject.includes(text.trim().toLowerCase())) ||
			rule.fromContains.some((text) => {
				const term = text.trim().toLowerCase();
				const suffix = term.slice(1);
				return term.startsWith("@")
					? !!domain && !!suffix && (domain === suffix || domain.endsWith(`.${suffix}`))
					: !!domain && term === address;
			}),
	);
}

function workItemInWatch(item: WorkItem, profile: WorkProfileSettings, now: number) {
	const { facet, kind } = item;
	if (item.sourceKey.startsWith("retired:")) return false;
	if (facet.source === "jenkins") return isJenkinsItemInWatch(item, profile);
	if (facet.source === "outlook") {
		if (!profile.connections.outlook) return false;
		if (facet.entity === "mail") return mailMatchesWatch(item, profile);
		const watch = profile.watch.outlook;
		return (
			watch.calendar &&
			facet.responseStatus !== "declined" &&
			!(watch.skipSolo && facet.attendeeCount === 0) &&
			!(watch.skipAllDay && facet.isAllDay) &&
			!(watch.skipShowAsFree && facet.showAs === "free") &&
			(facet.start === null || facet.start <= now + watch.calendarLookaheadHours * 3_600_000)
		);
	}
	if (facet.source === "pagerduty") {
		if (!profile.connections.pagerduty) return false;
		const watch = profile.watch.pagerduty;
		if (facet.entity === "oncall") return watch.onCallShifts;
		if (watch.urgency === "high" && facet.urgency === "low") return false;
		// Team membership is not stored on old items. The source will confirm any team-only removals.
		return (
			(watch.assignedToMe && facet.assignedToMe) ||
			watch.teamIds.length > 0 ||
			(facet.serviceId === null
				? watch.serviceIds.length > 0
				: watch.serviceIds.some((id) => id.trim() === facet.serviceId))
		);
	}
	if (facet.source === "datadog") {
		const watch = profile.watch.datadog;
		if (!profile.connections.datadog || (!watch.includeMuted && facet.muted)) return false;
		if (facet.state !== "Alert" && facet.state !== "Warn" && facet.state !== "No Data") return false;
		if (!watch.states.includes(facet.state)) return false;
		const tags = watch.monitorTags.map((tag) => tag.trim().toLowerCase()).filter(Boolean);
		return !tags.length || facet.tags.length >= 100 || facet.tags.some((tag) => tags.includes(tag.toLowerCase()));
	}
	let stillWatched = true;
	if (facet.source === "pull_request")
		stillWatched =
			(profile.watch.pullRequests.includeDrafts ||
				!facet.draft ||
				profile.watch.pullRequests.reviewPolicies?.some((policy) => policy.hostId === facet.hostId) === true) &&
			profile.watch.pullRequests.repositories.some(
				(repo) =>
					repo.hostId === facet.hostId &&
					repo.namespace.toLowerCase() === facet.namespace.toLowerCase() &&
					repo.repo.toLowerCase() === facet.repo.toLowerCase(),
			);
	if (facet.source === "jira")
		stillWatched =
			!!profile.connections.jira &&
			(facet.assignedToMe || profile.watch.jira.boards.some((board) => facet.boardIds.includes(board.id)));
	if (facet.source === "slack") {
		const watch = profile.watch.slack;
		const followsKind =
			kind === "slack_dm"
				? watch.directMessages
				: kind === "slack_thread"
					? watch.threads
					: kind === "slack_mention"
						? watch.mentions
						: kind === "slack_group_mention" && watch.groupMentions;
		stillWatched =
			!!profile.connections.slack &&
			(followsKind || watch.channelGroups.some((group) => group.channelIds.includes(facet.channelId)));
	}
	return stillWatched;
}

function finishWaitingItems(data: WorkProfileFiles, changes: WorkObservationChange[], now: number) {
	const origins = new Map(changes.map((change) => [change.item.id, change]));
	for (const record of data.items.records) {
		const { facet, state } = record.item;
		if (state !== "waiting" || facet.source !== "waiting" || !facet.originItemId || !record.waitingOnMessageId)
			continue;
		const origin = origins.get(facet.originItemId);
		if (!origin) continue;
		const asked = origin.item.messages.find((message) => message.id === record.waitingOnMessageId && message.fromMe);
		if (!asked) continue;
		const known = new Set(origin.previous?.messages.map((message) => message.id));
		if (
			!origin.item.messages.some(
				(message) =>
					!message.fromMe &&
					message.at > asked.at &&
					!known.has(message.id) &&
					(!facet.askedOf ||
						[message.author, message.authorId].some(
							(value) => value?.toLowerCase() === facet.askedOf?.toLowerCase(),
						)),
			)
		)
			continue;
		setItemState(record, "done", "rule", now);
		record.item.sourceClosed = true;
		record.item.unread = true;
		record.item.changeNote = "A reply arrived in the originating conversation.";
	}
}

export function groupWorkItems(data: WorkProfileFiles, now: number) {
	const parents = new Map<string, WorkItem>();
	const pullRequests = new Map<string, WorkItem>();
	for (const { item, ownGroupKey } of data.items.records) {
		if (ownGroupKey && !parents.has(ownGroupKey)) parents.set(ownGroupKey, item);
		const canonical = ownGroupKey && item.facet.source === "pull_request" && canonicalPrGroupKey(ownGroupKey);
		if (canonical && !pullRequests.has(canonical)) pullRequests.set(canonical, item);
	}
	for (const { item, ownGroupKey } of data.items.records) {
		// Only observations without their own subject become children; this also prevents cycles.
		const parent = ownGroupKey
			? null
			: item.facet.source === "jenkins"
				? (item.groupKeys.map((key) => pullRequests.get(canonicalPrGroupKey(key) ?? "")).find(Boolean) ?? null)
				: item.facet.source === "slack" && item.facet.threadTs
					? (item.groupKeys.map((key) => parents.get(key)).find(Boolean) ?? null)
					: null;
		if (item.parentItemId !== (parent?.id ?? null)) {
			item.parentItemId = parent?.id ?? null;
			item.updatedAt = nextTimestamp(now, item.updatedAt);
		}
	}
}

function timedMeetingChange(record: WorkStoredItem, profile: WorkProfileSettings, now: number, calendarFresh: boolean) {
	const { item } = record;
	const { facet } = item;
	if (item.sourceClosed || facet.source !== "outlook" || facet.entity !== "event") return null;
	const phase = meetingPhaseAt(facet, profile.watch.outlook, now);
	if (phase.state !== "done" && (record.outOfScope || !workItemInWatch(item, profile, now))) return null;
	if (phase.state === "needs_you" && !calendarFresh && record.ruleState !== "needs_you") return null;
	return phase.state === record.ruleState && phase.attentionVersion === item.attentionVersion ? null : phase;
}

function timedShiftChange(item: WorkItem, now: number) {
	const { facet } = item;
	if (item.sourceClosed || facet.source !== "pagerduty" || facet.entity !== "oncall") return null;
	const status = shiftStatusAt(facet, now);
	return status === facet.status ? null : status;
}

export function itemMaintenanceDue(data: WorkProfileFiles, profile: WorkProfileSettings, now: number) {
	const calendarFresh = calendarIsCurrent(data, profile, now);
	return data.items.records.some((record) => {
		const { item, inactiveSince } = record;
		return (
			!!timedMeetingChange(record, profile, now, calendarFresh) ||
			!!timedShiftChange(item, now) ||
			(item.state === "snoozed" && item.snoozedUntil !== null && item.snoozedUntil <= now) ||
			((inactive(item.state) || item.sourceClosed) &&
				(inactiveSince ?? item.updatedAt) < now - profile.limits.closedRetentionDays * DAY_MS)
		);
	});
}

export function maintainWorkItems(data: WorkProfileFiles, profile: WorkProfileSettings, now: number) {
	const changes: WorkObservationChange[] = [];
	const calendarFresh = calendarIsCurrent(data, profile, now);
	const keepSince = now - profile.limits.closedRetentionDays * DAY_MS;
	const activeActionItems = new Set(
		data.actions
			.filter((action) => ["proposed", "executing", "unknown_outcome"].includes(action.status))
			.map((action) => action.itemId),
	);
	for (const record of data.items.records) {
		const { item } = record;
		const phase = timedMeetingChange(record, profile, now, calendarFresh);
		if (phase) {
			const previous = { ...item };
			const { state: meetingState, attentionVersion } = phase;
			record.ruleState = meetingState;
			item.attentionVersion = attentionVersion;
			item.updatedAt = nextTimestamp(now, item.updatedAt);
			if (meetingState === "done") {
				if (item.stateSource === "rule" && item.state !== "done") setItemState(record, "done", "rule", now);
				item.sourceClosed = true;
				record.inactiveSince ??= now;
				item.changeNote = "This meeting ended.";
				item.updatedAt = nextTimestamp(now, item.updatedAt);
			} else if (
				item.stateSource === "rule" &&
				!item.hiddenByRuleId &&
				item.state !== "snoozed" &&
				item.state !== meetingState
			) {
				setItemState(record, meetingState, "rule", now);
				if (meetingState === "needs_you") item.unread = true;
			}
			if (record.resumeStateSource === "rule") record.resumeState = meetingState;
			changes.push({ item, previous });
		}
		const shift = timedShiftChange(item, now);
		if (shift && item.facet.source === "pagerduty") {
			item.facet.status = shift;
			item.reason =
				shift === "on_call"
					? "You are on call now"
					: shift === "ended"
						? "PagerDuty on-call shift ended"
						: "You are on call in the next 7 days";
			item.updatedAt = nextTimestamp(now, item.updatedAt);
			if (shift === "ended") {
				item.sourceClosed = true;
				record.inactiveSince ??= now;
				item.changeNote = "This on-call shift ended.";
			}
		}
		if (item.state === "snoozed" && item.snoozedUntil !== null && item.snoozedUntil <= now) {
			setItemState(record, record.resumeState ?? record.ruleState, record.resumeStateSource ?? "rule", now);
			applyNoise(record, profile, now);
		}
	}
	const dispositions = new Map(data.items.dispositions.map((entry) => [entry.id, entry]));
	data.items.records = data.items.records.filter(({ item, inactiveSince }) => {
		if (
			(!inactive(item.state) && !item.sourceClosed) ||
			(inactiveSince ?? item.updatedAt) >= keepSince ||
			activeActionItems.has(item.id)
		)
			return true;
		if ((item.source !== "waiting" && item.source !== "manual") || item.taskLinks.length) {
			dispositions.set(item.id, {
				id: item.id,
				source: item.source,
				sourceKey: item.sourceKey,
				state: item.state,
				stateSource: item.stateSource,
				hostId:
					item.facet.source === "pull_request" || item.facet.source === "jenkins" ? item.facet.hostId : undefined,
				title: item.title,
				url: item.url,
				sourceClosed: item.sourceClosed,
				attentionVersion: item.attentionVersion ?? item.sourceVersion,
				updatedAt: now,
				taskLinks: item.taskLinks,
			});
		}
		return false;
	});
	data.items.dispositions = [...dispositions.values()]
		.sort((a, b) => Number(!!b.taskLinks.length) - Number(!!a.taskLinks.length) || b.updatedAt - a.updatedAt)
		.slice(0, 5_000);
	// Keep stored content bounded across a profile. Preserve item identity and links
	// even when an older item's body and message history no longer fit.
	let remaining = 12_000_000;
	for (const { item } of [...data.items.records].sort(
		(left, right) => right.item.sourceUpdatedAt - left.item.sourceUpdatedAt,
	)) {
		const size = (item.body?.length ?? 0) + item.messages.reduce((sum, message) => sum + message.text.length, 0);
		if (size > remaining) {
			item.body = null;
			item.messages = [];
			item.updatedAt = nextTimestamp(now, item.updatedAt);
		} else remaining -= size;
	}
	const ids = new Set(data.items.records.map(({ item }) => item.id));
	data.suggestions = data.suggestions.filter(
		(suggestion) =>
			suggestion.status === "running" ||
			(suggestion.itemId === null ? suggestion.createdAt >= keepSince : ids.has(suggestion.itemId)),
	);
	data.costs = data.costs.filter(
		(cost) => cost.day >= new Date(Math.max(0, now - 30 * DAY_MS)).toISOString().slice(0, 10),
	);
	groupWorkItems(data, now);
	return changes;
}

export function waitingRecord(
	profileId: string,
	title: string,
	askedOf: string | null,
	followUpAt: number | null,
	origin: WorkItem | null,
	now: number,
	key: string = randomUUID(),
	messageId: string | null = origin?.messages.at(-1)?.fromMe ? (origin.messages.at(-1)?.id ?? null) : null,
): WorkStoredItem {
	return {
		item: {
			id: randomUUID(),
			profileId,
			source: "waiting",
			sourceKey: `waiting:${key}`,
			kind: "waiting",
			title,
			reason: askedOf ? `Waiting for ${askedOf}.` : "Waiting for a reply.",
			url: origin?.url ?? null,
			state: "waiting",
			stateSource: "rule",
			snoozedUntil: null,
			hiddenByRuleId: null,
			groupKeys: [],
			parentItemId: null,
			sourceVersion: key.slice(0, 128),
			sourceUpdatedAt: now,
			firstSeenAt: now,
			updatedAt: now,
			unread: true,
			changeNote: null,
			sourceClosed: false,
			messages: [],
			body: null,
			facet: { source: "waiting", askedOf, followUpAt, originItemId: origin?.id ?? null },
			taskLinks: [],
		},
		ruleState: "waiting",
		resumeState: null,
		resumeStateSource: null,
		snoozeUntilChange: false,
		ownGroupKey: null,
		subjects: emptySubjects,
		inactiveSince: null,
		waitingOnMessageId: messageId,
	};
}

export function templatesFor(item: WorkItem, profile: WorkProfileSettings) {
	return profile.templates.filter((template) => !template.appliesTo.length || template.appliesTo.includes(item.kind));
}

export function summarize(item: WorkItem, data: WorkProfileFiles): WorkItemSummary {
	const { messages, body, ...row } = item;
	return {
		...row,
		preview: (messages.at(-1)?.text ?? body ?? "").slice(0, 400),
		latestSuggestionFeatures: [
			...new Set(
				data.suggestions
					.filter(
						(entry) =>
							entry.itemId === item.id &&
							entry.status === "succeeded" &&
							entry.basedOnVersion === suggestionVersion(item, entry.feature),
					)
					.map((entry) => entry.feature),
			),
		],
		pendingActionCount: data.actions.filter((entry) => entry.itemId === item.id && entry.status === "proposed")
			.length,
	};
}

export function describeItem(
	record: WorkStoredItem,
	data: WorkProfileFiles,
	profile: WorkProfileSettings,
): WorkItemDetailResponse {
	const { item } = record;
	const rule = profile.rules.find((candidate) => candidate.id === item.hiddenByRuleId);
	const why = [item.reason];
	if (rule) why.push(rule.note ?? `Hidden by ${rule.kind.replaceAll("_", " ")}: ${rule.value}`);
	if (item.changeNote) why.push(item.changeNote);
	if (item.sourceClosed) why.push("Closed at the source. You can mark this item Done; linked tasks are unchanged.");
	if (item.facet.source === "waiting" && item.facet.followUpAt !== null)
		why.push(`Follow up on ${new Date(item.facet.followUpAt).toLocaleDateString()}.`);
	const target = actionTarget(data, item);
	return {
		item,
		waitingOrigin: item.facet.source === "waiting" ? (target ?? undefined) : undefined,
		actionReviewVersion: target ? actionReviewVersion(target) : null,
		why: why.map((line) => line.slice(0, 500)),
		children: data.items.records
			.filter(({ item: child }) => child.parentItemId === item.id)
			.map(({ item: child }) => summarize(child, data)),
		suggestions: data.suggestions.filter((suggestion) => suggestion.itemId === item.id).reverse(),
		actions: data.actions.filter((action) => action.itemId === item.id).reverse(),
		templates: templatesFor(item, profile),
	};
}

export function inTab(item: WorkItem, tab: WorkListTab, includeSnoozed = false): boolean {
	if (tab === "hidden" || tab === "done") return item.state === tab;
	if (item.state === "done" || item.state === "hidden")
		return tab === "pull_requests" && item.state === "done" && item.sourceClosed && item.source === "pull_request";
	if (item.state === "snoozed" && !includeSnoozed) return false;
	switch (tab) {
		case "needs_you":
			return !item.sourceClosed && (needsYou(item.state) || (includeSnoozed && item.state === "snoozed"));
		case "messages":
			return item.source === "slack" || (item.facet.source === "outlook" && item.facet.entity === "mail");
		case "pull_requests":
			return item.source === "pull_request";
		case "jira":
			return item.source === "jira";
		case "builds":
			return item.source === "jenkins";
		case "alerts":
			return item.source === "pagerduty" || item.source === "datadog";
		case "calendar":
			return item.facet.source === "outlook" && item.facet.entity === "event";
		case "waiting":
			return item.state === "waiting" || item.source === "waiting";
	}
}

export function tabRows(
	data: WorkProfileFiles,
	tab: WorkListTab,
	includeSnoozed = false,
	profile?: WorkProfileSettings,
	now = Date.now(),
	includeExcluded = false,
): WorkItem[] {
	const liveTab =
		tab === "messages" || tab === "builds" || tab === "alerts" || tab === "calendar" || tab === "needs_you";
	const eligible = data.items.records.flatMap(({ item, outOfScope }) => {
		if (item.facet.source === "pull_request") {
			if (outOfScope && !item.sourceClosed && (tab === "pull_requests" || tab === "needs_you" || tab === "waiting"))
				return [];
			if (
				tab === "pull_requests" &&
				!includeExcluded &&
				item.facet.queues.length === 1 &&
				item.facet.queues[0] === "excluded"
			)
				return [];
		}
		const newFeed =
			item.source === "jenkins" ||
			item.source === "pagerduty" ||
			item.source === "datadog" ||
			item.source === "outlook";
		const scopeApplies = liveTab && (newFeed || tab === "messages");
		return inTab(item, tab, includeSnoozed) &&
			(!scopeApplies || (!outOfScope && (!profile || workItemInWatch(item, profile, now))))
			? [item]
			: [];
	});
	if (tab !== "needs_you") return eligible;
	// An actionable build or message must not reintroduce its excluded or removed PR as a review.
	const byId = new Map(
		data.items.records.flatMap(({ item, outOfScope }) => {
			if (
				item.facet.source === "pull_request" &&
				(outOfScope || (item.facet.queues.includes("excluded") && !needsYou(item.state)))
			)
				return [];
			return [[item.id, item] as const];
		}),
	);
	return [
		...new Map(
			eligible.map((item) => {
				const parent = item.parentItemId ? byId.get(item.parentItemId) : undefined;
				return parent && !inactive(parent.state) && parent.state !== "snoozed" && !parent.sourceClosed
					? [parent.id, parent]
					: [item.id, item];
			}),
		).values(),
	];
}
