import { createWorkReviewPolicy, type WorkReviewPolicy, workReviewPolicySchema } from "@runtime-contract";
import { z } from "zod";

const repository = workReviewPolicySchema.shape.codeOwnersRepositories.element;
const term = workReviewPolicySchema.shape.terms.element.shape.term;
const paths = workReviewPolicySchema.shape.deploymentRepositories.element.shape.paths;

function unique(values: string[], key = (value: string) => value.toLowerCase()): boolean {
	return new Set(values.map(key)).size === values.length;
}

const termList = z
	.array(term)
	.max(100)
	.refine((values) => unique(values));
const repositoryList = workReviewPolicySchema.shape.codeOwnersRepositories;
const settingsSchema = z.strictObject({
	username: z.unknown().optional(), // Identity always comes from the existing Quarterdeck host.
	excludeOwn: z.boolean().optional(),
	excludeDrafts: z.boolean().optional(),
	excludeApproved: z.boolean().optional(),
	excludeSatisfied: z.boolean().optional(),
	excludeUnanswered: z.boolean().optional(), // Legacy compatibility; it no longer affects the dashboard queue.
	excludeDNM: z.boolean().optional(),
	excludedTerms: termList.optional(),
	compoundTerms: termList.optional(),
	singlesRepos: repositoryList.optional(),
	deploymentRepos: repositoryList.optional(),
	mmAuthors: workReviewPolicySchema.shape.deploymentAuthors.refine((values) => unique(values)).optional(),
	servicePaths: z
		.record(
			z.string(),
			paths.refine((values) => new Set(values).size === values.length),
		)
		.optional(),
	codeOwnersRepositories: repositoryList.optional(),
	codeOwnersBot: workReviewPolicySchema.shape.codeOwnersBot.optional(),
});

function parseSettingsJson(text: string): unknown {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		throw new Error("Dashboard settings must be a valid JSON object.");
	}
	// JSON.parse silently overwrites duplicate keys. Check keys in the validated
	// JSON text before using its values (including escaped and nested keys).
	const stack: Array<Set<string> | null> = [];
	for (const [token, colon] of text.matchAll(/[{}[\]]|"(?:[^"\\]|\\.)*"(\s*:)?/gs)) {
		if (token === "{") stack.push(new Set());
		else if (token === "[") stack.push(null);
		else if (token === "}" || token === "]") stack.pop();
		else if (colon) {
			const key: string = JSON.parse(token.slice(0, -1));
			const keys = stack.at(-1);
			if (keys?.has(key)) throw new Error("Dashboard settings contain a duplicate JSON property.");
			keys?.add(key);
		}
	}
	return raw;
}

function readServicePaths(value: Record<string, string[]>): Map<string, string[]> {
	const result = new Map<string, string[]>();
	const entries = Object.entries(value);
	if (entries.length > 200) throw new Error("Dashboard settings: servicePaths allows at most 200 repositories.");
	for (const [name, servicePaths] of entries) {
		const parsed = repository.safeParse(name);
		if (!parsed.success) throw new Error("Dashboard settings: servicePaths keys must be project/repository names.");
		const key = parsed.data.toLowerCase();
		if (result.has(key)) throw new Error("Dashboard settings: servicePaths lists a repository more than once.");
		result.set(key, servicePaths);
	}
	return result;
}

const dashboardFields = [
	"excludeOwn",
	"excludeDrafts",
	"excludeApproved",
	"excludeSatisfied",
	"excludeDNM",
	"excludedTerms",
	"singlesRepos",
	"deploymentRepos",
	"mmAuthors",
	"servicePaths",
] as const;

export interface ImportedDashboardPolicy {
	policy: WorkReviewPolicy;
	warnings: string[];
	/** Non-null when the preview can select legacy substring terms interactively. */
	legacySinglesRepositories: string[] | null;
}

export function importDashboardReviewPolicy(hostId: string, settingsText: string): ImportedDashboardPolicy {
	const policy = createWorkReviewPolicy(hostId);
	const parsed = settingsSchema.safeParse(parseSettingsJson(settingsText));
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		if (issue?.code === "unrecognized_keys" && issue.keys.includes("trustCodeOwnersFallback")) {
			throw new Error(
				"Remove trustCodeOwnersFallback from the import copy. Confirm Code Owners fallback separately in the policy editor after applying.",
			);
		}
		const field = issue?.path[0];
		if (typeof field === "string" && Object.hasOwn(settingsSchema.shape, field)) {
			throw new Error(`Dashboard settings: check the value, duplicates, and size limits for ${field}.`);
		}
		throw new Error("Choose a dashboard settings JSON object with supported settings fields, not a scan or export.");
	}
	const settings = parsed.data;
	const terms = settings.excludedTerms ?? [];
	const termKeys = new Set(terms.map((name) => name.toLowerCase()));
	const compoundTerms = new Set(settings.compoundTerms?.map((name) => name.toLowerCase()));
	if ([...compoundTerms].some((name) => !termKeys.has(name))) {
		throw new Error("Dashboard settings: compoundTerms must also be listed in excludedTerms.");
	}
	const servicePaths = readServicePaths(settings.servicePaths ?? {});
	const deploymentRepos = settings.deploymentRepos ?? [];
	const warnings: string[] = [];
	const omitted = dashboardFields.filter((field) => settings[field] === undefined);
	if (omitted.length) {
		warnings.push(
			`The JSON omits ${omitted.join(", ")}. Quarterdeck uses its own default switches and empty lists for omitted fields, not the dashboard’s built-in defaults.`,
		);
	}
	const legacySinglesRepositories =
		terms.length && settings.compoundTerms === undefined ? (settings.singlesRepos ?? []) : null;
	if (legacySinglesRepositories === null && settings.singlesRepos?.length && !compoundTerms.size) {
		warnings.push("No substring terms are configured, so singlesRepos exceptions will not be applied.");
	}
	const deploymentKeys = new Set(deploymentRepos.map((name) => name.toLowerCase()));
	if ([...servicePaths.keys()].some((key) => !deploymentKeys.has(key))) {
		warnings.push("Service paths for repositories not listed in deploymentRepos will not be applied.");
	}
	const checkedPolicy = workReviewPolicySchema.safeParse({
		...policy,
		excludeOwn: settings.excludeOwn ?? policy.excludeOwn,
		excludeDrafts: settings.excludeDrafts ?? policy.excludeDrafts,
		excludeApproved: settings.excludeApproved ?? policy.excludeApproved,
		excludeSatisfied: settings.excludeSatisfied ?? policy.excludeSatisfied,
		excludeDoNotMerge: settings.excludeDNM ?? policy.excludeDoNotMerge,
		terms: terms.map((name) => {
			const compound = compoundTerms.has(name.toLowerCase());
			return {
				term: name,
				match: compound ? "substring" : "word",
				exceptRepositories: compound ? (settings.singlesRepos ?? []) : [],
			};
		}),
		deploymentRepositories: deploymentRepos.map((name) => ({
			repository: name,
			paths: servicePaths.get(name.toLowerCase()) ?? [],
		})),
		deploymentAuthors: settings.mmAuthors ?? [],
		codeOwnersRepositories: settings.codeOwnersRepositories ?? [],
		codeOwnersBot: settings.codeOwnersBot ?? "",
	});
	if (!checkedPolicy.success) throw new Error("Dashboard settings could not be converted to a valid review policy.");
	return { policy: checkedPolicy.data, warnings, legacySinglesRepositories };
}
