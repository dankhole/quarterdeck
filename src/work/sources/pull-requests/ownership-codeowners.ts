import { type Comment, invalid, type PullRequestEvidence, type Read, sameLogin } from "./model.js";
import { containsPath } from "./ownership-changes.js";

const REPORT_HEADER = /^Code owners added as reviewers:\r?\n/;
const EXCLUSION = /^CODEOWNERS\.source_branch_exclusion_pattern ([A-Za-z0-9_./-]+)\/\*$/;
const LITERAL_PATH = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/;
const GROUPS = /^@@"[^",`\p{Cc}\uFFFD]+"(?:[ \t]+@@"[^",`\p{Cc}\uFFFD]+")*$/u;
// A lower Code Owners minimum cannot prove a separate repository-wide check is satisfied.
const MINIMUM_APPROVALS = 2;
export const MAX_CODEOWNERS_LENGTH = 128 * 1024;

type Rule = { groups: Set<string>; minimum: number };
export type CodeOwnerReport = ReadonlyMap<string, readonly string[]>;

export function branchName(ref: string | undefined): string | null {
	const prefix = "refs/heads/";
	if (!ref?.startsWith(prefix)) return null;
	const name = ref.slice(prefix.length);
	if (!name || /[^A-Za-z0-9_./-]/.test(name) || name.includes("..") || name.endsWith(".")) return null;
	return name.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock")) ? name : null;
}

// Not a general CODEOWNERS interpreter: only the global group/overall-check
// form and unrelated literal rules can prove anything during a conflict.
function globalRule(text: string, source: string, paths: ReadonlySet<string>): Read<Rule> {
	let minimum: number | undefined;
	let groups: Set<string> | undefined;
	let sourceExclusion = false;
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const exclusion = EXCLUSION.exec(line)?.[1];
		if (exclusion && !sourceExclusion && branchName(`refs/heads/${exclusion}`)) {
			if (source.startsWith(`${exclusion}/`)) return invalid("Target CODEOWNERS excludes this source branch.");
			sourceExclusion = true;
			continue;
		}
		const overall = /^OverallCheck\(([1-9]\d{0,2})\)$/.exec(line)?.[1];
		if (overall && minimum === undefined) {
			minimum = Number(overall);
			continue;
		}
		const rule = /^(\S+)\s+(.+)$/.exec(line);
		const pattern = rule?.[1];
		const owners = rule?.[2];
		if (pattern && owners && GROUPS.test(owners)) {
			if (pattern === "*" && !groups) {
				groups = new Set([...owners.matchAll(/@@"([^"]+)"/g)].map((match) => match[1] ?? ""));
				continue;
			}
			if (LITERAL_PATH.test(pattern) && !pattern.split("/").some((part) => part === "." || part === "..")) {
				for (const path of paths) {
					if (containsPath(pattern, path))
						return invalid("Target CODEOWNERS has an applicable path-specific rule.");
				}
				continue;
			}
		}
		return invalid("Target CODEOWNERS has an unsupported rule.");
	}
	if (!groups || minimum === undefined || minimum < MINIMUM_APPROVALS) {
		return invalid("Target CODEOWNERS does not confirm a supported minimum approval rule.");
	}
	return { ok: true, value: { groups, minimum } };
}

