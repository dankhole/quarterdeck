import type {
	RuntimeCheckItem,
	RuntimeCheckItemState,
	RuntimeChecksSummary,
	RuntimeIntegrationFetchOutcome,
	RuntimeJiraStatusEntry,
	RuntimePullRequestState,
	RuntimePullRequestStatusData,
	RuntimePullRequestStatusEntry,
	RuntimeReviewState,
} from "@runtime-contract";

export const integrationOutcomeLabels = {
	ok: "Connected",
	not_configured: "Not configured",
	unsupported: "Status not supported",
	auth_missing: "Not signed in",
	credential_store_unavailable: "Couldn't read the system keychain (it may be locked)",
	busy: "Quarterdeck is already checking this host — try again in a moment",
	auth_rejected: "Sign-in rejected",
	not_found: "Not found",
	unreachable: "Unavailable",
	certificate_error: "Certificate not trusted — check VPN or corporate certificates",
	rate_limited: "Rate limited",
	error: "Unavailable",
} satisfies Record<RuntimeIntegrationFetchOutcome, string>;

const pullRequestStateLabels = {
	draft: "Draft",
	open: "Open",
	merged: "Merged",
	closed: "Closed",
} satisfies Record<RuntimePullRequestState, string>;

const checksLabels = {
	pending: "Checks pending",
	failed: "Checks failed",
	passed: "Checks passed",
	none: "No checks reported",
	unavailable: "Checks unavailable",
} satisfies Record<RuntimeChecksSummary, string>;

const reviewLabels = {
	review_required: "Review required",
	approved: "Approved",
	changes_requested: "Changes requested",
	none: "No review decision reported",
	unavailable: "Review unavailable",
} satisfies Record<RuntimeReviewState, string>;

export const checkItemLabels = {
	failed: "Failed",
	pending: "Pending",
	passed: "Passed",
	skipped: "Skipped",
	neutral: "Neutral",
} satisfies Record<RuntimeCheckItemState, string>;

const STALE_AFTER_MS = 120_000;
const RELATIVE_TIME = new Intl.RelativeTimeFormat("en", { numeric: "always" });

export function isIntegrationStatusExpired(fetchedAt: number, now: number): boolean {
	return now - fetchedAt > STALE_AFTER_MS;
}

export function formatLastChecked(checkedAt: number, now: number): string {
	const minutes = Math.max(0, Math.floor((now - checkedAt) / 60_000));
	if (minutes === 0) return "Last checked just now";
	if (minutes < 60) return `Last checked ${RELATIVE_TIME.format(-minutes, "minute")}`;
	if (minutes < 1440) return `Last checked ${RELATIVE_TIME.format(-Math.floor(minutes / 60), "hour")}`;
	return `Last checked ${RELATIVE_TIME.format(-Math.floor(minutes / 1440), "day")}`;
}

interface StatusPresentationInput<Entry> {
	entry: Entry | undefined;
	linkId: string;
	now: number;
	transportFailed?: boolean;
	observationFailed?: boolean;
	checking?: boolean;
}

function observe<Entry extends RuntimePullRequestStatusEntry | RuntimeJiraStatusEntry>({
	entry,
	linkId,
	now,
	transportFailed,
	observationFailed,
	checking,
}: StatusPresentationInput<Entry>) {
	// Recheck identity at the presentation boundary, including after optimistic replacement.
	const current = entry?.linkId === linkId ? entry : undefined;
	if (current && !current.tracked) return null;
	const latestAttempt = current?.lastAttempt;
	const failed = transportFailed || observationFailed || (!!latestAttempt && latestAttempt.outcome !== "ok");
	const known = current?.lastSuccess;
	const checkedAt = latestAttempt?.at ?? known?.fetchedAt;
	return {
		current,
		failed,
		stale: !!known && (failed || current.stale || isIntegrationStatusExpired(known.fetchedAt, now)),
		lastChecked: checkedAt !== undefined ? formatLastChecked(checkedAt, now) : null,
		problem: observationFailed
			? "Could not read task links"
			: transportFailed
				? "Unavailable"
				: latestAttempt && latestAttempt.outcome !== "ok"
					? integrationOutcomeLabels[latestAttempt.outcome]
					: checking && !latestAttempt && !known
						? "Checking…"
						: null,
	};
}

