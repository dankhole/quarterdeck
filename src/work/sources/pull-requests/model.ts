import type { WorkPullRequestFacet } from "../../../core/api/work.js";
import type { WorkSourceFailure } from "../../types.js";

export type Read<T> = { ok: true; value: T } | { ok: false; failure: WorkSourceFailure };
export type Coverage<T> = { values: T[]; started: boolean; failure: WorkSourceFailure | null };

export function invalid(message: string): Read<never> & { ok: false } {
	return { ok: false, failure: { kind: "error", message } };
}

export type Reviewer = WorkPullRequestFacet["reviewers"][number];
export type Blocker = WorkPullRequestFacet["blockers"][number];

export interface PullRequest {
	number: number;
	title: string;
	body: string | null;
	draft: boolean;
	state: WorkPullRequestFacet["state"];
	author: string;
	authorDisplayName: string | null;
	head: string;
	sourceBranch: string;
	targetBranch: string;
	/** Provider-supplied refs, not names reconstructed from display fields. */
	sourceRef?: string;
	targetRef?: string;
	updatedAt: number;
	changedLines: number | null;
}

export interface Comment {
	id: string;
	parentId: string | null;
	author: string;
	displayName: string | null;
	bot: boolean;
	text: string;
	at: number;
	updatedAt: number;
	resolved: boolean;
	deleted: boolean;
	/** False for provider comments that cannot receive threaded replies. */
	threaded?: false;
}

export interface Discussion {
	awaitingYou: number;
	awaitingOthers: number;
	actionableReplies: Comment[];
	visible: Comment[];
}

export interface PullRequestEvidence {
	pr: PullRequest;
	reviewers: Reviewer[];
	/** Users marked approved by Bitbucket without proof of which commit they reviewed. */
	unverifiedApprovals?: string[];
	/** A current review request, distinct from a previously submitted review. */
	directReviewRequest: boolean;
	comments: Comment[];
	/** Policy scans validate activity hierarchy before using it as ownership evidence. */
	discussion?: Read<Discussion>;
	blockers: Blocker[];
	latestActivity: number;
	/** An ambiguity in available evidence; distinct from an incomplete read. */
	verification: string | null;
	/** Present only when the host opted into a review policy. */
	reviewPolicy?: { exclusionReason?: string; reviewReason?: string };
	failures: WorkSourceFailure[];
}

export function pullRequestEvidence(pr: PullRequest, reviewers: Reviewer[] = []): PullRequestEvidence {
	return {
		pr,
		reviewers,
		directReviewRequest: false,
		comments: [],
		blockers: [],
		latestActivity: pr.updatedAt,
		verification: null,
		failures: [],
	};
}

export interface RepositoryReader {
	list(): Promise<Coverage<unknown>>;
	parseOpen(raw: unknown): PullRequest | null;
	/** Re-check a formerly open key without inferring closure from absence. */
	state(number: number): Promise<Read<{ state: PullRequest["state"]; evidence: PullRequestEvidence | null }>>;
	read(pr: PullRequest): Promise<PullRequestEvidence>;
}

export function sameLogin(left: string, right: string): boolean {
	return left.toLowerCase() === right.toLowerCase();
}

export function blocker(kind: Blocker["kind"], summary: string): Blocker {
	return { kind, summary: summary.slice(0, 500) };
}

export function latestDate(values: Iterable<number>, baseline = 0): number {
	let latest = baseline;
	for (const value of values) latest = Math.max(value, latest);
	return latest;
}
