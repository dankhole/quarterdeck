import type { WorkActionPayload, WorkGitHostConnection } from "../../core/api/work.js";
import type { ActionHttp } from "./http.js";

export type PullRequestPayload = Extract<WorkActionPayload, { hostId: string }>;
export type InlineAnchor = { path: string; line: number; commit: string };
export type PullRequestTarget = {
	http: ActionHttp;
	web: string;
	rest: string;
	host: WorkGitHostConnection;
};

export function isCommit(commit: string): boolean {
	return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commit);
}