interface LocalWorktreeState {
	headCommit: string | null;
	changedFiles: number | null;
}

function checksForCurrentHead(data: RuntimePullRequestStatusData): RuntimeChecksSummary {
	const { checks, headCommitSha } = data;
	if (checks.commitSha && headCommitSha && checks.commitSha !== headCommitSha) return "unavailable";
	if (
		checks.summary === "passed" &&
		(!checks.items.length || checks.items.some(({ state }) => state === "failed" || state === "pending"))
	) {
		return "unavailable";
	}
	return checks.summary;
}

export function describeLocalCheckDivergence(
	local: LocalWorktreeState | null | undefined,
	data: RuntimePullRequestStatusData,
): string | null {
	const summary = checksForCurrentHead(data);
	if (!local || summary === "none" || summary === "unavailable") return null;
	const checkedCommit = data.checks.commitSha ?? data.headCommitSha;
	if (local.changedFiles !== null && local.changedFiles > 0) {
		return "Uncommitted local changes not included in these checks";
	}
	return local.headCommit && checkedCommit && local.headCommit !== checkedCommit
		? "Local commit differs from the checked commit"
		: null;
}

function formatReviewers(reviewers: RuntimePullRequestStatusData["reviewers"]): string | null {
	if (!reviewers) return null;
	const { approved, changesRequested, pending } = reviewers;
	const total = approved + changesRequested + pending;
	if (total === 0) return "No reviewers reported";
	return [
		`${approved} of ${total} approved`,
		`${changesRequested} requested changes`,
		pending > 0 ? `${pending} pending` : null,
	]
		.filter(Boolean)
		.join(" · ");
}

export function presentPullRequest(
	input: StatusPresentationInput<RuntimePullRequestStatusEntry>,
	options?: { local?: LocalWorktreeState | null; includeCheckItems?: boolean },
) {
	const observed = observe(input);
	const data = observed?.current?.lastSuccess?.data;
	const failed = observed?.failed;
	const state = data && !(failed && data.state === "merged") ? pullRequestStateLabels[data.state] : null;
	const summary = data && checksForCurrentHead(data);
	const checks = summary && !(failed && summary === "passed") ? checksLabels[summary] : null;
	const review = data && !(failed && data.review === "approved") ? reviewLabels[data.review] : null;
	const checkItems: RuntimeCheckItem[] =
		options?.includeCheckItems && data && summary !== "none" && summary !== "unavailable"
			? data.checks.items
					.filter(({ state }) => !failed || state !== "passed")
					.sort((a, b) => Number(b.state === "failed") - Number(a.state === "failed"))
			: [];
	const stale = observed?.stale ?? false;
	return {
		state,
		title: data?.title,
		checks,
		review,
		reviewerCounts: failed ? null : formatReviewers(data?.reviewers),
		checkItems,
		checksTruncated: checkItems.length > 0 && data?.checks.truncated === true,
		divergence: data && checks ? describeLocalCheckDivergence(options?.local, data) : null,
		problem: observed?.problem,
		stale,
		lastChecked: observed?.lastChecked,
		trackable: observed?.current?.tracked,
		summary: [
			stale ? "Stale" : null,
			state !== "Open" ? state : null,
			checks,
			data?.review !== "none" ? review : null,
			observed?.problem,
		],
	};
}

export function presentJiraIssue(input: StatusPresentationInput<RuntimeJiraStatusEntry>) {
	const observed = observe(input);
	const data = observed?.current?.lastSuccess?.data;
	const status = data?.statusName.trim() || null;
	const stale = observed?.stale ?? false;
	return {
		title: data?.summary,
		status: status && stale ? `Last reported: ${status}` : status,
		problem: observed?.problem,
		stale,
		lastChecked: observed?.lastChecked,
		trackable: observed?.current?.tracked,
		summary: [stale ? "Stale" : null, status, observed?.problem],
	};
}
