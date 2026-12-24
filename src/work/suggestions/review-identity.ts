import type { WorkItem, WorkProfileSettings, WorkPullRequestFacet } from "../../core/api/work.js";

export function reviewPullRequest(profile: WorkProfileSettings, item: WorkItem): WorkPullRequestFacet | null {
	if (item.profileId !== profile.id || item.source !== "pull_request" || item.facet.source !== "pull_request")
		return null;
	const { namespace, repo, number } = item.facet;
	const safeSegment = (segment: string) => /^[\w.~-]+$/.test(segment) && segment !== "." && segment !== "..";
	return safeSegment(namespace) && safeSegment(repo) && Number.isSafeInteger(number) && number > 0 ? item.facet : null;
}

export function reviewHead(value: string): string | null {
	return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value) ? value.toLowerCase() : null;
}

export function safeReviewId(id: string): boolean {
	return /^[a-z0-9_-]{1,128}$/i.test(id) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id);
}
