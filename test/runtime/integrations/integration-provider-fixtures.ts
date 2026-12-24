export function githubPullRequestResponse({
	head = "a".repeat(40),
	number = 1,
	commit = head,
	ref,
	errors,
	nodes = [],
	totalCount = nodes.length,
	rollupState = "SUCCESS",
	state = "OPEN",
	isDraft = false,
	reviewDecision = null,
}: {
	head?: string;
	number?: number;
	commit?: string;
	ref?: object;
	errors?: object[];
	nodes?: object[];
	totalCount?: number;
	rollupState?: string;
	state?: string;
	isDraft?: boolean;
	reviewDecision?: string | null;
} = {}): Response {
	return Response.json({
		errors,
		data: {
			repository: {
				pullRequest: {
					number,
					title: "Improve something",
					url: `https://git.example/org/repo/pull/${number}`,
					state,
					merged: state === "MERGED",
					isDraft,
					reviewDecision,
					headRefName: "feature",
					baseRefName: "main",
					headRefOid: head,
					headRef: ref,
					commits: {
						nodes: [
							{
								commit: {
									oid: commit,
									statusCheckRollup: { state: rollupState, contexts: { totalCount, nodes } },
								},
							},
						],
					},
				},
			},
		},
	});
}

export function githubCheck(name = "Tests", conclusion = "SUCCESS", status = "COMPLETED"): object {
	return { __typename: "CheckRun", name, status, conclusion, detailsUrl: "https://ci.example/run/123" };
}
