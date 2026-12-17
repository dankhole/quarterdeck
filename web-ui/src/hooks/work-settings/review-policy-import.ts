import {
	createWorkReviewPolicy,
	type WorkGitHostConnection,
	type WorkReviewPolicy,
	type WorkTrackedRepository,
	type WorkWatch,
	workReviewPolicySchema,
	workTrackedRepositorySchema,
} from "@runtime-contract";
import { type ImportedDashboardPolicy, importDashboardReviewPolicy } from "./review-policy-import-settings";

const MAX_IMPORT_BYTES = 256 * 1024;
const MAX_REPOSITORIES = 200;
const repositoryName = workReviewPolicySchema.shape.codeOwnersRepositories.element;
const switchLine = /^-\s+\[([ xX])\]\s+`([^`]+)`(?:\s+—.*)?\s*$/;
const switchStart = /^-\s+\[(?:[ xX]\](?!\()|[^\]]{0,5}\]\s*`)/;

type PullRequests = WorkWatch["pullRequests"];
type RepositoryName = Pick<WorkTrackedRepository, "namespace" | "repo">;

export interface ReviewPolicyImportPreview extends ImportedDashboardPolicy {
	value: PullRequests;
	policyChange: "keep" | "add" | "replace";
	kept: WorkTrackedRepository[];
	added: WorkTrackedRepository[];
	removed: WorkTrackedRepository[];
}

function repositoryKey(repo: RepositoryName): string {
	return `${repo.namespace.trim()}/${repo.repo.trim()}`.toLowerCase();
}

function readScope(text: string): RepositoryName[] {
	const seen = new Set<string>();
	const checked: RepositoryName[] = [];
	let fence: string | null = null;
	for (const [index, line] of text.split(/\r?\n/).entries()) {
		const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (!fence && marker?.[1]) {
			fence = marker[1];
			continue;
		}
		if (fence) {
			if (marker?.[1]?.startsWith(fence) && !marker[2]?.trim()) fence = null;
			continue;
		}
		const match = switchLine.exec(line);
		if (!match?.[2]) {
			if (switchStart.test(line))
				throw new Error(`Repository list, line ${index + 1}: use a checkbox and \`project/repository\`.`);
			continue;
		}
		const name = repositoryName.safeParse(match[2]);
		if (!name.success) throw new Error(`Repository list, line ${index + 1}: use a valid project/repository name.`);
		const [namespace, repo] = name.data.split("/");
		if (!namespace || !repo || namespace.length > 255 || repo.length > 255) {
			throw new Error(`Repository list, line ${index + 1}: use a valid project/repository name.`);
		}
		const key = repositoryKey({ namespace, repo });
		if (seen.has(key)) throw new Error(`Repository list, line ${index + 1}: this repository appears more than once.`);
		seen.add(key);
		if (seen.size > MAX_REPOSITORIES) throw new Error(`Repository list allows at most ${MAX_REPOSITORIES} switches.`);
		if (match[1] !== " ") checked.push({ namespace, repo });
	}
	if (!seen.size) throw new Error("No repository switches found. Choose the dashboard’s Markdown repository list.");
	return checked;
}

function makePreview(
	host: WorkGitHostConnection,
	value: PullRequests,
	checked: RepositoryName[],
	imported: ImportedDashboardPolicy | null,
): ReviewPolicyImportPreview {
	const existing = value.repositories.filter((entry) => entry.hostId === host.id);
	const other = value.repositories.filter((entry) => entry.hostId !== host.id);
	if (checked.length + other.length > MAX_REPOSITORIES) {
		throw new Error(`This import would exceed ${MAX_REPOSITORIES} tracked repositories across all hosts.`);
	}
	const byKey = new Map<string, WorkTrackedRepository>();
	const duplicateKeys = new Set<string>();
	for (const entry of existing) {
		const key = repositoryKey(entry);
		if (byKey.has(key)) duplicateKeys.add(key);
		byKey.set(key, entry);
	}
	const kept: WorkTrackedRepository[] = [];
	const added: WorkTrackedRepository[] = [];
	const selected = new Set<string>();
	const repositories = checked.map((entry) => {
		const key = repositoryKey(entry);
		selected.add(key);
		if (duplicateKeys.has(key))
			throw new Error(
				"A checked repository matches multiple rows for this host. Resolve the duplicate in the draft and preview again.",
			);
		const previous = byKey.get(key);
		if (previous) {
			// Keep spelling as well as the link and opt-in: it can be part of a saved PR source key.
			kept.push(previous);
			return previous;
		}
		const row = workTrackedRepositorySchema.parse({ ...entry, hostId: host.id, projectId: null, autoReview: false });
		added.push(row);
		return row;
	});
	const policies = value.reviewPolicies ?? [];
	const previousPolicy = policies.find((entry) => entry.hostId === host.id);
	const policyChange = previousPolicy ? (imported ? "replace" : "keep") : "add";
	const policy = imported?.policy ?? previousPolicy ?? createWorkReviewPolicy(host.id);
	return {
		value: {
			...value,
			repositories: [...other, ...repositories],
			reviewPolicies: policyChange === "keep" ? policies : replacePolicy(policies, policy),
		},
		policy,
		policyChange,
		kept,
		added,
		removed: existing.filter((entry) => !selected.has(repositoryKey(entry))),
		legacySinglesRepositories: imported?.legacySinglesRepositories ?? null,
		warnings: imported?.warnings ?? [
			policyChange === "keep"
				? "No settings JSON selected. Only the repository scope changes; the current review policy stays as is."
				: "No settings JSON selected. Only checked repositories and Quarterdeck’s neutral policy defaults will be applied. Dashboard filters and ownership rules aren’t imported.",
		],
	};
}

function replacePolicy(policies: WorkReviewPolicy[], policy: WorkReviewPolicy): WorkReviewPolicy[] {
	return [...policies.filter((entry) => entry.hostId !== policy.hostId), policy];
}

export function setReviewPolicyImportSubstring(
	preview: ReviewPolicyImportPreview,
	selectedTerm: string,
	enabled: boolean,
): ReviewPolicyImportPreview {
	const exceptions = preview.legacySinglesRepositories;
	if (exceptions === null || !preview.policy.terms.some(({ term }) => term === selectedTerm)) return preview;
	const policy: WorkReviewPolicy = {
		...preview.policy,
		terms: preview.policy.terms.map((entry) =>
			entry.term === selectedTerm
				? { ...entry, match: enabled ? "substring" : "word", exceptRepositories: enabled ? exceptions : [] }
				: entry,
		),
	};
	return {
		...preview,
		policy,
		value: { ...preview.value, reviewPolicies: replacePolicy(preview.value.reviewPolicies ?? [], policy) },
	};
}

async function readLocalFile(file: File, label: string): Promise<string> {
	if (!file.size || file.size > MAX_IMPORT_BYTES)
		throw new Error(`${label} must contain text and be 256 KB or smaller.`);
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
	} catch {
		throw new Error(`${label} could not be read as UTF-8 text.`);
	}
}

export async function readReviewPolicyImport(
	host: WorkGitHostConnection,
	value: PullRequests,
	scopeFile: File,
	settingsFile: File | null,
): Promise<ReviewPolicyImportPreview> {
	if (host.provider !== "bitbucket_server")
		throw new Error("Dashboard settings can only be imported for a Bitbucket host.");
	const checked = readScope(await readLocalFile(scopeFile, "Repository list"));
	const imported = settingsFile
		? importDashboardReviewPolicy(host.id, await readLocalFile(settingsFile, "Dashboard settings"))
		: null;
	return makePreview(host, value, checked, imported);
}
