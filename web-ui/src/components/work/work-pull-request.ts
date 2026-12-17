import type { WorkItem, WorkProfileSettings, WorkPullRequestQueue, WorkTrackedRepository } from "@runtime-contract";

export const PR_QUEUES = [
	{ value: "needs_my_review", label: "Needs my review" },
	{ value: "mine", label: "My pull requests" },
	{ value: "waiting_for_replies", label: "Waiting for replies" },
	{ value: "needs_verification", label: "Needs verification" },
	{ value: "tracked", label: "Tracked" },
	{ value: "excluded", label: "Excluded" },
	{ value: "recently_closed", label: "Recently closed" },
] as const satisfies ReadonlyArray<{ value: WorkPullRequestQueue; label: string }>;

type Repository = Pick<WorkTrackedRepository, "hostId" | "namespace" | "repo">;

// Use saved watch scope, not the repositories found in whichever queue or search is loaded.
export function getWorkRepositoryOptions(profile: WorkProfileSettings | undefined) {
	if (!profile) return [];
	const hosts = new Map(profile.connections.gitHosts.map((host, index) => [host.id, { ...host, index }]));
	const options = new Map<string, { label: string; hostLabel: string; repository: Repository }>();
	const nameCounts = new Map<string, number>();
	for (const { hostId, namespace, repo } of profile.watch.pullRequests.repositories) {
		const host = hosts.get(hostId);
		if (!host) continue;
		const label = `${namespace}/${repo}`;
		const name = label.toLowerCase();
		const key = JSON.stringify([hostId, namespace.toLowerCase(), repo.toLowerCase()]);
		if (options.has(key)) continue;
		nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
		options.set(key, {
			label,
			hostLabel: `Host ${host.index + 1}: ${host.baseUrl}`,
			repository: { hostId, namespace, repo },
		});
	}
	return [...options]
		.map(([key, { label, hostLabel, repository }]) => ({
			key,
			label: (nameCounts.get(label.toLowerCase()) ?? 0) > 1 ? `${label} — ${hostLabel}` : label,
			repository,
		}))
		.sort((a, b) => a.label.localeCompare(b.label));
}

type PullRequestFacet = Extract<WorkItem["facet"], { source: "pull_request" }>;

export function pullRequestReference(facet: PullRequestFacet) {
	return `${facet.namespace}/${facet.repo} #${facet.number}`;
}

export function isClosedPullRequest({ facet, sourceClosed }: Pick<WorkItem, "facet" | "sourceClosed">) {
	return (
		facet.source === "pull_request" &&
		(sourceClosed || facet.state !== "open" || facet.queues.includes("recently_closed"))
	);
}

export function hasOwnPullRequestBlocker(item: Pick<WorkItem, "facet" | "kind" | "sourceClosed">) {
	const { facet, kind } = item;
	return (
		facet.source === "pull_request" &&
		!isClosedPullRequest(item) &&
		!facet.draft &&
		kind === "pr_mine" &&
		facet.queues.includes("mine") &&
		facet.blockers.some(({ kind }) => kind !== "unanswered_comments" && kind !== "draft")
	);
}

export function getWorkPullRequestDecision(item: Pick<WorkItem, "facet" | "kind" | "sourceClosed">): string | null {
	const { facet, kind } = item;
	if (facet.source !== "pull_request") return null;
	if (facet.state === "merged") return "Merged";
	if (facet.state === "declined") return "Declined";
	if (isClosedPullRequest(item)) return "Closed at source";
	if (facet.queues.includes("excluded")) return "Excluded from review";
	// A real reply requiring action stays actionable even if another thread is waiting.
	if (kind === "pr_reply_needed") return "Reply needed";
	if (facet.queues.includes("needs_verification")) return "Needs verification";
	if (facet.queues.includes("needs_my_review")) return "Needs my review";
	// A waiting discussion is not the primary decision if my PR has an independent blocker.
	if (facet.queues.includes("waiting_for_replies") && !hasOwnPullRequestBlocker(item)) return "Waiting for replies";
	if (facet.draft) return "Draft";
	return facet.queues.includes("mine") ? "My pull request" : null;
}

export function workPullRequestReplyLabels(facet: PullRequestFacet) {
	return {
		awaitingYou:
			facet.threadsAwaitingYou > 0
				? `${facet.threadsAwaitingYou} ${facet.threadsAwaitingYou === 1 ? "thread needs" : "threads need"} your reply`
				: null,
		awaitingOthers:
			facet.threadsAwaitingOthers > 0
				? `${facet.threadsAwaitingOthers} ${facet.threadsAwaitingOthers === 1 ? "thread waiting" : "threads waiting"} on others`
				: null,
	};
}
