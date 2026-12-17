import {
	type WorkGitHostConnection,
	type WorkReviewPolicy,
	type WorkWatch,
	workReviewPolicySchema,
} from "@runtime-contract";

type PullRequestWatch = WorkWatch["pullRequests"];

export function setReviewPolicy(value: PullRequestWatch, hostId: string, policy?: WorkReviewPolicy): PullRequestWatch {
	const policies = value.reviewPolicies ?? [];
	if (!policy) {
		const remaining = policies.filter((entry) => entry.hostId !== hostId);
		return { ...value, reviewPolicies: remaining.length > 0 ? remaining : undefined };
	}
	const replacement = { ...policy, hostId };
	const index = policies.findIndex((entry) => entry.hostId === hostId);
	const next = [...policies];
	if (index === -1) next.push(replacement);
	else next[index] = replacement;
	return { ...value, reviewPolicies: next };
}

export function pruneReviewPolicies(
	value: PullRequestWatch,
	hosts: readonly WorkGitHostConnection[],
): PullRequestWatch {
	const next = value.reviewPolicies?.filter((policy) =>
		hosts.some((host) => host.id === policy.hostId && host.provider === "bitbucket_server"),
	);
	if (!next || next.length === value.reviewPolicies?.length) return value;
	return { ...value, reviewPolicies: next.length > 0 ? next : undefined };
}

// Keep blank lines while editing. Omit them only at validation/save so users can paste or reorder multiline lists.
const nonBlank = (values: string[]) => values.filter((value) => value.trim());

export function canTrustCodeOwnersFallback(policy: WorkReviewPolicy): boolean {
	const repositories = nonBlank(policy.codeOwnersRepositories);
	const bot = policy.codeOwnersBot.trim();
	return (
		repositories.length > 0 &&
		!!bot &&
		workReviewPolicySchema.shape.codeOwnersRepositories.safeParse(repositories).success &&
		workReviewPolicySchema.shape.codeOwnersBot.safeParse(bot).success
	);
}

function fieldLabel(path: PropertyKey[]): string {
	const [field, index, member] = path;
	switch (field) {
		case "terms":
			if (typeof index !== "number") return "Excluded terms";
			return member === "exceptRepositories" ? `Term ${index + 1}: repository exceptions` : `Term ${index + 1}`;
		case "deploymentRepositories":
			if (typeof index !== "number") return "Deployment repositories";
			return member === "paths" ? `Deployment repository ${index + 1}: paths` : `Deployment repository ${index + 1}`;
		case "deploymentAuthors":
			return "Deployment authors";
		case "codeOwnersRepositories":
			return "CODEOWNERS repositories";
		case "codeOwnersBot":
			return "CODEOWNERS bot username";
		default:
			return "Review policy";
	}
}

export function validateReviewPolicyDraft(draft: WorkReviewPolicy): { policy: WorkReviewPolicy } | { error: string } {
	const result = workReviewPolicySchema.safeParse({
		...draft,
		terms: draft.terms.map((term) => ({ ...term, exceptRepositories: nonBlank(term.exceptRepositories) })),
		deploymentRepositories: draft.deploymentRepositories.map((repo) => ({ ...repo, paths: nonBlank(repo.paths) })),
		deploymentAuthors: nonBlank(draft.deploymentAuthors),
		codeOwnersRepositories: nonBlank(draft.codeOwnersRepositories),
		codeOwnersBot: draft.codeOwnersBot.trim(),
	});
	if (result.success) return { policy: result.data };
	const issue = result.error.issues[0];
	return { error: `${fieldLabel(issue?.path ?? [])}: ${issue?.message ?? "Check the policy settings."}` };
}
