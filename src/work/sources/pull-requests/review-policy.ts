import type { WorkTrackedRepository } from "../../../core/api/work.js";
import type { WorkReviewPolicy } from "../../../core/api/work-review-policy.js";
import type { PullRequest } from "./model.js";

const doNotMerge = /\bDNM\b|\bdo[\W_]+not[\W_]+merge\b/i;

export function reviewPolicyScope(policy: WorkReviewPolicy, tracked: WorkTrackedRepository) {
	const repository = `${tracked.namespace}/${tracked.repo}`.toLowerCase();
	const terms = policy.terms
		.filter((rule) => !rule.exceptRepositories.some((name) => name.toLowerCase() === repository))
		.map(({ term, match }) => {
			const literal = term.toLowerCase();
			const word = match === "word" ? wordPattern(term) : null;
			return { term, matches: (text: string) => word?.test(text) ?? text.toLowerCase().includes(literal) };
		});

	return {
		exclusion(pr: PullRequest, mine: boolean, approved: boolean): string | undefined {
			if (policy.excludeOwn && mine) return "You opened this pull request.";
			if (policy.excludeDrafts && pr.draft) return "Draft pull request.";
			if (policy.excludeApproved && approved) return "You already approved the current commit.";
			if (policy.excludeDoNotMerge && doNotMerge.test(pr.title)) return "Marked do not merge in the title.";
			const match = terms.find(({ matches }) => matches(repository) || matches(pr.title));
			return match ? `The repository or title matches the excluded term “${match.term}”.` : undefined;
		},
		bodyVerification(body: string | null): string | undefined {
			const match = body && terms.find(({ matches }) => matches(body));
			return match
				? `The description mentions the excluded term “${match.term}”. Confirm whether it is in scope.`
				: undefined;
		},
	};
}

function wordPattern(term: string): RegExp {
	// The dashboard treats separators and digits as boundaries and matches simple plurals.
	const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(`(?<![A-Za-z])${escaped}s?(?![A-Za-z])`, "i");
}
