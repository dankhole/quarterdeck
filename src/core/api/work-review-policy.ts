import { z } from "zod";

const repository = z
	.string()
	.trim()
	.max(495)
	.regex(/^(?!~?\.{1,2}\/)(?!~\/)[\w.~-]+\/(?!\.{1,2}$)[\w.~-]+$/, "Use a project/repository name.");
const username = z
	.string()
	.trim()
	.regex(/^[\w.-]{1,100}$/, "Use a Bitbucket username.");
const path = z
	.string()
	.trim()
	.min(1)
	.max(500)
	.refine((value) => {
		const parts = value.replace(/\/$/, "").split("/");
		return !/[\\:*?[\]{}\p{Cc}]/u.test(value) && parts.every((part) => part !== "" && part !== "." && part !== "..");
	}, "Use a concrete relative file or directory, without wildcards or parent segments.");

function unique(values: string[]): boolean {
	return new Set(values.map((value) => value.toLowerCase())).size === values.length;
}
const repositories = z.array(repository).max(200).refine(unique, "List each repository only once.");

/** Only Bitbucket hosts with an explicit policy use approval-based classification. */
export const workReviewPolicySchema = z.object({
	hostId: z.string().trim().min(1).max(128),
	mode: z.enum(["assigned", "eligible"]),
	excludeOwn: z.boolean(),
	excludeDrafts: z.boolean(),
	excludeApproved: z.boolean(),
	excludeSatisfied: z.boolean(),
	excludeDoNotMerge: z.boolean(),
	terms: z
		.array(
			z.object({
				term: z.string().trim().min(1, "Enter a term or remove it.").max(100),
				match: z.enum(["substring", "word"]),
				exceptRepositories: repositories,
			}),
		)
		.max(100)
		.refine((terms) => unique(terms.map(({ term }) => term)), "List each term only once."),
	deploymentRepositories: z
		.array(z.object({ repository, paths: z.array(path).max(200) }))
		.max(200)
		.refine(
			(entries) => unique(entries.map((entry) => entry.repository)),
			"List each deployment repository only once.",
		),
	deploymentAuthors: z.array(username).max(200),
	codeOwnersRepositories: repositories,
	codeOwnersBot: z.union([z.literal(""), username]),
	/** Host-specific confirmation that the user qualifies and the global minimum covers all approvals. */
	trustCodeOwnersFallback: z.boolean().optional(),
});
export type WorkReviewPolicy = z.infer<typeof workReviewPolicySchema>;

export function createWorkReviewPolicy(hostId: string): WorkReviewPolicy {
	return {
		hostId,
		mode: "eligible",
		excludeOwn: true,
		excludeDrafts: true,
		excludeApproved: true,
		excludeSatisfied: true,
		excludeDoNotMerge: true,
		terms: [],
		deploymentRepositories: [],
		deploymentAuthors: [],
		codeOwnersRepositories: [],
		codeOwnersBot: "",
	};
}