export function readCodeOwnerReport(comments: readonly Comment[], bot: string): Read<CodeOwnerReport> {
	let latest: Comment | undefined;
	for (const comment of comments) {
		if (comment.parentId !== null || !sameLogin(comment.author, bot) || !REPORT_HEADER.test(comment.text)) continue;
		if (!Number.isSafeInteger(comment.at) || !Number.isSafeInteger(Number(comment.id))) {
			return invalid("Could not verify the latest Code Owners report.");
		}
		if (!latest || comment.at > latest.at || (comment.at === latest.at && Number(comment.id) > Number(latest.id))) {
			latest = comment;
		}
	}
	if (!latest || latest.deleted) return invalid("No trusted Code Owners report was found.");
	if (latest.text.length > MAX_CODEOWNERS_LENGTH) return invalid("The Code Owners report is too large to verify.");
	const report = new Map<string, string[]>();
	for (const line of latest.text.replace(REPORT_HEADER, "").split(/\r?\n/)) {
		if (!line.trim()) continue;
		const row = /^\* (.+?) is owner for (.+)$/.exec(line);
		const name = row?.[1];
		const assignments = row?.[2];
		if (!name || !assignments || report.has(name))
			return invalid("The Code Owners report is ambiguous or unsupported.");
		const groups: string[] = [];
		for (const assignment of assignments.split(", ")) {
			const membership = /^`([^`]+)` as member of (.+)$/.exec(assignment);
			if (!membership?.[2]) return invalid("The Code Owners report is ambiguous or unsupported.");
			if (membership[1] === "*") groups.push(membership[2]);
		}
		report.set(name, groups);
	}
	if (![...report.values()].some((groups) => groups.length)) {
		return invalid("The Code Owners report has no repository-wide group assignments.");
	}
	return { ok: true, value: report };
}

function countApprovals(
	owners: ReadonlySet<string>,
	evidence: PullRequestEvidence,
): Read<{ confirmed: number; possible: number }> {
	const unverified = new Set(evidence.unverifiedApprovals?.map((login) => login.toLowerCase()));
	const logins = new Set<string>();
	const matchedNames = new Set<string>();
	let confirmed = 0;
	let possible = 0;
	for (const { username, displayName, status } of evidence.reviewers) {
		const login = username.toLowerCase();
		if (logins.has(login) || (displayName && matchedNames.has(displayName))) {
			return invalid("Code owner identities are ambiguous among the current reviewers.");
		}
		logins.add(login);
		if (displayName && owners.has(displayName)) {
			matchedNames.add(displayName);
			if (unverified.has(login)) possible++;
			else if (status === "approved") confirmed++;
		} else if (!displayName && (status === "approved" || unverified.has(login))) {
			possible++;
		}
	}
	return { ok: true, value: { confirmed, possible } };
}

export function canProveSatisfaction(report: CodeOwnerReport, evidence: PullRequestEvidence): boolean {
	// This is only an upper bound; the target policy may match fewer groups or require more approvals.
	const unverified = new Set(evidence.unverifiedApprovals?.map((login) => login.toLowerCase()));
	const logins = new Set<string>();
	const names = new Map<string, boolean>();
	for (const { username, displayName, status } of evidence.reviewers) {
		const login = username.toLowerCase();
		if (logins.has(login)) return false;
		logins.add(login);
		if (displayName && report.get(displayName)?.length) {
			names.set(displayName, !names.has(displayName) && status === "approved" && !unverified.has(login));
		}
	}
	return [...names.values()].filter(Boolean).length >= MINIMUM_APPROVALS;
}

export function codeOwnerApproval(
	text: string,
	source: string,
	paths: ReadonlySet<string>,
	evidence: PullRequestEvidence,
	report: CodeOwnerReport,
): Read<"needed" | "satisfied"> {
	const rule = globalRule(text, source, paths);
	if (!rule.ok) return rule;
	const { groups, minimum } = rule.value;
	const owners = new Set(
		[...report].filter(([, memberships]) => memberships.some((group) => groups.has(group))).map(([name]) => name),
	);
	if (!owners.size) return invalid("The Code Owners report does not match the target CODEOWNERS groups.");
	const approvals = countApprovals(owners, evidence);
	if (!approvals.ok) return approvals;
	const { confirmed, possible } = approvals.value;
	// Unpinned approvals can affect whether more approvals are needed, but cannot prove satisfaction.
	if (confirmed >= minimum) return { ok: true, value: "satisfied" };
	if (confirmed + possible >= minimum)
		return invalid("Could not verify enough Code Owners approvals on the current commit.");
	return { ok: true, value: "needed" };
}
